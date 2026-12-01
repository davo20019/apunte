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
  await expect(page.getByText("No notes yet.")).toBeVisible();
  // With a mouse, the shortcut is named; on a touch screen, the button.
  await expect(page.getByText("Press + or Alt+N to write your first note.")).toBeVisible();

  // 2. Tap +, type title "Hello", press Enter into the body, type "world", see "Saved".
  await page.getByRole("button", { name: "New note" }).click();
  const titleField = page.getByLabel("Note title");
  const editor = page.getByLabel("Note content");
  await expect(titleField).toBeVisible();
  await expect(editor).toBeVisible();
  await expect(titleField).toBeFocused();
  // Title is visually larger and bolder than body text so the two are unmistakable.
  const [titleSize, bodySize, titleWeight] = await Promise.all([
    titleField.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
    editor.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
    titleField.evaluate((el) => Number(getComputedStyle(el).fontWeight)),
  ]);
  expect(titleSize).toBeGreaterThan(bodySize + 4);
  expect(titleWeight).toBeGreaterThanOrEqual(700);
  await titleField.fill("Hello");
  await page.keyboard.press("Enter");
  await expect(editor).toBeFocused();
  await page.keyboard.type("world");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });

  // 3. Go back, see "Hello" in the list.
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();

  // 4. Reload, "Hello" is still there.
  await page.reload();
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();

  // 4b. On a phone, New note floats over the list (not while searching, not in the editor);
  // a wide screen keeps it in the header.
  const fab = page.locator(".fab");
  const headerNew = page.locator(".header-new-has-fab");
  await expect(fab).toBeVisible();
  await expect(fab).toHaveAccessibleName("New note");
  await expect(headerNew).toBeHidden();
  await page.getByLabel("Search notes").focus();
  await expect(fab).toBeHidden();
  await page.getByLabel("Search notes").blur();
  await expect(fab).toBeVisible();
  await page.locator(".note-row", { hasText: "Hello" }).click();
  await expect(page.getByRole("button", { name: "Edit" })).toBeVisible();
  await expect(fab).toBeHidden();
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(headerNew).toBeVisible();
  await expect(fab).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(fab).toBeVisible();

  // 5. Search "wor" -> see "Hello"; search "zzz" -> see none.
  const search = page.getByLabel("Search notes");
  await search.fill("wor");
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();
  await search.fill("zzz");
  await expect(page.getByText("No notes match “zzz”")).toBeVisible();
  await expect(page.getByRole("button", { name: "Search all folders" })).toHaveCount(0);
  await search.fill("");
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();

  // 6. The note opens formatted. Scrolling, dragging or a long press does not start editing;
  // a tap on a line does, with the caret on that line. Go offline, type, see "Not saved —
  // retrying", tap Done to read it again, go online, see "Saved".
  await page.locator(".note-row", { hasText: "Hello" }).click();
  const view = page.locator(".editor-preview");
  await expect(view.getByRole("heading", { name: "Hello" })).toBeVisible();
  await expect(editor).toBeHidden();
  await expect(titleField).toHaveValue("Hello");
  await expect(editor).toHaveValue("world");
  await expect(page.getByRole("toolbar", { name: "Formatting" })).toHaveCount(0);

  const word = await view.getByText("world").boundingBox();
  if (!word) throw new Error("no paragraph");
  await page.mouse.move(word.x + 4, word.y + word.height / 2);
  await page.mouse.down();
  await page.mouse.move(word.x + 4, word.y + word.height / 2 + 40, { steps: 5 });
  await page.mouse.up();
  await page.mouse.move(word.x + 4, word.y + word.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(700);
  await page.mouse.up();
  await page.mouse.wheel(0, 200);
  await expect(editor).toBeHidden();

  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await view.getByRole("heading", { name: "Hello" }).click();
  await expect(titleField).toBeFocused();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(editor).toBeHidden();

  await view.getByText("world").click();
  await expect(editor).toBeFocused();
  const caretLine = () =>
    editor.evaluate(
      (ta: HTMLTextAreaElement) => ta.value.slice(0, ta.selectionStart).split("\n").length - 1,
    );
  expect(await caretLine()).toBe(0);
  await expect(page.getByRole("button", { name: "Done" })).toBeVisible();
  await expect(page.getByRole("toolbar", { name: "Formatting" })).toBeVisible();

  await context.setOffline(true);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("offline line");
  await expect(editor).toHaveValue("world\noffline line");
  await expect(page.getByText("Not saved — retrying")).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "Done" }).click();
  await expect(editor).toBeHidden();
  await expect(view.getByText("offline line")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit" })).toBeVisible();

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

  // 9. The home-screen shortcut opens a new, empty note, ready to type its title.
  await page.goto("/new");
  await expect(page).toHaveURL(/\/n\/[0-9a-f-]{36}$/);
  await expect(titleField).toHaveValue("");
  await expect(editor).toHaveValue("");
  await expect(titleField).toBeFocused();

  // 10. Sharing from another app opens the shared text as a new, saved note.
  await page.goto(
    "/share?title=Soup&text=Lentils%20and%20lemon&url=https%3A%2F%2Fexample.com%2Fsoup",
  );
  await expect(titleField).toHaveValue("Soup");
  await expect(editor).toHaveValue("Lentils and lemon\n\nhttps://example.com/soup");
  await expect(editor).toBeVisible();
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

  // 12. Tapping a checklist box in the formatted note ticks that exact line and saves it,
  // without starting to edit.
  await page.goto("/new");
  await editor.fill("# Shopping\n- [ ] milk\n- [ ] milk\n```\n- [ ] code\n```");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "Done" }).click();
  const boxes = page.locator(".editor-preview input[type=checkbox]");
  await expect(boxes).toHaveCount(2);
  await boxes.nth(1).click();
  await expect(boxes.nth(1)).toBeChecked();
  await expect(editor).toBeHidden();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  const ticked = "# Shopping\n- [ ] milk\n- [x] milk\n```\n- [ ] code\n```";
  const noteUrl = `/api/notes/${page.url().split("/n/")[1]}`;
  await expect
    .poll(async () => (await (await page.request.get(noteUrl)).json()).body, { timeout: 5000 })
    .toBe(ticked);
  // A ticked item is crossed out and quieter, in its place; the box's tap area is 44px.
  const items = page.locator(".editor-preview li.task");
  await expect(items.nth(1)).toHaveClass(/task-done/);
  await expect(items.nth(1).locator(".task-row")).toHaveCSS("text-decoration-line", "line-through");
  await expect(items.nth(0).locator(".task-row")).toHaveCSS("text-decoration-line", "none");
  const hit = await page.locator(".editor-preview .task-box").first().boundingBox();
  expect(hit && hit.width >= 44 && hit.height >= 44).toBe(true);
  const row = await items.nth(0).locator(".task-row").boundingBox();
  expect(row?.height).toBeGreaterThanOrEqual(44);
  // A tap on an item's text ticks it too, and does not start editing; a second tap unticks it.
  await items.nth(0).getByText("milk").click();
  await expect(boxes.nth(0)).toBeChecked();
  await expect(editor).toBeHidden();
  await expect(items.nth(0)).toHaveClass(/task-done/);
  await expect
    .poll(async () => (await (await page.request.get(noteUrl)).json()).body, { timeout: 5000 })
    .toBe("# Shopping\n- [x] milk\n- [x] milk\n```\n- [ ] code\n```");
  await items.nth(0).getByText("milk").click();
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(editor).toBeHidden();
  await expect
    .poll(async () => (await (await page.request.get(noteUrl)).json()).body, { timeout: 5000 })
    .toBe(ticked);

  // 13. The formatting bar and list typing: Checklist, then two items with Enter.
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/new");
  const checklist = page.getByRole("button", { name: "Checklist" });
  await expect(checklist).toBeVisible();
  const bar = await page.getByRole("toolbar", { name: "Formatting" }).boundingBox();
  const area = await page.locator(".editor-surface").boundingBox();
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
  // Escape is Done; Edit goes back to typing.
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
  await expect(page.getByRole("toolbar", { name: "Formatting" })).toHaveCount(0);
  await page.getByRole("button", { name: "Edit" }).click();
  await expect(editor).toBeFocused();

  // 14. Folders: move a note into a new nested folder, browse to it, start a note there.
  await page.goto("/");
  await page.locator(".note-row", { hasText: "Hello" }).click();
  await expect(titleField).toHaveValue("Hello");
  await expect(editor).toHaveValue("world\noffline line");
  const helloUrl = `/api/notes/${page.url().split("/n/")[1]}`;
  const move = page.getByRole("dialog", { name: "Move to folder" });
  // On a touch screen the folder name field waits for a tap, so no keyboard covers the list.
  const cdpTouch = await context.newCDPSession(page);
  await cdpTouch.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Move to folder" }).click();
  await expect(move.getByRole("button", { name: "No folder" })).toBeVisible();
  await expect(move.getByLabel("Folder name")).not.toBeFocused();
  await move.getByRole("button", { name: "Cancel" }).click();
  await expect(move).toBeHidden();
  await cdpTouch.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await cdpTouch.detach();
  // With a mouse it is ready to type.
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Move to folder" }).click();
  await expect(move.getByLabel("Folder name")).toBeFocused();
  await move.getByLabel("Folder name").fill("Work/Ideas");
  await move.getByRole("button", { name: "New folder “Work/Ideas”" }).click();
  await expect(move).toBeHidden();
  await expect
    .poll(async () => (await (await page.request.get(helloUrl)).json()).path, { timeout: 5000 })
    .toBe("Work/Ideas");
  await expect(titleField).toHaveValue("Hello");
  await expect(editor).toHaveValue("world\noffline line");

  await page.getByRole("button", { name: "Back to list" }).click();
  const helloRow = page.locator(".note-row", { hasText: "Hello" });
  await expect(helloRow.locator(".note-row-path")).toHaveText("Work/Ideas");
  // The Notion import already made a Work folder; count what is in it now.
  const workCount = async () => {
    const { folders } = (await (await page.request.get("/api/folders")).json()) as {
      folders: { path: string; count: number }[];
    };
    return folders
      .filter((f) => f.path === "Work" || f.path.startsWith("Work/"))
      .reduce((sum, f) => sum + f.count, 0);
  };
  const inWork = await workCount();
  expect(inWork).toBeGreaterThan(1);
  // The All notes | Folders control swaps the home screen in place; search is on All notes only.
  await page.getByRole("tab", { name: "Folders" }).click();
  await expect(page).toHaveURL(/\/folders$/);
  await expect(page.getByRole("tab", { name: "Folders" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "Apuntes" })).toBeVisible();
  await expect(page.getByLabel("Search notes")).toHaveCount(0);
  // Only top-level folders show at first; the chevron opens Work without leaving the screen.
  const rows = page.locator(".folder-row");
  const ideasName = rows.locator(".folder-name").getByText("Ideas", { exact: true });
  await expect(ideasName).toHaveCount(0);
  const showWork = page.getByRole("button", { name: "Show subfolders of Work" });
  await expect(showWork).toHaveAttribute("aria-expanded", "false");
  await showWork.click();
  await expect(page).toHaveURL(/\/folders$/);
  await expect(ideasName).toBeVisible();
  // It stays open after a reload, and opening the app at / returns to Folders.
  await page.goto("/");
  await expect(page).toHaveURL(/\/folders$/);
  await expect(page.getByRole("button", { name: "Hide subfolders of Work" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  const folderNames = await rows.locator(".folder-name").allTextContents();
  const work = folderNames.indexOf("Work");
  expect(work).toBeGreaterThanOrEqual(0);
  expect(folderNames[work + 1]).toBe("Ideas");
  const workRow = rows.nth(work);
  const ideasRow = rows.nth(work + 1);
  await expect(workRow.locator(".folder-count")).toHaveText(String(inWork));
  await expect(ideasRow.locator(".folder-count")).toHaveText("1");
  const indent = async (row: typeof workRow) =>
    (await row.locator(".folder-name").boundingBox())?.x ?? 0;
  expect(await indent(ideasRow)).toBeGreaterThan(await indent(workRow));

  // Inside a nested folder, back goes up one level to its parent.
  await ideasRow.click();
  await expect(page).toHaveURL(/\/\?folder=Work%2FIdeas$/);
  await expect(page.getByRole("heading", { name: "Ideas" })).toBeVisible();
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await page.getByRole("button", { name: "Work", exact: true }).click();
  await expect(page).toHaveURL(/\/\?folder=Work$/);
  await expect(page.getByRole("heading", { name: "Work" })).toBeVisible();
  await expect(helloRow.locator(".note-row-path")).toHaveText("Ideas");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Work" })).toBeVisible();
  await expect(helloRow).toBeVisible();
  await expect(page.locator(".note-row")).toHaveCount(inWork);
  await expect(page.locator(".note-row-title", { hasText: "Soup" })).toHaveCount(0);

  await page.getByRole("button", { name: "New note" }).click();
  await editor.fill("# Inside\nwork");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  const insideUrl = `/api/notes/${page.url().split("/n/")[1]}`;
  expect((await (await page.request.get(insideUrl)).json()).path).toBe("Work");
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page.getByRole("heading", { name: "Work" })).toBeVisible();
  const insideRow = page.locator(".note-row", { hasText: "Inside" });
  await expect(insideRow).toBeVisible();
  await expect(insideRow.locator(".note-row-path")).toHaveCount(0);

  // At the top level, back reads "Folders" and returns to the tree.
  await page.getByRole("button", { name: "Folders", exact: true }).click();
  await expect(page).toHaveURL(/\/folders$/);
  await expect(
    page.locator(".folder-row", { hasText: "Work" }).first().locator(".folder-count"),
  ).toHaveText(String(inWork + 1));
  await page.getByRole("tab", { name: "All notes" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Apuntes" })).toBeVisible();

  // Search inside a folder looks in that folder; "Search all folders" runs it on every note.
  await page.goto("/?folder=Work");
  await page.getByLabel("Search notes").fill("Inside");
  await expect(page.locator(".note-row-title", { hasText: "Inside" })).toBeVisible();
  await page.getByLabel("Search notes").fill("Soup");
  await expect(page.getByText("No notes match “Soup”")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Work" })).toBeVisible();
  await page.getByRole("button", { name: "Search all folders" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Apuntes" })).toBeVisible();
  await expect(page.getByLabel("Search notes")).toHaveValue("Soup");
  await expect(page.locator(".note-row-title", { hasText: "Soup" })).toBeVisible();
  // Opening a folder starts a new list there.
  await page.getByRole("tab", { name: "Folders" }).click();
  await rows.locator(".folder-name").getByText("Ideas", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Ideas" })).toBeVisible();
  await expect(page.getByLabel("Search notes")).toHaveValue("");
  await page.getByLabel("Search notes").fill("zzz");
  await expect(page.getByText("No notes match “zzz”")).toBeVisible();
  await page.getByLabel("Search notes").fill("");
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();
  // A folder with nothing in it says so.
  await page.goto("/?folder=Nowhere");
  await expect(page.getByText("No notes in this folder.")).toBeVisible();
  await page.getByRole("button", { name: "Folders", exact: true }).click();
  await page.getByRole("tab", { name: "All notes" }).click();

  // 15. Delete asks nothing: the note goes at once, and Undo, above the New note button,
  // brings it back and opens it.
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Recently deleted" })).toHaveCount(0);
  const soupTitle = page.locator(".note-row-title", { hasText: "Soup" });
  const deleteOpenNote = async () => {
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
  };
  await page.locator(".note-row", { hasText: "Soup" }).click();
  await expect(titleField).toHaveValue("Soup");
  const soupId = page.url().split("/n/")[1];
  await deleteOpenNote();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Apuntes" })).toBeVisible();
  await expect(soupTitle).toHaveCount(0);
  const snackbar = page.getByRole("status").filter({ hasText: "Moved to Recently deleted" });
  await expect(snackbar).toBeVisible();
  await expect(snackbar).toHaveAttribute("aria-live", "polite");
  const undo = snackbar.getByRole("button", { name: "Undo" });
  const toastBox = await page.locator(".snackbar").boundingBox();
  const fabBox = await fab.boundingBox();
  if (!toastBox || !fabBox) throw new Error("no snackbar or button");
  expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(fabBox.y);
  await undo.click();
  await expect(page).toHaveURL(new RegExp(`/n/${soupId}$`));
  await expect(titleField).toHaveValue("Soup");
  await expect(snackbar).toHaveCount(0);
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(soupTitle).toBeVisible();
  await page.getByRole("tab", { name: "Folders" }).click();
  await expect(page.getByRole("tab", { name: "All notes" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Recently deleted/ })).toHaveCount(0);

  // Without Undo the message stays through moving around, then goes, and the note is in
  // Recently deleted: find it there, read it, restore it.
  await page.getByRole("tab", { name: "All notes" }).click();
  await page.locator(".note-row", { hasText: "Soup" }).click();
  await expect(titleField).toHaveValue("Soup");
  await deleteOpenNote();
  await expect(snackbar).toBeVisible();
  await expect(soupTitle).toHaveCount(0);
  await page.getByRole("tab", { name: "Folders" }).click();
  await expect(snackbar).toBeVisible();
  await expect(snackbar).toBeHidden({ timeout: 8000 });

  const trashRow = page.getByRole("link", { name: /Recently deleted/ });
  await expect(trashRow.locator(".folder-count")).toHaveText("1");
  await trashRow.click();
  await expect(page).toHaveURL(/\/trash$/);
  await expect(page.getByRole("button", { name: "Folders", exact: true })).toBeVisible();
  await expect(page.getByText("Notes are erased 30 days after you delete them.")).toBeVisible();
  const soupRow = page.locator(".note-row", { hasText: "Soup" });
  await expect(soupRow.locator(".note-row-meta")).toHaveText("30 days left");
  await soupRow.click();
  await expect(page).toHaveURL(/\/trash\/[0-9a-f-]{36}$/);
  await expect(page.getByLabel("Deleted note")).toContainText("Lentils and lemon");
  await expect(page.getByLabel("Note content")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(0);
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page).toHaveURL(/\/n\/[0-9a-f-]{36}$/);
  await expect(titleField).toHaveValue("Soup");
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page.locator(".note-row-title", { hasText: "Soup" })).toBeVisible();
  await page.getByRole("tab", { name: "Folders" }).click();
  await expect(page.getByRole("tab", { name: "All notes" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Recently deleted/ })).toHaveCount(0);

  // Delete now erases one note; Delete all erases the rest.
  await page.goto("/");
  for (const title of ["Gone one", "Gone two"]) {
    await page.getByRole("button", { name: "New note" }).click();
    await editor.fill(`# ${title}\nbye`);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
    await deleteOpenNote();
    await expect(page.locator(".note-row-title", { hasText: title })).toHaveCount(0);
    await expect(snackbar).toBeVisible();
  }
  await page.goto("/trash");
  const goneOne = page.locator(".note-row", { hasText: "Gone one" });
  await goneOne.click();
  await expect(page.getByLabel("Deleted note")).toContainText("Gone one");
  await page.getByRole("button", { name: "Delete now" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm.getByRole("heading", { name: "Delete this note?" })).toBeVisible();
  await expect(confirm.getByText("It will be erased now. This can’t be undone.")).toBeVisible();
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page).toHaveURL(/\/trash$/);
  await expect(goneOne).toHaveCount(0);
  await expect(page.locator(".note-row", { hasText: "Gone two" })).toBeVisible();

  await page.getByRole("button", { name: "Delete all" }).click();
  await expect(confirm.getByRole("heading", { name: "Delete 1 note?" })).toBeVisible();
  await confirm.getByRole("button", { name: "Delete all" }).click();
  await expect(page.getByText("No recently deleted notes.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete all" })).toHaveCount(0);
  await page.getByRole("button", { name: "Folders", exact: true }).click();
  await expect(page.getByRole("tab", { name: "All notes" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Recently deleted/ })).toHaveCount(0);

  // 16. Grid: cards with checklists drawn, for all notes, folders and search; it opens notes
  // and is remembered after a reload; then back to the list.
  await page.goto("/");
  await page.getByRole("tab", { name: "All notes" }).click();
  await expect(page.locator(".note-row").first()).toBeVisible();
  await page.getByRole("button", { name: "Show as grid" }).click();
  const asList = page.getByRole("button", { name: "Show as list" });
  await expect(asList).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".note-row")).toHaveCount(0);
  const shopping = page
    .locator(".note-card")
    .filter({ has: page.locator(".note-card-title", { hasText: /^Shopping$/ }) });
  await expect(shopping).toBeVisible();
  await expect(shopping.locator(".pl-task")).toHaveCount(2);
  await expect(shopping.locator(".pl-task.pl-done")).toHaveCount(1);
  await expect(shopping.locator(".pl-done .pl-text")).toHaveCSS(
    "text-decoration-line",
    "line-through",
  );
  await expect(shopping.locator(".pl", { hasText: "- [ ] code" })).toBeVisible();

  await page.getByLabel("Search notes").fill("Soup");
  await expect(page.locator(".note-card-title", { hasText: "Soup" })).toBeVisible();
  await page.getByLabel("Search notes").fill("");
  await page.goto("/?folder=Work");
  await expect(page.locator(".note-card")).toHaveCount(inWork + 1);
  await expect(
    page.locator(".note-card", { hasText: "Hello" }).locator(".note-card-path"),
  ).toHaveText("Ideas");

  await page.goto("/");
  await expect(page).toHaveURL(/\/$/);
  await shopping.click();
  await expect(page).toHaveURL(/\/n\/[0-9a-f-]{36}$/);
  await expect(page.locator(".editor-preview input[type=checkbox]")).toHaveCount(2);
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(shopping).toBeVisible();
  await page.reload();
  await expect(shopping).toBeVisible();
  await expect(asList).toHaveAttribute("aria-pressed", "true");

  await asList.click();
  await expect(page.getByRole("button", { name: "Show as grid" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(page.locator(".note-card")).toHaveCount(0);
  await expect(page.locator(".note-row-title", { hasText: "Shopping" }).first()).toBeVisible();
  await page.reload();
  await expect(page.locator(".note-row-title", { hasText: "Shopping" }).first()).toBeVisible();

  // 17. A checklist note reads as its progress in the list.
  await expect(
    page.locator(".note-row", { has: page.locator(".note-row-title", { hasText: /^Shopping$/ }) }),
  ).toContainText("1 of 2 done · milk, milk");

  // 18. A note with only a title lets it wrap onto the second line.
  const longTitle = "A note with only a title, long enough to need a second line on a phone";
  await page.getByRole("button", { name: "New note" }).click();
  await editor.fill(`# ${longTitle}`);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "Back to list" }).click();
  const titleOnly = page.locator(".note-row", { hasText: longTitle });
  await expect(titleOnly).toHaveClass(/title-only/);
  await expect(titleOnly.locator(".note-row-sub")).toHaveCount(0);
  const titleBox = await titleOnly.locator(".note-row-title").boundingBox();
  expect(titleBox?.height ?? 0).toBeGreaterThan(30);

  // 19. Pin to top: the note leads a Pinned group, above Others, in the list and the grid,
  // in its folders too; search ignores it; Unpin puts it back.
  const sectionLabels = page.locator(".list-section-label");
  await expect(sectionLabels).toHaveCount(0);
  await page.locator(".note-row", { hasText: "Hello" }).click();
  await expect(titleField).toHaveValue("Hello");
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Pin to top" }).click();
  await expect
    .poll(async () => (await (await page.request.get(helloUrl)).json()).pinnedAt, {
      timeout: 5000,
    })
    .toBeGreaterThan(0);
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(sectionLabels).toHaveText(["Pinned", "Others"]);
  await expect(page.locator(".note-row").first()).toContainText("Hello");
  await expect(
    page.locator(".note-row", { hasText: "Hello" }).getByRole("img", { name: "Pinned" }),
  ).toBeVisible();
  await expect(page.locator(".note-row", { hasText: "Hello" })).toHaveCount(1);
  await page.reload();
  await expect(sectionLabels).toHaveText(["Pinned", "Others"]);
  await expect(page.locator(".note-row").first()).toContainText("Hello");

  await page.getByRole("button", { name: "Show as grid" }).click();
  await expect(sectionLabels).toHaveText(["Pinned", "Others"]);
  const pinnedCards = page.locator(".card-section").first().locator(".note-card");
  await expect(pinnedCards).toHaveCount(1);
  await expect(pinnedCards.first()).toContainText("Hello");
  await expect(pinnedCards.first().getByRole("img", { name: "Pinned" })).toBeVisible();
  await page.goto("/?folder=Work");
  await expect(sectionLabels).toHaveText(["Pinned", "Others"]);
  await expect(pinnedCards).toHaveCount(1);
  await expect(page.locator(".note-card")).toHaveCount(inWork + 1);
  await page.getByRole("button", { name: "Show as list" }).click();

  await page.goto("/");
  await page.getByLabel("Search notes").fill("Hello");
  await expect(page.locator(".note-row-title", { hasText: "Hello" })).toBeVisible();
  await expect(sectionLabels).toHaveCount(0);
  await page.getByLabel("Search notes").fill("");
  await expect(sectionLabels).toHaveText(["Pinned", "Others"]);

  await page.locator(".note-row", { hasText: "Hello" }).click();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Unpin" }).click();
  await expect
    .poll(async () => (await (await page.request.get(helloUrl)).json()).pinnedAt, {
      timeout: 5000,
    })
    .toBeNull();
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page.locator(".note-row", { hasText: "Hello" })).toBeVisible();
  await expect(sectionLabels).toHaveCount(0);

  // 20. Settings keeps agent tokens on its Advanced page.
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("button", { name: "Create agent token" })).toHaveCount(0);
  await page.getByRole("button", { name: "Advanced" }).click();
  await expect(page).toHaveURL(/\/settings\/advanced$/);
  await page.getByRole("button", { name: "Create agent token" }).click();
  await page.getByLabel("Token name").fill("Laptop agent");
  await page.getByRole("button", { name: "Create token" }).click();
  await expect(page.getByText("Copy this token now — it won’t be shown again.")).toBeVisible();
  await expect(page.getByText("Laptop agent")).toBeVisible();
  await page.getByRole("button", { name: "Back to settings" }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();

  // 21. On wide screens, detail scrollbars sit on the pane edge and side margins scroll.
  await page.setViewportSize({ width: 1440, height: 520 });
  const detailBox = await page.locator(".pane-detail").boundingBox();
  const settingsBox = await page.locator(".settings-screen").boundingBox();
  if (!detailBox || !settingsBox) throw new Error("missing settings layout boxes");
  expect(Math.round(settingsBox.x + settingsBox.width)).toBe(
    Math.round(detailBox.x + detailBox.width),
  );
  await page.mouse.move(detailBox.x + detailBox.width - 40, detailBox.y + 200);
  await page.mouse.wheel(0, 240);
  await expect
    .poll(() => page.locator(".settings-screen").evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);

  await page.setViewportSize({ width: 1440, height: 720 });
  await page.getByRole("button", { name: "New note" }).click();
  await expect(titleField).toBeVisible();
  await titleField.fill("Desktop Scroll Check");
  const longBody = [
    ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} to overflow desktop view.`),
    "```",
    "const codeBlockSizeCheck = true;",
    "```",
  ].join("\n\n");
  await editor.fill(longBody);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });

  const editDetailBox = await page.locator(".pane-detail").boundingBox();
  const surface = page.locator(".editor-surface");
  const surfaceBox = await surface.boundingBox();
  if (!editDetailBox || !surfaceBox) throw new Error("missing editor layout boxes");
  expect(Math.round(surfaceBox.x + surfaceBox.width)).toBe(
    Math.round(editDetailBox.x + editDetailBox.width),
  );
  await surface.evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.mouse.move(editDetailBox.x + editDetailBox.width - 40, editDetailBox.y + 260);
  await page.mouse.wheel(0, 260);
  await expect.poll(() => surface.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  await page.getByRole("button", { name: "Done" }).click();
  await expect(view).toBeVisible();
  const previewBox = await view.boundingBox();
  if (!previewBox) throw new Error("missing preview layout box");
  expect(Math.round(previewBox.x + previewBox.width)).toBe(
    Math.round(editDetailBox.x + editDetailBox.width),
  );
  // Code inside pre does not shrink twice.
  const [preFont, codeFont] = await Promise.all([
    view.locator("pre").evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
    view.locator("pre code").evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
  ]);
  expect(codeFont).toBeCloseTo(preFont, 1);

  await view.evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.mouse.move(editDetailBox.x + editDetailBox.width - 40, editDetailBox.y + 260);
  await page.mouse.wheel(0, 260);
  await expect.poll(() => view.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  // Clicking in the outer blank margin keeps preview mode instead of jumping into the editor.
  await page.mouse.click(editDetailBox.x + 40, editDetailBox.y + 260);
  await expect(editor).toBeHidden();

  // 22. In-app Text size in Settings scales notes without overriding html font-size,
  // persists across reload, and keeps phone grid & FAB clearance readable.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings");
  const defaultBodyPx = await page
    .locator(".settings-row-title")
    .first()
    .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  await page.getByRole("button", { name: "Large", exact: true }).click();
  const largeBodyPx = await page
    .locator(".settings-row-title")
    .first()
    .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(largeBodyPx).toBeGreaterThan(defaultBodyPx + 1.5);
  expect(await page.evaluate(() => document.documentElement.style.fontSize)).toBe("");
  await page.reload();
  await expect(page.getByRole("button", { name: "Large", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // On a 390px phone with Large text, the grid drops to 1 column so cards stay readable.
  await page.getByRole("button", { name: "Back to notes" }).click();
  await page.getByRole("button", { name: "Show as grid" }).click();
  await expect(page.locator(".card-col")).toHaveCount(1);
  // Last list item clears the floating New note button when scrolled to the bottom.
  await page.getByRole("button", { name: "Show as list" }).click();
  const listPaddingBottom = await page
    .locator(".note-list")
    .evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
  expect(listPaddingBottom).toBeGreaterThanOrEqual(80);
  // Reset back to Default cleanly.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Default", exact: true }).click();
});
