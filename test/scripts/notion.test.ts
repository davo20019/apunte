import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runImport } from "../../scripts/import-notion";
import { ApiClient } from "../../scripts/lib/client";
import { type PlannedNote, planImport, readExport } from "../../scripts/lib/notion";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/notion-export");

const hex = (n: number) => `0123456789abcdef0123456789abcd${n.toString(16).padStart(2, "0")}`;
const uuid = (n: number) => `01234567-89ab-cdef-0123-456789abcd${n.toString(16).padStart(2, "0")}`;
const ID = {
  welcome: uuid(1),
  launch: uuid(4),
  visuals: uuid(5),
  tasks: uuid(6),
  milk: uuid(7),
  report: uuid(8),
  cafe: uuid(9),
  notesWork: uuid(10),
  notesPersonal: uuid(12),
  zipped: uuid(14),
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOTE_COUNT = 11;

let exportFiles: Map<string, Uint8Array>;
let plan: ReturnType<typeof planImport>;
let tmp: string;

const note = (id: string): PlannedNote => {
  const found = plan.notes.find((n) => n.id === id);
  if (!found) throw new Error(`no note ${id}`);
  return found;
};
const byTitle = (title: string) => plan.notes.filter((n) => n.body.startsWith(`# ${title}\n`));

beforeAll(async () => {
  exportFiles = await readExport(FIXTURE);
  plan = planImport(exportFiles);
  tmp = await mkdtemp(join(tmpdir(), "apunte-notion-"));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("readExport", () => {
  it("reads a folder with forward-slash relative paths", () => {
    expect(exportFiles.has(`Welcome ${hex(1)}.md`)).toBe(true);
    expect(exportFiles.has(`Work ${hex(2)}/Projects ${hex(3)}/Launch ${hex(4)}.md`)).toBe(true);
    for (const path of exportFiles.keys()) expect(path).not.toContain("\\");
  });

  it("unpacks an inner zip next to where it sits", () => {
    expect(exportFiles.has("Export-Part-2.zip")).toBe(false);
    expect(exportFiles.has(`Archive ${hex(13)}/Zipped Page ${hex(14)}.md`)).toBe(true);
  });

  it("reads a zip, unpacks nested zips, and skips macOS junk and folders", async () => {
    const inner = zipSync({ "Deep.md": strToU8("deep") });
    const zip = zipSync({
      "Top.md": strToU8("top"),
      "Folder/": new Uint8Array(0),
      "Folder/Child.md": strToU8("child"),
      "Folder/Part-1.zip": inner,
      "__MACOSX/._Top.md": strToU8("junk"),
      "Folder/.DS_Store": strToU8("junk"),
    });
    const zipPath = join(tmp, "export.zip");
    await writeFile(zipPath, zip);

    const files = await readExport(zipPath);
    expect([...files.keys()].sort()).toEqual(["Folder/Child.md", "Folder/Deep.md", "Top.md"]);
    expect(new TextDecoder().decode(files.get("Folder/Deep.md"))).toBe("deep");
  });

  it("gives the same plan from a zip of the fixture as from the folder", async () => {
    const zipPath = join(tmp, "fixture.zip");
    await writeFile(zipPath, zipSync(Object.fromEntries(exportFiles)));
    expect(planImport(await readExport(zipPath))).toEqual(plan);
  });
});

describe("planImport", () => {
  it("plans every page and database once", () => {
    expect(plan.notes).toHaveLength(NOTE_COUNT);
    expect(new Set(plan.notes.map((n) => n.id)).size).toBe(NOTE_COUNT);
    for (const n of plan.notes) {
      expect(n.id).toMatch(UUID);
      expect(n.sourceRef).toBe(n.id);
    }
  });

  it("uses the UUID form of the hex suffix as the id", () => {
    expect(note(ID.welcome).body.startsWith("# Welcome\n\n")).toBe(true);
    expect(note(ID.launch).body.startsWith("# Launch\n\n")).toBe(true);
    const upper = planImport(
      new Map([["Loud 0123456789ABCDEF0123456789ABCDEF.md", strToU8("hi")]]),
    );
    expect(upper.notes[0]?.id).toBe("01234567-89ab-cdef-0123-456789abcdef");
  });

  it("gives a page without a hex suffix a stable id derived from its path", async () => {
    const expected = createHash("sha256").update("Plain Page.md").digest("hex").slice(0, 32);
    const first = byTitle("Plain Page");
    const second = planImport(await readExport(FIXTURE)).notes.filter((n) =>
      n.body.startsWith("# Plain Page\n"),
    );
    expect(first).toHaveLength(1);
    expect(first[0]?.id).toMatch(UUID);
    expect(first[0]?.id.replaceAll("-", "")).toBe(expected);
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(first[0]?.path).toBeNull();
    expect(first[0]?.body).toBe("# Plain Page\n\nNo heading and no id in the file name.\n");
  });

  it("strips the hex suffix from titles and folder paths", () => {
    expect(note(ID.welcome).path).toBeNull();
    expect(note(ID.launch).path).toBe("Work/Projects");
    expect(note(ID.milk).path).toBe("Tasks");
    expect(note(ID.milk).body).toBe("# Buy milk\n\nStatus: Done\n");
    expect(note(ID.zipped).path).toBe("Archive");
  });

  it("does not repeat a heading the file already has", () => {
    expect(note(ID.launch).body.match(/^# Launch$/gm)).toHaveLength(1);
    const other = planImport(new Map([[`Mine ${hex(40)}.md`, strToU8("# Other\n\ntext\n")]]));
    expect(other.notes[0]?.body).toBe("# Mine\n\n# Other\n\ntext\n");
  });

  it("rewrites page links to /n/<id>, including percent-encoded and relative ones", () => {
    const welcome = note(ID.welcome).body;
    expect(welcome).toContain(`[Launch plan](/n/${ID.launch})`);
    expect(welcome).toContain(`[Café](/n/${ID.cafe})`);
    expect(welcome).toContain(`[Plain](/n/${byTitle("Plain Page")[0]?.id})`);
    expect(welcome).toContain(`[Tasks](/n/${ID.tasks})`);
    expect(note(ID.launch).body).toContain(`[Welcome](/n/${ID.welcome})`);
    expect(note(ID.zipped).body).toContain(`[Welcome](/n/${ID.welcome})`);
  });

  it("leaves external links alone", () => {
    const welcome = note(ID.welcome).body;
    expect(welcome).toContain("[Notion](https://www.notion.so/help)");
    expect(welcome).toContain("[Mail](mailto:someone@example.com)");
    expect(welcome).toContain("[Top](#welcome)");
  });

  it("uploads an image once even when two pages use it", async () => {
    const bytes = new Uint8Array(await readFile(join(FIXTURE, `Visuals ${hex(5)}/pic.png`)));
    const key = `notion/${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}/pic.png`;
    expect(key).toMatch(/^notion\/[0-9a-f]{16}\/pic\.png$/);

    expect(note(ID.welcome).body).toContain(`![The picture](/files/${key})`);
    expect(note(ID.visuals).body).toContain(`![pic](/files/${key})`);
    expect(plan.files).toHaveLength(1);
    expect(plan.files[0]?.key).toBe(key);
    expect(plan.files[0]?.contentType).toBe("image/png");
    expect(plan.files[0]?.data).toEqual(bytes);
  });

  it("leaves a link to a file that is not in the export unchanged", () => {
    expect(note(ID.welcome).body).toContain("![Gone](missing.png)");
  });

  it("makes file keys from safe characters only and picks content types", () => {
    const data = strToU8("%PDF");
    const result = planImport(
      new Map<string, Uint8Array>([
        ["Doc.md", strToU8("[a](My%20r%C3%A9sum%C3%A9%20(v2).pdf) [b](blob.xyz)")],
        ["My résumé (v2).pdf", data],
        ["blob.xyz", strToU8("?")],
      ]),
    );
    const keys = result.files.map((f) => f.key);
    for (const key of keys) expect(key).toMatch(/^notion\/[0-9a-f]{16}\/[A-Za-z0-9._-]+$/);
    expect(keys.some((k) => k.endsWith("/My-r-sum---v2-.pdf"))).toBe(true);
    expect(result.files.map((f) => f.contentType).sort()).toEqual([
      "application/octet-stream",
      "application/pdf",
    ]);
    expect(result.notes[0]?.body).toContain(`[a](/files/${keys.find((k) => k.endsWith(".pdf"))})`);
  });

  it("turns the database CSV into a table note", () => {
    expect(note(ID.tasks).path).toBeNull();
    expect(note(ID.tasks).body).toBe(
      [
        "# Tasks",
        "",
        "| Name | Status | Notes |",
        "| --- | --- | --- |",
        "| Buy milk | Done | Whole, not skim |",
        '| Write report | In progress | Says "draft" second line \\| piped |',
        "",
      ].join("\n"),
    );
  });

  it("skips _all.csv: not a note, not a file", () => {
    expect(byTitle("Tasks")).toHaveLength(1);
    expect(byTitle("Tasks")[0]?.body).not.toContain("Created");
    expect(plan.files.some((f) => f.key.includes("csv"))).toBe(false);
    expect(plan.skipped.map((s) => s.path)).toEqual([`Tasks ${hex(6)}_all.csv`]);
  });

  it("keeps two pages titled Notes in different folders as two notes", () => {
    const notes = byTitle("Notes");
    expect(notes.map((n) => n.id).sort()).toEqual([ID.notesWork, ID.notesPersonal].sort());
    expect(note(ID.notesWork).path).toBe("Work");
    expect(note(ID.notesPersonal).path).toBe("Personal");
  });

  it("plans the page from the inner zip", () => {
    expect(note(ID.zipped).body.startsWith("# Zipped Page\n\nFrom the inner zip.")).toBe(true);
  });

  it("plans the unicode page with its title intact", () => {
    expect(note(ID.cafe).body).toBe("# Café ñandú\n\nUn apunte con acentos.\n");
  });

  it("matches links to decomposed (NFD) file names", () => {
    const result = planImport(
      new Map([
        ["A.md", strToU8("[c](Caf%C3%A9.md)")],
        ["Café.md".normalize("NFD"), strToU8("x")],
      ]),
    );
    const cafe = result.notes.find((n) => n.body.startsWith("# Café\n"));
    expect(cafe).toBeDefined();
    expect(result.notes.find((n) => n !== cafe)?.body).toContain(`[c](/n/${cafe?.id})`);
  });
});

/** A fetch that behaves like the notes and files API, backed by memory. */
function fakeApi(token: string) {
  const notes = new Map<string, Record<string, unknown> & { version: number }>();
  const files = new Map<string, { data: Uint8Array; contentType: string }>();
  const calls: string[] = [];
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.headers.get("Authorization") !== `Bearer ${token}`) {
      return json({ error: "unauthorized" }, 401);
    }

    const noteId = /^\/api\/notes\/([^/]+)$/.exec(url.pathname)?.[1];
    if (noteId && req.method === "PUT") {
      if (req.headers.get("Content-Type") !== "application/json") return json({}, 415);
      const input = (await req.json()) as Record<string, unknown> & { version: number };
      const current = notes.get(noteId);
      const force = url.searchParams.get("force") === "1";
      if (!force && (current?.version ?? 0) !== input.version) {
        return json({ error: "conflict", note: current }, 409);
      }
      const saved = { ...input, id: noteId, version: (current?.version ?? 0) + 1 };
      notes.set(noteId, saved);
      return json(saved, current ? 200 : 201);
    }
    if (noteId && req.method === "GET") {
      const current = notes.get(noteId);
      return current ? json(current) : json({ error: "not found" }, 404);
    }
    if (url.pathname === "/api/notes" && req.method === "GET") {
      return json({ notes: [...notes.values()], nextCursor: url.searchParams.get("cursor") });
    }

    const apiKey = /^\/api\/files\/(.+)$/.exec(url.pathname)?.[1];
    if (apiKey && req.method === "PUT") {
      files.set(apiKey, {
        data: new Uint8Array(await req.arrayBuffer()),
        contentType: req.headers.get("Content-Type") ?? "",
      });
      return json({ key: apiKey }, 201);
    }
    if (url.pathname === "/api/files" && req.method === "GET") {
      return json({ keys: [...files.keys()], nextCursor: null });
    }
    const fileKey = /^\/files\/(.+)$/.exec(url.pathname)?.[1];
    if (fileKey && req.method === "GET") {
      const file = files.get(fileKey);
      if (!file) return json({ error: "not found" }, 404);
      return new Response(file.data as Uint8Array<ArrayBuffer>, {
        headers: { "Content-Type": file.contentType },
      });
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;

  return { notes, files, calls, fetchImpl };
}

describe("ApiClient", () => {
  it("putNote returns created, then exists on 409, and overwrites with force", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test/", "secret", api.fetchImpl);
    const input = { body: "# A\n", version: 0, source: "notion", sourceRef: "a", path: null };

    expect(await client.putNote("a", input)).toBe("created");
    expect(await client.putNote("a", { ...input, body: "# B\n" })).toBe("exists");
    expect(api.notes.get("a")?.body).toBe("# A\n");
    expect(await client.putNote("a", { ...input, body: "# B\n" }, true)).toBe("created");
    expect(api.notes.get("a")?.body).toBe("# B\n");
    expect(api.calls).toEqual(["PUT /api/notes/a", "PUT /api/notes/a", "PUT /api/notes/a?force=1"]);
  });

  it("throws on other error statuses", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test", "wrong", api.fetchImpl);
    await expect(client.putNote("a", { body: "x", version: 0 })).rejects.toThrow(/401/);
    await expect(client.putFile("notion/k/a.png", new Uint8Array(1), "image/png")).rejects.toThrow(
      /401/,
    );
    await expect(client.getNote("a")).rejects.toThrow(/401/);
  });

  it("round-trips files and lists notes and files", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test", "secret", api.fetchImpl);
    const bytes = new Uint8Array([0, 1, 2, 255]);

    await client.putFile("notion/abc/pic.png", bytes, "image/png");
    expect(api.files.get("notion/abc/pic.png")?.contentType).toBe("image/png");
    expect(await client.getFile("notion/abc/pic.png")).toEqual(bytes);
    expect(await client.listFiles()).toEqual({ keys: ["notion/abc/pic.png"], nextCursor: null });

    await client.putNote("a", { body: "# A\n", version: 0 });
    expect((await client.getNote("a")).body).toBe("# A\n");
    expect((await client.listNotes("next page")).nextCursor).toBe("next page");
    expect(api.calls).toContain("GET /api/notes?cursor=next%20page");
  });
});

describe("runImport", () => {
  it("imports everything once; a second run skips it all", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test", "secret", api.fetchImpl);
    const lines: string[] = [];
    const log = (msg: string) => lines.push(msg);

    const first = await runImport({ source: FIXTURE, client, log });
    expect(first).toEqual({ importedNotes: NOTE_COUNT, importedFiles: 1, skipped: 0, failed: [] });
    expect(lines.at(-1)).toBe(
      `Imported ${NOTE_COUNT} notes, 1 files. Skipped 0 (already there). Failed 0.`,
    );
    expect(api.notes.size).toBe(NOTE_COUNT);
    expect(api.files.size).toBe(1);
    expect(api.notes.get(ID.launch)).toMatchObject({
      version: 1,
      source: "notion",
      sourceRef: ID.launch,
      path: "Work/Projects",
    });
    // Files go up before the notes that point at them.
    const firstNote = api.calls.findIndex((c) => c.startsWith("PUT /api/notes/"));
    expect(api.calls.slice(0, firstNote).every((c) => c.startsWith("PUT /api/files/"))).toBe(true);

    const before = JSON.stringify([...api.notes]);
    const second = await runImport({ source: FIXTURE, client, log });
    expect(second).toEqual({ importedNotes: 0, importedFiles: 1, skipped: NOTE_COUNT, failed: [] });
    expect(lines.at(-1)).toBe(
      `Imported 0 notes, 1 files. Skipped ${NOTE_COUNT} (already there). Failed 0.`,
    );
    expect(api.notes.size).toBe(NOTE_COUNT);
    expect(JSON.stringify([...api.notes])).toBe(before);
  });

  it("overwrites with force", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test", "secret", api.fetchImpl);
    const log = () => {};
    await runImport({ source: FIXTURE, client, log });
    const again = await runImport({ source: FIXTURE, client, force: true, log });
    expect(again.importedNotes).toBe(NOTE_COUNT);
    expect(again.skipped).toBe(0);
    expect(api.notes.get(ID.welcome)?.version).toBe(2);
  });

  it("sends nothing on a dry run", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test", "secret", api.fetchImpl);
    const lines: string[] = [];
    const result = await runImport({
      source: FIXTURE,
      client,
      dryRun: true,
      log: (msg) => lines.push(msg),
    });
    expect(api.calls).toEqual([]);
    expect(result).toEqual({ importedNotes: 0, importedFiles: 0, skipped: 0, failed: [] });
    expect(lines.at(-1)).toBe(`Dry run: would import ${NOTE_COUNT} notes, 1 files.`);
  });

  it("collects failures instead of stopping", async () => {
    const api = fakeApi("secret");
    const failing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith(`/api/notes/${ID.cafe}`)) {
        return new Response("boom", { status: 500 });
      }
      return api.fetchImpl(input, init);
    }) as typeof fetch;
    const client = new ApiClient("https://apunte.test", "secret", failing);
    const lines: string[] = [];

    const result = await runImport({ source: FIXTURE, client, log: (msg) => lines.push(msg) });
    expect(result.importedNotes).toBe(NOTE_COUNT - 1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toContain("Café ñandú");
    expect(lines.at(-2)).toBe(
      `Imported ${NOTE_COUNT - 1} notes, 1 files. Skipped 0 (already there). Failed 1.`,
    );
    expect(lines.at(-1)).toBe(result.failed[0]);
  });
});
