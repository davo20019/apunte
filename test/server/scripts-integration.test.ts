import { describe, expect, it } from "vitest";
import { ApiClient } from "../../scripts/lib/client.js";
import { planEvernoteImport } from "../../scripts/lib/evernote.js";
import { executeImportPlan, md5Hex } from "../../scripts/lib/import-common.js";
import { planKeepImport } from "../../scripts/lib/keep.js";
import type { NoteSummary } from "../../src/server/types.js";
import { testApp } from "./helpers.js";
import { envelope, newKid, storeWraps } from "./lock-fixtures.js";

const ORIGIN = "https://apunte.example";
const encoder = new TextEncoder();

async function connectedClient() {
  const ctx = await testApp();
  const fetchViaApp: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return Promise.resolve(ctx.app.request(url, init));
  };
  const client = new ApiClient(ORIGIN, ctx.writeToken, fetchViaApp);
  const readClient = new ApiClient(ORIGIN, ctx.readToken, fetchViaApp);
  const search = async (q: string): Promise<NoteSummary[]> => {
    const res = await ctx.app.request(`${ORIGIN}/api/notes?q=${encodeURIComponent(q)}`, {
      headers: { Authorization: `Bearer ${ctx.writeToken}` },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { notes: NoteSummary[] }).notes;
  };
  return { client, readClient, search, ctx };
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6]);

describe("ApiClient integration against real server routes", () => {
  it("putNote returns created then exists on 409, and round-trips files and lists", async () => {
    const { app, writeToken } = await testApp();
    const fetchViaApp: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(app.request(url, init));
    };

    const client = new ApiClient(ORIGIN, writeToken, fetchViaApp);
    const id = "11111111-1111-4111-8111-111111111111";

    expect(
      await client.putNote(id, {
        body: "# Imported\nbody",
        version: 0,
        path: "Work/Ideas",
        source: "notion",
        sourceRef: id,
      }),
    ).toBe("created");

    // Second put with version 0 gets 409 -> "exists"
    expect(
      await client.putNote(id, {
        body: "# Imported again",
        version: 0,
        source: "notion",
        sourceRef: id,
      }),
    ).toBe("exists");

    // Note count stays 1
    const listed = await client.listNotes();
    expect(listed.notes).toHaveLength(1);
    expect(listed.notes[0]?.path).toBe("Work/Ideas");

    const fetched = await client.getNote(id);
    expect(fetched.body).toBe("# Imported\nbody");

    // File put, list, get round-trip
    const bytes = new Uint8Array([9, 8, 7, 6]);
    await client.putFile("notion/0123456789abcdef/pic.png", bytes, "image/png");
    const fileList = await client.listFiles();
    expect(fileList.keys).toEqual(["notion/0123456789abcdef/pic.png"]);
    expect(await client.getFile("notion/0123456789abcdef/pic.png")).toEqual(bytes);
  });
});

describe("Evernote importer end to end against real server routes", () => {
  it("imports notes, files, dates and tags, then skips or overwrites on re-run", async () => {
    const { client, search } = await connectedClient();
    const enex = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">
<en-export export-date="20240301T120000Z" application="Evernote" version="10.0">
  <note>
    <title>Quarterly plan</title>
    <created>20240115T093000Z</created>
    <updated>20240220T171500Z</updated>
    <tag>zephyrtag</tag>
    <note-attributes><source-url>https://example.com/plan</source-url></note-attributes>
    <content><![CDATA[<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">
<en-note><div>Goals for the quarter</div><div><en-todo checked="true"/>Ship importer</div><div><en-todo checked="false"/>Write docs</div><div><en-media hash="${md5Hex(PNG)}" type="image/png"/></div></en-note>]]></content>
    <resource>
      <data encoding="base64">${base64(PNG)}</data>
      <mime>image/png</mime>
      <resource-attributes><file-name>chart.png</file-name></resource-attributes>
    </resource>
  </note>
</en-export>`;
    const plan = planEvernoteImport(new Map([["Work.enex", encoder.encode(enex)]]));
    expect(plan.notes).toHaveLength(1);
    const id = plan.notes[0]?.id as string;

    const first = await executeImportPlan(plan, { sourceName: "evernote", client, log: () => {} });
    expect(first).toEqual({
      importedNotes: 1,
      importedFiles: 1,
      skipped: 0,
      skippedLocked: 0,
      failed: [],
    });

    const note = await client.getNote(id);
    expect(note.source).toBe("evernote");
    expect(note.sourceRef).toBe(id);
    expect(note.path).toBe("Work");
    expect(note.title).toBe("Quarterly plan");
    expect(note.createdAt).toBe(Date.UTC(2024, 0, 15, 9, 30, 0));
    expect(note.updatedAt).toBe(Date.UTC(2024, 1, 20, 17, 15, 0));
    expect(note.body).toContain("- [x] Ship importer");
    expect(note.body).toContain("- [ ] Write docs");
    expect(note.body).toContain("Tags: zephyrtag");
    expect(note.body).toContain("Source: https://example.com/plan");
    const link = note.body.match(/!\[[^\]]*\]\(\/files\/(evernote\/[^)]+)\)/);
    expect(link).not.toBeNull();
    const key = link?.[1] as string;
    expect(plan.files.map((file) => file.key)).toEqual([key]);

    expect((await search("zephyrtag")).map((hit) => hit.id)).toEqual([id]);
    expect(await client.getFile(key)).toEqual(PNG);

    const again = await executeImportPlan(plan, { sourceName: "evernote", client, log: () => {} });
    expect(again.importedNotes).toBe(0);
    expect(again.skipped).toBe(1);
    expect(again.failed).toEqual([]);

    const forced = await executeImportPlan(plan, {
      sourceName: "evernote",
      client,
      force: true,
      log: () => {},
    });
    expect(forced.importedNotes).toBe(1);
    expect(forced.skipped).toBe(0);
    expect(forced.failed).toEqual([]);
    const overwritten = await client.getNote(id);
    expect(overwritten.version).toBe(2);
    expect(overwritten.body).toBe(note.body);
    expect((await client.listNotes()).notes).toHaveLength(1);
  });
});

describe("Google Keep importer end to end against real server routes", () => {
  it("imports active and archived notes, skips trash and twins, then skips or overwrites", async () => {
    const { client, search } = await connectedClient();
    const json = (value: Record<string, unknown>) => encoder.encode(JSON.stringify(value));
    const files = new Map<string, Uint8Array>([
      [
        "Takeout/Keep/Groceries.json",
        json({
          title: "Groceries",
          textContent: "",
          listContent: [
            { text: "Milk", isChecked: true },
            { text: "Bread", isChecked: false },
          ],
          attachments: [{ filePath: "photo.jpeg", mimetype: "image/jpeg" }],
          labels: [{ name: "Home" }, { name: "weeklyshop" }],
          isTrashed: false,
          isArchived: false,
          createdTimestampUsec: 1_700_000_000_123_456,
          userEditedTimestampUsec: 1_700_000_500_654_321,
        }),
      ],
      ["Takeout/Keep/Groceries.html", encoder.encode("<html><body>Groceries</body></html>")],
      ["Takeout/Keep/photo.jpg", JPEG],
      [
        "Takeout/Keep/Ideas.json",
        json({
          title: "Ideas",
          textContent: "Build a birdhouse",
          labels: [{ name: "Projects" }],
          isTrashed: false,
          isArchived: true,
          createdTimestampUsec: 1_690_000_000_000_000,
          userEditedTimestampUsec: 1_690_000_100_000_000,
        }),
      ],
      [
        "Takeout/Keep/Old.json",
        json({ title: "Old", textContent: "gone", isTrashed: true, isArchived: false }),
      ],
    ]);

    const plan = planKeepImport(files);
    expect(plan.skipped).toEqual(
      expect.arrayContaining([
        { path: "Takeout/Keep/Old.json", reason: "trashed note" },
        { path: "Takeout/Keep/Groceries.html", reason: "HTML twin of JSON note" },
      ]),
    );
    expect(plan.notes).toHaveLength(2);
    expect(plan.files).toHaveLength(1);
    const groceries = plan.notes.find((n) => n.body.startsWith("# Groceries\n"));
    const ideas = plan.notes.find((n) => n.body.startsWith("# Ideas\n"));
    const groceriesId = groceries?.id as string;
    const ideasId = ideas?.id as string;

    const first = await executeImportPlan(plan, { sourceName: "keep", client, log: () => {} });
    expect(first).toEqual({
      importedNotes: 2,
      importedFiles: 1,
      skipped: 0,
      skippedLocked: 0,
      failed: [],
    });

    const note = await client.getNote(groceriesId);
    expect(note.source).toBe("keep");
    expect(note.sourceRef).toBe(groceriesId);
    expect(note.path).toBe("Home");
    expect(note.createdAt).toBe(1_700_000_000_123);
    expect(note.updatedAt).toBe(1_700_000_500_654);
    expect(note.body).toContain("- [x] Milk");
    expect(note.body).toContain("- [ ] Bread");
    expect(note.body).toContain("Labels: Home, weeklyshop");
    const link = note.body.match(/!\[photo\.jpg\]\(\/files\/(keep\/[^)]+)\)/);
    expect(link).not.toBeNull();
    const key = link?.[1] as string;

    const archived = await client.getNote(ideasId);
    expect(archived.source).toBe("keep");
    expect(archived.path).toBe("Archive/Projects");
    expect(archived.createdAt).toBe(1_690_000_000_000);
    expect(archived.updatedAt).toBe(1_690_000_100_000);
    expect(archived.body).toContain("Build a birdhouse");

    expect((await search("weeklyshop")).map((hit) => hit.id)).toEqual([groceriesId]);
    expect(await search("gone")).toEqual([]);
    expect(await client.getFile(key)).toEqual(JPEG);
    expect((await client.listFiles()).keys).toEqual([key]);

    const again = await executeImportPlan(plan, { sourceName: "keep", client, log: () => {} });
    expect(again).toEqual({
      importedNotes: 0,
      importedFiles: 1,
      skipped: 2,
      skippedLocked: 0,
      failed: [],
    });

    const forced = await executeImportPlan(plan, {
      sourceName: "keep",
      client,
      force: true,
      log: () => {},
    });
    expect(forced.importedNotes).toBe(2);
    expect(forced.failed).toEqual([]);
    expect((await client.getNote(groceriesId)).version).toBe(2);
    expect((await client.listNotes()).notes).toHaveLength(2);
  });
});

describe("importers and locked notes", () => {
  it("re-runs, --force included, skip a note that was locked since, and report it", async () => {
    const { client, ctx } = await connectedClient();
    const id = "44444444-4444-4444-8444-444444444444";
    const plan = {
      notes: [{ id, body: "# Wifi\npassword hunter2", path: null, sourceRef: "keep-1" }],
      files: [],
      skipped: [],
    };
    const log = () => {};
    expect(await executeImportPlan(plan, { sourceName: "keep", client, log })).toMatchObject({
      importedNotes: 1,
      skippedLocked: 0,
    });

    // The person locks it in the app.
    const kid = newKid();
    await ctx.deps.notes.setupLock(ctx.userId, storeWraps(ctx.userId, kid, ctx.deps.now()));
    const res = await ctx.deps.notes.saveNote(ctx.userId, {
      id,
      body: "Wifi",
      title: "Wifi",
      locked: envelope(kid),
      baseVersion: 1,
      actor: "owner",
      now: ctx.deps.now(),
    });
    expect(res.ok).toBe(true);
    const before = await ctx.deps.notes.getNote(ctx.userId, id);

    for (const force of [false, true]) {
      const lines: string[] = [];
      const again = await executeImportPlan(plan, {
        sourceName: "keep",
        client,
        force,
        log: (m) => lines.push(m),
      });
      expect(again).toEqual({
        importedNotes: 0,
        importedFiles: 0,
        skipped: 0,
        skippedLocked: 1,
        failed: [],
      });
      expect(lines).toContain(`Skipped locked note Wifi (${id})`);
    }
    expect(await ctx.deps.notes.getNote(ctx.userId, id)).toEqual(before);
    expect(await client.putNote(id, { body: "# x", version: 0 }, true)).toBe("exists");
    expect(await client.putNoteOutcome(id, { body: "# x", version: 0 }, true)).toBe("locked");
    expect(await client.putNoteOutcome(id, { body: "# x", version: 0 })).toBe("locked");
  });

  it("a read token gets the locked note's envelope for the exporter", async () => {
    const { readClient, ctx } = await connectedClient();
    const kid = newKid();
    await ctx.deps.notes.setupLock(ctx.userId, storeWraps(ctx.userId, kid, ctx.deps.now()));
    const id = "55555555-5555-4555-8555-555555555555";
    const env = envelope(kid);
    await ctx.deps.notes.saveNote(ctx.userId, {
      id,
      body: "Keys",
      title: "Keys",
      locked: env,
      baseVersion: 0,
      actor: "owner",
      now: ctx.deps.now(),
    });
    const listed = await readClient.listNotes();
    expect(listed.notes.map((n) => [n.id, n.locked, n.snippet])).toEqual([[id, true, ""]]);
    const note = await readClient.getNote(id);
    expect(note).toMatchObject({ id, title: "Keys", body: "Keys", locked: env });
  });
});
