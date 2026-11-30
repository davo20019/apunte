import { readFile } from "node:fs/promises";
import { expect, type Page, type Request, test } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";

async function inspectClientStorage(page: Page): Promise<{ local: string; idb: string }> {
  return page.evaluate(async () => {
    const localEntries: Record<string, string | null> = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k) localEntries[k] = localStorage.getItem(k);
    }

    const idbEntries: Record<string, unknown> = {};
    await new Promise<void>((resolve) => {
      const req = indexedDB.open("keyval-store");
      req.onerror = () => resolve();
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("keyval")) {
          db.close();
          resolve();
          return;
        }
        const tx = db.transaction("keyval", "readonly");
        const store = tx.objectStore("keyval");
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cur = cursorReq.result;
          if (cur) {
            idbEntries[String(cur.key)] = cur.value;
            cur.continue();
          } else {
            db.close();
            resolve();
          }
        };
        cursorReq.onerror = () => {
          db.close();
          resolve();
        };
      };
    });

    return {
      local: JSON.stringify(localEntries),
      idb: JSON.stringify(idbEntries),
    };
  });
}

test("locked notes end-to-end: PRF passkey, password/recovery, leak checks, trash, exports, conflicts, auto-lock, and reset", async ({
  page,
  browser,
  context,
  baseURL,
}) => {
  const SECRET = "hunter2-super-secret-token";
  const LOCK_PW = "correct-horse-battery";
  const NEW_LOCK_PW = "staple-battery-horse-correct";

  // Install Playwright clock before first navigation so setTimeout/Date.now can be fast-forwarded.
  await page.clock.install();

  // 1. Attach a CTAP 2.1 virtual authenticator with PRF support and register the owner passkey.
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      automaticPresenceSimulation: true,
    },
  });

  await page.goto("/setup?code=test-setup");
  await page.getByRole("button", { name: "Create passkey" }).click();
  await expect(page.getByText("No notes yet.")).toBeVisible();

  // Create a plain note we expect to survive destructive lock reset.
  await page.getByRole("button", { name: "New note" }).click();
  const editor = page.getByLabel("Note content");
  await editor.fill("# Plain note\nstays readable");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "Back to list" }).click();

  // 2. Create a note containing a secret and an attachment link, then lock it.
  await page.getByRole("button", { name: "New note" }).click();
  await editor.fill(`# Bitmart key leakme\n${SECRET}\n![doc](/files/passport.png)`);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  const noteUrl = page.url();
  const noteId = noteUrl.split("/n/")[1];
  expect(noteId).toBeTruthy();

  // Trigger setup from ⋯ -> Lock note.
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Lock note" }).click();

  // Setup step 1: password + PRF passkey wrap.
  await expect(page.getByRole("heading", { name: "Set up locked notes" })).toBeVisible();
  await page.getByLabel("Lock password (10+ characters)").fill(LOCK_PW);
  await page.getByLabel("Confirm lock password").fill(LOCK_PW);
  await page.getByRole("button", { name: "Also unlock with passkey" }).click();
  await expect(page.getByText("Passkey unlock ready for this device.")).toBeVisible();
  await page.getByRole("button", { name: "Next: Recovery code" }).click();

  // Setup step 2: recovery code is unskippable until last 4 chars are confirmed.
  const recoveryCode = (await page.getByTestId("recovery-code").textContent())?.trim() ?? "";
  expect(recoveryCode.split("-")).toHaveLength(8);
  const finishBtn = page.getByRole("button", { name: "Finish setup" });
  await expect(finishBtn).toBeDisabled();
  const lastGroup = recoveryCode.split("-").at(-1) ?? "";
  await page.getByLabel("Type the last 4 characters to confirm").fill(lastGroup.toLowerCase());
  await expect(finishBtn).toBeEnabled();
  // The first setup reaches the server but its response is lost; the retry gets 409
  // already_setup for this very key and must count as done, not "set up elsewhere".
  let setupDropped = false;
  await page.route("**/api/lock/setup", async (route) => {
    if (setupDropped) return route.continue();
    setupDropped = true;
    await route.fetch();
    await route.abort("connectionreset");
  });
  await finishBtn.click();
  await expect(page.getByText("Could not finish setup. Check your connection")).toBeVisible();
  await finishBtn.click();
  await page.unroute("**/api/lock/setup");

  // Lock confirmation dialog: verify attachment warning + edit visible title before locking.
  await expect(page.getByRole("heading", { name: "Lock this note?" })).toBeVisible();
  await expect(page.getByText("Attached files in this note stay unencrypted.")).toBeVisible();
  const titleInput = page.getByLabel("This title stays visible");
  await expect(titleInput).toHaveValue("Bitmart key leakme");
  await titleInput.fill("Bitmart account");
  await page.getByRole("button", { name: "Lock note", exact: true }).click();

  // Verify encrypted on server and zero plaintext in localStorage / IndexedDB.
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  const serverNote = (await page.evaluate(async (id) => {
    const r = await fetch(`/api/notes/${id}`);
    return r.json();
  }, noteId)) as { title: string; body: string; locked: string | null };
  expect(serverNote.title).toBe("Bitmart account");
  expect(serverNote.body).toBe("Bitmart account");
  expect(typeof serverNote.locked).toBe("string");
  expect(JSON.stringify(serverNote)).not.toContain(SECRET);
  expect(JSON.stringify(serverNote)).not.toContain("leakme");

  const storageWhileUnlocked = await inspectClientStorage(page);
  expect(storageWhileUnlocked.local).not.toContain(SECRET);
  expect(storageWhileUnlocked.idb).not.toContain(SECRET);

  // 3. List shows lock icon and no snippet; search matches title only.
  await page.getByRole("button", { name: "Back to list" }).click();
  const lockedRow = page.locator(".note-row", { hasText: "Bitmart account" });
  await expect(lockedRow).toBeVisible();
  await expect(lockedRow.getByRole("img", { name: "Locked" })).toBeVisible();
  await expect(lockedRow).not.toContainText(SECRET);

  const search = page.getByLabel("Search notes");
  await search.fill("hunter2");
  await expect(page.getByText("No notes match “hunter2”")).toBeVisible();
  await search.fill("Bitmart");
  await expect(lockedRow).toBeVisible();
  await search.fill("");
  // The phone's floating New note hides while search has focus (the keyboard is up).
  await search.blur();

  // 3b. Locking a brand-new note while its first plain save is still pending: the save
  // timer must not fire during the dialog, so the only PUT is the encrypted one.
  const freshPuts: string[] = [];
  const recordPut = (req: Request) => {
    if (req.method() === "PUT" && req.url().includes("/api/notes/")) {
      freshPuts.push(req.postData() ?? "");
    }
  };
  page.on("request", recordPut);
  await page.getByRole("button", { name: "New note" }).click();
  await editor.fill("# Fresh lock\nfresh-note-leak-check");
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Lock note" }).click();
  await expect(page.getByRole("heading", { name: "Lock this note?" })).toBeVisible();
  // Longer than the 1 s save debounce.
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: "Lock note", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  await page.waitForTimeout(1500);
  page.off("request", recordPut);
  expect(freshPuts).toHaveLength(1);
  expect(freshPuts[0]).toContain('"locked"');
  expect(freshPuts[0]).not.toContain("fresh-note-leak-check");
  await page.getByRole("button", { name: "Back to list" }).click();

  // 4. Open locked note, manually lock, verify DOM + storage cleared, then unlock with passkey.
  await lockedRow.click();
  await expect(page.locator(".editor-preview")).toContainText(SECRET);
  await page.getByRole("button", { name: "Lock notes" }).click();

  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(SECRET);
  expect(await page.locator(".editor-textarea").count()).toBe(0);

  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.locator(".editor-preview")).toContainText(SECRET);
  // The edited visible title went in as a new first line; the original one is still there.
  await expect(page.locator(".editor-preview")).toContainText("Bitmart key leakme");

  // 4b. A locked note that fails to decrypt must not offer to remove its lock: that would
  // save an empty body over the envelope.
  const brokenId = await page.evaluate(async () => {
    const lock = (await (await fetch("/api/lock")).json()) as { kid: string };
    const b64 = (n: number) =>
      btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n))));
    const id = crypto.randomUUID();
    const env = JSON.stringify({ v: 1, kid: lock.kid, iv: b64(12), ct: b64(48) });
    await fetch(`/api/notes/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Broken lock", locked: env, version: 0 }),
    });
    history.pushState(null, "", `/n/${id}`);
    dispatchEvent(new PopStateEvent("popstate"));
    return id;
  });
  await expect(page.getByText("Could not decrypt this note.")).toBeVisible();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Remove lock" }).click();
  await expect(page.getByText("This note could not be decrypted")).toBeVisible();
  await expect(page.getByRole("heading", { name: /Remove lock from/ })).toHaveCount(0);
  const broken = (await page.evaluate(async (id) => {
    const r = await fetch(`/api/notes/${id}`);
    const note = (await r.json()) as { locked: string | null };
    // Out of the way of the exports below.
    await fetch(`/api/notes/${id}`, { method: "DELETE" });
    await fetch(`/api/trash/${id}`, { method: "DELETE" });
    return note;
  }, brokenId)) as { locked: string | null };
  expect(typeof broken.locked).toBe("string");
  await page.evaluate((id) => {
    history.pushState(null, "", `/n/${id}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, noteId);
  await expect(page.locator(".editor-preview")).toContainText(SECRET);

  // 5. Second browser context (no local passkey hint): password unlock + recovery code unlock.
  const cookies = await context.cookies();
  const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx2.addCookies(cookies);
  const page2 = await ctx2.newPage();
  await page2.goto(`${baseURL}/n/${noteId}`);
  await expect(page2.getByLabel("Lock password")).toBeVisible();

  // The lock password changes on device 1 after device 2 loaded its lock state: the new
  // password must work on device 2 without a reload.
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Change lock password" }).click();
  await page.getByRole("button", { name: "Verify with passkey" }).click();
  await page.getByLabel("New lock password (10+ characters)").fill(NEW_LOCK_PW);
  await page.getByLabel("Confirm new lock password").fill(NEW_LOCK_PW);
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("heading", { name: "Change lock password" })).toHaveCount(0);
  await page.getByRole("button", { name: "Back to notes" }).click();
  await lockedRow.click();
  await expect(page.locator(".editor-preview")).toContainText(SECRET);

  await page2.getByLabel("Lock password").fill(NEW_LOCK_PW);
  await page2.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page2.getByText("Unlock with this device’s passkey next time?")).toBeVisible();
  await page2.getByRole("button", { name: "Not now" }).click();
  await expect(page2.locator(".editor-preview")).toContainText(SECRET);

  // Lock page2 and unlock with recovery code (testing case + O/0 I/1 normalization).
  await page2.getByRole("button", { name: "Lock notes" }).click();
  await page2.getByRole("button", { name: "Use recovery code" }).click();
  const mangled = recoveryCode.toLowerCase().replaceAll("0", "o").replaceAll("1", "l");
  await page2.getByLabel("Recovery code").fill(mangled);
  await page2.getByRole("button", { name: "Unlock", exact: true }).click();
  await page2.getByRole("button", { name: "Not now" }).click();
  await expect(page2.locator(".editor-preview")).toContainText(SECRET);

  // 6. Conflict copy on a locked note stays encrypted on the server.
  // Edit in page1 so server version advances, then edit stale version in page2.
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Note content").fill(`# Bitmart account\n${SECRET}\nfrom-device-1`);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });

  await page2.getByRole("button", { name: "Edit" }).click();
  await page2
    .getByLabel("Note content")
    .fill(`# Bitmart account\n${SECRET}\nconflict-from-device-2`);
  await expect(page2.getByText("Edited elsewhere — your copy was saved as")).toBeVisible({
    timeout: 5000,
  });

  const allNotesAfterConflict = (await page2.evaluate(async () => {
    const r = await fetch("/api/notes");
    return r.json();
  })) as { notes: Array<{ id: string; title: string; locked: boolean; snippet: string }> };
  const conflictSummary = allNotesAfterConflict.notes.find((n) =>
    n.title.includes("(conflict copy)"),
  );
  if (!conflictSummary) throw new Error("Missing conflict copy summary");
  expect(conflictSummary.locked).toBe(true);
  expect(conflictSummary.snippet).toBe("");
  const conflictFull = (await page2.evaluate(async (id: string) => {
    const r = await fetch(`/api/notes/${id}`);
    return r.json();
  }, conflictSummary.id)) as { locked: string | null };
  expect(typeof conflictFull.locked).toBe("string");
  expect(JSON.stringify(conflictFull)).not.toContain("conflict-from-device-2");
  await ctx2.close();

  // 7. Recently deleted: locked note requires unlock before rendering, and restores locked.
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect(page.locator(".note-row", { hasText: "Bitmart account" })).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({ hasText: "Moved to Recently deleted" }),
  ).toBeVisible();
  await expect(page.locator("body")).not.toContainText(SECRET);

  await page.getByRole("button", { name: "Lock notes" }).click();
  await page.goto(`/trash/${noteId}`);
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(SECRET);
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.locator(".editor-preview")).toContainText(SECRET);
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.locator(".editor-preview")).toContainText(SECRET);

  // 8. Export zips: default encrypted (.locked.json + LOCKED-NOTES.txt + lock-wraps.json)
  //    vs. unlocked "Include locked notes as plain text" (via in-app navigation so LK stays loaded).
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  const [encDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download all notes (.zip)" }).click(),
  ]);
  const encZipPath = await encDownload.path();
  if (!encZipPath) throw new Error("Missing encrypted export zip path");
  const encEntries = unzipSync(new Uint8Array(await readFile(encZipPath)));
  const encNames = Object.keys(encEntries);
  expect(encNames).toContain("LOCKED-NOTES.txt");
  expect(encNames).toContain("lock-wraps.json");
  const lockedJsonName = encNames.find((n) => n.endsWith(".locked.json"));
  const wrapsBytes = encEntries["lock-wraps.json"];
  const lockedBytes = lockedJsonName ? encEntries[lockedJsonName] : undefined;
  if (!wrapsBytes || !lockedBytes) throw new Error("Missing expected encrypted zip entries");
  const exportedWraps = JSON.parse(strFromU8(wrapsBytes)) as {
    wraps: Array<{ kind: string }>;
  };
  expect(exportedWraps.wraps.map((w) => w.kind).sort()).toEqual(["password", "recovery"]);
  expect(strFromU8(lockedBytes)).not.toContain(SECRET);

  await page.getByLabel("Include locked notes as plain text").check();
  const [plainDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download all notes (.zip)" }).click(),
  ]);
  const plainZipPath = await plainDownload.path();
  if (!plainZipPath) throw new Error("Missing plaintext export zip path");
  const plainEntries = unzipSync(new Uint8Array(await readFile(plainZipPath)));
  expect(Object.keys(plainEntries)).not.toContain("LOCKED-NOTES.txt");
  expect(Object.keys(plainEntries)).not.toContain("lock-wraps.json");
  const joinedPlain = Object.values(plainEntries)
    .map((u8) => strFromU8(u8))
    .join("\n");
  expect(joinedPlain).toContain(SECRET);

  // 9. Remove lock turns the note back into a normal searchable note.
  await page.getByRole("button", { name: "Back to notes" }).click();
  await page
    .locator(".note-row", {
      has: page.locator(".note-row-title", { hasText: /^Bitmart account$/ }),
    })
    .click();
  await expect(page.locator(".editor-preview")).toContainText(SECRET);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Remove lock" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove lock" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByLabel("Search notes").fill("hunter2");
  await expect(
    page.locator(".note-row", {
      has: page.locator(".note-row-title", { hasText: /^Bitmart account$/ }),
    }),
  ).toBeVisible();
  await page.getByLabel("Search notes").fill("");

  // 10. Auto-lock after 5 minutes idle via Playwright clock.
  await page.locator(".note-row", { hasText: "(conflict copy)" }).click();
  await expect(page.locator(".editor-preview")).toContainText("conflict-from-device-2");
  await page.clock.fastForward(5 * 60 * 1000 + 2_000);
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("conflict-from-device-2");

  // 11. Destructive reset while locked erases all locked notes while keeping unlocked notes.
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Reset locked notes" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Type RESET").fill("RESET");
  await page.getByRole("button", { name: "Erase locked notes" }).click();
  await expect(page.getByRole("button", { name: "Set up locked notes" })).toBeVisible();

  await page.getByRole("button", { name: "Back to notes" }).click();
  await expect(page.locator(".note-row", { hasText: "Plain note" })).toBeVisible();
  await expect(page.locator(".note-row", { hasText: "Bitmart account" })).toBeVisible();
  await expect(page.locator(".note-row", { hasText: "(conflict copy)" })).toHaveCount(0);
});
