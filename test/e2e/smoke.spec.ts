import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { expect, test } from "@playwright/test";
import { unzipSync, zipSync } from "fflate";

async function notionFixtureZip(): Promise<Buffer> {
  const root = join(process.cwd(), "test/fixtures/notion-export");
  const files: Record<string, Uint8Array> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files[relative(root, full)] = new Uint8Array(await readFile(full));
    }
  };
  await walk(root);
  return Buffer.from(zipSync(files));
}

test("full user flow with passkey, notes, search, offline retry, and re-login", async ({
  page,
  context,
}) => {
  // Attach a CDP virtual WebAuthn authenticator so passkeys work end-to-end.
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  // 1. Open /setup?code=test-setup, register a passkey, land on the empty list.
  await page.goto("/setup?code=test-setup");
  await expect(page.getByLabel("Setup code")).toHaveValue("test-setup");
  await page.getByRole("button", { name: "Create passkey" }).click();
  await expect(page.getByText("No apuntes yet.")).toBeVisible();

  // 2. Tap +, type "# Hello\nworld", see "Saved".
  await page.getByRole("button", { name: "New note" }).click();
  const editor = page.getByLabel("Note content");
  await expect(editor).toBeVisible();
  await editor.fill("# Hello\nworld");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });

  // 3. Go back, see "Hello" in the list.
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();

  // 4. Reload, "Hello" is still there.
  await page.reload();
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();

  // 5. Search "wor" -> see "Hello"; search "zzz" -> see none.
  const search = page.getByLabel("Search notes");
  await search.fill("wor");
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();
  await search.fill("zzz");
  await expect(page.getByText("No matching apuntes.")).toBeVisible();
  await search.fill("");
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();

  // 6. Open the note, go offline, type more, see "Not saved — retrying", go online, see "Saved".
  await page.locator(".note-row", { hasText: "Hello" }).click();
  await expect(editor).toHaveValue("# Hello\nworld");

  await context.setOffline(true);
  await editor.fill("# Hello\nworld\noffline line");
  await expect(page.getByText("Not saved — retrying")).toBeVisible({ timeout: 5000 });

  await context.setOffline(false);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 10_000 });

  // 7. Sign out, then sign in again with the passkey.
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in with passkey" })).toBeVisible();

  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();

  // 8. Import the Notion fixture from Settings, see its notes, then import again and see them skipped.
  const zip = {
    name: "Notion-Export.zip",
    mimeType: "application/zip",
    buffer: await notionFixtureZip(),
  };
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Import notes" }).click();
  await page.locator('input[type="file"]').setInputFiles(zip);
  await expect(page.getByText("Done. Imported 11 notes.")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Back to settings" }).click();
  await page.getByRole("button", { name: "Back to notes" }).click();
  await expect(page.locator(".note-row-title", { hasText: "Welcome" })).toBeVisible();
  await expect(page.locator(".note-row-title", { hasText: "Launch" })).toBeVisible();
  await page.goto("/import");
  await page.locator('input[type="file"]').setInputFiles(zip);
  await expect(page.getByText("Skipped 11 notes already in Apunte.")).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText("Done. Imported 0 notes.")).toBeVisible();

  // 8b. Download everything from Settings: notes and their attached files in one zip.
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download all notes (.zip)" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("apunte-export.zip");
  const exported = unzipSync(new Uint8Array(await readFile(await download.path())));
  const names = Object.keys(exported);
  expect(names.some((n) => /^notes\/(.+\/)?welcome-[0-9a-f]{8}\.md$/.test(n))).toBe(true);
  expect(names).toContain("files/notion/bc09c2590d2502c8/pic.png");
  await expect(page.getByRole("button", { name: "Download all notes (.zip)" })).toBeEnabled();

  // 9. The home-screen shortcut opens a new, empty note.
  await page.goto("/new");
  await expect(page).toHaveURL(/\/n\/[0-9a-f-]{36}$/);
  await expect(editor).toHaveValue("");

  // 10. Sharing from another app opens the shared text as a new, saved note.
  await page.goto(
    "/share?title=Soup&text=Lentils%20and%20lemon&url=https%3A%2F%2Fexample.com%2Fsoup",
  );
  await expect(editor).toHaveValue("# Soup\n\nLentils and lemon\n\nhttps://example.com/soup");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page.locator(".note-row-title", { hasText: "Soup" })).toBeVisible();

  // 11. Shared while signed out: kept through sign-in, then opened.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.goto(
    "/share?text=Read%20later%20https%3A%2F%2Fexample.com%2Fa&url=https%3A%2F%2Fexample.com%2Fa",
  );
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await expect(editor).toHaveValue("Read later https://example.com/a");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });

  // 12. Tapping a checklist box in the preview ticks that exact line and saves it.
  await page.goto("/new");
  await editor.fill("# Shopping\n- [ ] milk\n- [ ] milk\n```\n- [ ] code\n```");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Preview" }).click();
  const boxes = page.locator(".editor-preview input[type=checkbox]");
  await expect(boxes).toHaveCount(2);
  await boxes.nth(1).click();
  await expect(boxes.nth(1)).toBeChecked();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  const ticked = "# Shopping\n- [ ] milk\n- [x] milk\n```\n- [ ] code\n```";
  const noteUrl = `/api/notes/${page.url().split("/n/")[1]}`;
  await expect
    .poll(async () => (await (await page.request.get(noteUrl)).json()).body, { timeout: 5000 })
    .toBe(ticked);

  // 13. The formatting bar and list typing: Checklist, then two items with Enter.
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/new");
  await editor.click();
  const checklist = page.getByRole("button", { name: "Checklist" });
  await expect(checklist).toBeVisible();
  const bar = await page.getByRole("toolbar", { name: "Formatting" }).boundingBox();
  const area = await editor.boundingBox();
  expect(bar && area && bar.y >= area.y + area.height - 1).toBe(true);
  await checklist.click();
  await expect(editor).toBeFocused();
  await page.keyboard.type("milk");
  await page.keyboard.press("Enter");
  await page.keyboard.type("eggs");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("done");
  const listNote = `/api/notes/${page.url().split("/n/")[1]}`;
  await expect
    .poll(async () => (await (await page.request.get(listNote)).json()).body, { timeout: 5000 })
    .toBe("- [ ] milk\n- [ ] eggs\ndone");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).not.toHaveValue("- [ ] milk\n- [ ] eggs\ndone");
});
