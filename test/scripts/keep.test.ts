import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runKeepImport } from "../../scripts/import-keep";
import { ApiClient, type PutNoteInput } from "../../scripts/lib/client";
import { fileKey, type ImportPlan, stableUuid } from "../../scripts/lib/import-common";
import { planKeepImport, readKeepExport } from "../../scripts/lib/keep";
import { isValidFileKey } from "../../src/shared/file-key";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CREATED_US = 1_690_000_000_123_456;
const UPDATED_US = 1_690_000_001_000_000;
const IMAGE = strToU8("image-bytes");
const SHARED = strToU8("shared-bytes");

const jsonNote = (note: Record<string, unknown>): Uint8Array => strToU8(JSON.stringify(note));

async function put(root: string, relative: string, data: string | Uint8Array): Promise<void> {
  const full = join(root, relative);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, data);
}

async function putAll(root: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [relative, data] of Object.entries(files)) await put(root, relative, data);
}

function noteByTitle(plan: ImportPlan, title: string) {
  const found = plan.notes.find((note) => note.body.startsWith(`# ${title}\n`));
  if (!found) throw new Error(`no note titled ${title}`);
  return found;
}

function skipped(plan: ImportPlan, path: string): string {
  const reason = plan.skipped.find((entry) => entry.path === path)?.reason;
  if (reason === undefined) throw new Error(`no skip for ${path}`);
  return reason;
}

let tmp: string;
let takeoutRoot: string;
let unpackedDir: string;
let singlePath: string;
let zipPath: string;
let e2eDir: string;
let takeoutFiles: Map<string, Uint8Array>;
let plan: ImportPlan;
let trashedPlan: ImportPlan;
let e2ePlan: ImportPlan;
let e2eFiles: Map<string, Uint8Array>;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "apunte-keep-"));
  takeoutRoot = join(tmp, "takeout-root");
  unpackedDir = join(tmp, "Keep");
  singlePath = join(tmp, "single.json");
  zipPath = join(tmp, "takeout.zip");
  e2eDir = join(tmp, "e2e");

  await putAll(
    takeoutRoot,
    Object.fromEntries(
      Object.entries({
        "Keep/Plain.json": jsonNote({
          title: "Plain",
          textContent: "Hello\r\nworld\r\n",
          createdTimestampUsec: CREATED_US,
          userEditedTimestampUsec: UPDATED_US,
        }),
        "Keep/Rich.json": jsonNote({
          title: "Rich",
          textContent: "plain fallback",
          textContentHtml:
            '<h2>Sub</h2><p>Bold <b>word</b>, italic <i>word</i>, <a href="https://example.com/page">docs</a></p>',
        }),
        "Keep/Checklist.json": jsonNote({
          title: "Checklist",
          textContent: "Intro",
          listContent: [
            { text: "buy milk", isChecked: true },
            { text: "call\nback", isChecked: false },
            { textHtml: "<b>urgent</b>", isChecked: false },
          ],
        }),
        "Keep/Café.json": jsonNote({ textContent: "Café plan\nDetails" }),
        "Keep/2023-05-10T14_23_11.123Z.json": jsonNote({
          listContent: [{ text: "one" }, { text: "two", isChecked: true }],
        }),
        "Keep/2023-05-10T14_23_11.123+02_00.json": jsonNote({
          attachments: [{ filePath: "note.m4a", mimetype: "audio/mp4" }],
        }),
        "Keep/My Note (1).json": jsonNote({
          attachments: [{ filePath: "photo.jpeg", mimetype: "image/jpeg" }],
        }),
        "Keep/Labels.json": jsonNote({
          title: "Tagged",
          textContent: "body",
          labels: [{ name: "Work" }, { name: "Urgent" }, { name: "Work" }, { name: " " }],
        }),
        "Keep/Archived.json": jsonNote({
          title: "Archived",
          textContent: "old",
          isArchived: true,
          labels: [{ name: "Work" }],
        }),
        "Keep/Trashed.json": jsonNote({
          title: "Deleted",
          textContent: "gone",
          isTrashed: true,
          labels: [{ name: "Work" }],
        }),
        "Keep/Attachments.json": jsonNote({
          title: "Attachments",
          textContent: "Files",
          attachments: [
            { filePath: "photo.jpeg", mimetype: "image/jpeg" },
            { filePath: "voice.3GP", mimetype: "audio/3gpp" },
            { filePath: "memo.m4a", mimetype: "audio/mp4" },
            { filePath: "missing.png", mimetype: "image/png" },
          ],
        }),
        "Keep/Shared A.json": jsonNote({
          title: "Shared A",
          attachments: [{ filePath: "shared.jpg" }],
        }),
        "Keep/Shared B.json": jsonNote({
          title: "Shared B",
          attachments: [{ filePath: "SHARED.JPG" }],
        }),
        "Keep/Annotations.json": jsonNote({
          title: "Links",
          textContent: "See https://example.com/existing",
          annotations: [
            { title: "Duplicate", url: "https://example.com/existing" },
            { title: "New", url: "https://example.com/new", description: "more" },
            { title: "Bad", url: "javascript:alert(1)" },
          ],
        }),
        "Keep/Empty.json": jsonNote({ isPinned: false, labels: [{ name: "Work" }] }),
        "Keep/Broken.json": "{not json",
        "Keep/Random.json": jsonNote({ foo: "bar" }),
        "Keep/photo.jpg": IMAGE,
        "Keep/voice.3gp": strToU8("voice"),
        "Keep/memo.m4a": strToU8("memo"),
        "Keep/note.m4a": strToU8("note"),
        "Keep/shared.jpg": SHARED,
        "Keep/Plain.html": "<p>twice</p>",
        "Keep/Plain.htm": "<p>twice</p>",
        "archive_browser.html": "<html>index</html>",
        "orphan.txt": "orphan",
        "__MACOSX/._Plain.json": "junk",
      }).map(([relative, data]) => [`Takeout/${relative}`, data]),
    ),
  );

  await putAll(unpackedDir, {
    "Hello.json": jsonNote({
      title: "Hello",
      textContent: "unpacked",
      attachments: [{ filePath: "hi.png" }],
    }),
    "hi.png": strToU8("hi"),
  });
  await put(singlePath, "", jsonNote({ title: "Single", textContent: "solo" }));

  takeoutFiles = await readKeepExport(takeoutRoot);
  await writeFile(
    zipPath,
    zipSync(
      Object.fromEntries([
        ...takeoutFiles,
        ["__MACOSX/._Plain.json", strToU8("junk")],
        ["Takeout/.DS_Store", strToU8("junk")],
      ]),
    ),
  );
  plan = planKeepImport(takeoutFiles);
  trashedPlan = planKeepImport(takeoutFiles, { includeTrashed: true });

  await putAll(e2eDir, {
    "note.json": jsonNote({
      title: "One",
      textContent: "first",
      createdTimestampUsec: 1_700_000_000_000_000,
      userEditedTimestampUsec: 1_700_000_001_000_000,
      attachments: [{ filePath: "pic.png", mimetype: "image/png" }],
    }),
    "pic.png": strToU8("PNG"),
    "trashed.json": jsonNote({
      title: "Trash",
      textContent: "hidden",
      isTrashed: true,
      createdTimestampUsec: 1_700_000_002_000_000,
    }),
  });
  e2eFiles = await readKeepExport(e2eDir);
  e2ePlan = planKeepImport(e2eFiles);
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("readKeepExport", () => {
  it("reads a full Takeout folder and drops macOS junk", async () => {
    expect(takeoutFiles.has("Takeout/Keep/Plain.json")).toBe(true);
    expect(takeoutFiles.has("Takeout/archive_browser.html")).toBe(true);
    expect([...takeoutFiles.keys()].some((path) => path.includes("__MACOSX"))).toBe(false);
    expect([...takeoutFiles.keys()].some((path) => path.endsWith(".DS_Store"))).toBe(false);
  });

  it("reads a zipped Takeout export with the same plan", async () => {
    const zipped = await readKeepExport(zipPath);
    expect(zipped.has("Takeout/Keep/Plain.json")).toBe(true);
    expect([...zipped.keys()].some((path) => path.includes("__MACOSX"))).toBe(false);
    expect(planKeepImport(zipped)).toEqual(plan);
  });

  it("reads an unpacked Keep folder and a single note file", async () => {
    expect([...(await readKeepExport(unpackedDir)).keys()].sort()).toEqual([
      "Hello.json",
      "hi.png",
    ]);
    expect([...(await readKeepExport(singlePath)).keys()]).toEqual(["single.json"]);
    expect(planKeepImport(await readKeepExport(singlePath)).notes[0]?.body).toBe(
      "# Single\n\nsolo\n",
    );
  });
});

describe("planKeepImport", () => {
  it("plans stable ids in sorted path order", () => {
    expect(plan.notes).toHaveLength(13);
    expect(planKeepImport(takeoutFiles)).toEqual(plan);
    expect(new Set(plan.notes.map((note) => note.id)).size).toBe(13);
    for (const note of plan.notes) {
      expect(note.id).toMatch(UUID);
      expect(note.sourceRef).toBe(note.id);
      expect(note.body.startsWith("# ")).toBe(true);
    }
    expect(noteByTitle(plan, "Plain").id).toBe(
      stableUuid("keep", `Takeout/Keep/Plain.json\0${CREATED_US}`),
    );
    const reversed = planKeepImport(
      new Map(
        [...takeoutFiles].reverse().map(([path, data]) => [path.normalize("NFD"), data] as const),
      ),
    );
    expect(reversed).toEqual(plan);
  });

  it("renders plain text and converts microsecond timestamps", () => {
    expect(noteByTitle(plan, "Plain").body).toBe("# Plain\n\nHello\nworld\n");
    expect(noteByTitle(plan, "Plain")).toMatchObject({
      path: null,
      createdAt: Math.floor(CREATED_US / 1000),
      updatedAt: Math.floor(UPDATED_US / 1000),
    });
  });

  it("converts formatted textContentHtml to markdown", () => {
    expect(noteByTitle(plan, "Rich").body).toBe(
      "# Rich\n\n## Sub\n\nBold **word**, italic *word*, [docs](https://example.com/page)\n",
    );
  });

  it("renders checkboxes, continuation lines and rich checklist items", () => {
    expect(noteByTitle(plan, "Checklist").body).toBe(
      "# Checklist\n\nIntro\n\n- [x] buy milk\n- [ ] call\n  back\n- [ ] **urgent**\n",
    );
  });

  it("derives untitled text titles without repeating the first line", () => {
    expect(noteByTitle(plan, "Café plan").body).toBe("# Café plan\n\nDetails\n");
    expect(noteByTitle(plan, "Café plan").id).toBe(stableUuid("keep", "Takeout/Keep/Café.json\0"));
  });

  it("truncates a long untitled first line to 80 characters", () => {
    const long = `${"x".repeat(100)}\nrest`;
    const result = planKeepImport(new Map([["Long.json", jsonNote({ textContent: long })]]));
    const note = result.notes[0];
    expect(note?.body).toBe(`# ${"x".repeat(80)}\n\n${long}\n`);
  });

  it("uses Untitled for timestamp-named checklists and attachment notes", () => {
    const checklist = plan.notes.find((note) => note.body.startsWith("# Untitled\n\n- [ ] one"));
    expect(checklist?.body).toBe("# Untitled\n\n- [ ] one\n- [x] two\n");
    const attachmentOnly = plan.notes.find((note) =>
      note.body.startsWith("# Untitled\n\n[note.m4a]"),
    );
    expect(attachmentOnly).toBeDefined();
  });

  it("uses a readable filename stem for an attachment-only note", () => {
    expect(noteByTitle(plan, "My Note").body).toContain(`![photo.jpg](/files/`);
  });

  it("strips a heading duplicated from the note body", () => {
    const result = planKeepImport(
      new Map([["Heading.json", jsonNote({ title: "Heading", textContent: "# Heading\n\nbody" })]]),
    );
    expect(result.notes[0]?.body).toBe("# Heading\n\nbody\n");
  });

  it("puts the first label in the path and all labels in the footer", () => {
    expect(noteByTitle(plan, "Tagged").path).toBe("Work");
    expect(noteByTitle(plan, "Tagged").body).toBe("# Tagged\n\nbody\n\nLabels: Work, Urgent\n");
  });

  it("archives notes with and without a label", () => {
    expect(noteByTitle(plan, "Archived").path).toBe("Archive/Work");
    const bare = planKeepImport(
      new Map([["A.json", jsonNote({ title: "A", textContent: "a", isArchived: true })]]),
    );
    expect(bare.notes[0]?.path).toBe("Archive");
  });

  it("skips trashed notes by default and imports them with Trash paths", () => {
    expect(skipped(plan, "Takeout/Keep/Trashed.json")).toBe("trashed note");
    expect(noteByTitle(trashedPlan, "Deleted").path).toBe("Trash/Work");
    expect(noteByTitle(trashedPlan, "Deleted").body).toBe("# Deleted\n\ngone\n\nLabels: Work\n");
    const bare = planKeepImport(
      new Map([["T.json", jsonNote({ title: "T", textContent: "t", isTrashed: true })]]),
      { includeTrashed: true },
    );
    expect(bare.notes[0]?.path).toBe("Trash");
  });

  it("resolves the Takeout jpeg/jpg quirk and renders image and audio attachments", () => {
    const body = noteByTitle(plan, "Attachments").body;
    const photo = plan.files.find((file) => file.key.endsWith("/photo.jpg"));
    const voice = plan.files.find((file) => file.key.endsWith("/voice.3gp"));
    const memo = plan.files.find((file) => file.key.endsWith("/memo.m4a"));
    expect(body).toContain(`![photo.jpg](/files/${photo?.key})`);
    expect(body).toContain(`[voice.3gp](/files/${voice?.key})`);
    expect(body).toContain(`[memo.m4a](/files/${memo?.key})`);
    expect(body).toContain("[Missing attachment: missing.png]");
    expect(photo?.contentType).toBe("image/jpeg");
    expect(voice?.contentType).toBe("audio/3gpp");
    expect(memo?.contentType).toBe("audio/mp4");
    for (const file of plan.files) {
      expect(isValidFileKey(file.key)).toBe(true);
      expect(new TextDecoder().decode(file.data).length).toBeGreaterThan(0);
    }
  });

  it("matches URI-encoded, NFC and case-insensitive attachment names", () => {
    const result = planKeepImport(
      new Map<string, Uint8Array>([
        [
          "Keep/Encoded.json",
          jsonNote({ title: "Encoded", attachments: [{ filePath: "CAF%C3%A9.PNG" }] }),
        ],
        ["Keep/Café.png".normalize("NFD"), strToU8("cafe")],
      ]),
    );
    expect(noteByTitle(result, "Encoded").body).toContain("![Café.png](/files/");
    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.contentType).toBe("image/png");
  });

  it("matches a lone attachment stem when the extension differs", () => {
    const result = planKeepImport(
      new Map<string, Uint8Array>([
        ["Keep/Stem.json", jsonNote({ title: "Stem", attachments: [{ filePath: "scan.jpeg" }] })],
        ["Keep/scan.png", strToU8("scan")],
        ["Keep/Stem.html", strToU8("<p>twin</p>")],
      ]),
    );
    expect(noteByTitle(result, "Stem").body).toContain("![scan.png](/files/");
    expect(skipped(result, "Keep/Stem.html")).toBe("HTML twin of JSON note");
  });

  it("uploads identical attachment bytes only once across notes", () => {
    const result = planKeepImport(
      new Map<string, Uint8Array>([
        ["Keep/A.json", jsonNote({ title: "A", attachments: [{ filePath: "shared.jpg" }] })],
        ["Keep/B.json", jsonNote({ title: "B", attachments: [{ filePath: "SHARED.JPG" }] })],
        ["Keep/shared.jpg", SHARED],
      ]),
    );
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toEqual({
      key: fileKey("keep", "shared.jpg", SHARED),
      data: SHARED,
      contentType: "image/jpeg",
    });
    const key = result.files[0]?.key;
    expect(noteByTitle(result, "A").body).toBe(`# A\n\n![shared.jpg](/files/${key})\n`);
    expect(noteByTitle(result, "B").body).toBe(`# B\n\n![shared.jpg](/files/${key})\n`);
  });

  it("appends annotations that are not already in the body", () => {
    const body = noteByTitle(plan, "Links").body;
    expect(body).toBe(
      [
        "# Links",
        "",
        "See https://example.com/existing",
        "",
        "- [New](https://example.com/new) — more",
        "",
      ].join("\n"),
    );
  });

  it("uses createdAt or updatedAt as a fallback for the other timestamp", () => {
    const result = planKeepImport(
      new Map<string, Uint8Array>([
        ["U.json", jsonNote({ title: "U", textContent: "u", userEditedTimestampUsec: 2_000_000 })],
        ["C.json", jsonNote({ title: "C", textContent: "c", createdTimestampUsec: 1_000_000 })],
        ["N.json", jsonNote({ title: "N", textContent: "n" })],
      ]),
    );
    expect(noteByTitle(result, "U")).toMatchObject({ createdAt: 2000, updatedAt: 2000 });
    expect(noteByTitle(result, "C")).toMatchObject({ createdAt: 1000, updatedAt: 1000 });
    expect("createdAt" in noteByTitle(result, "N")).toBe(false);
    expect("updatedAt" in noteByTitle(result, "N")).toBe(false);
  });

  it("skips twins, archive indexes, invalid JSON and unreferenced files", () => {
    expect(skipped(plan, "Takeout/Keep/Plain.html")).toBe("HTML twin of JSON note");
    expect(skipped(plan, "Takeout/Keep/Plain.htm")).toBe("HTML twin of JSON note");
    expect(skipped(plan, "Takeout/archive_browser.html")).toBe("Takeout archive index");
    expect(skipped(plan, "Takeout/Keep/Broken.json")).toBe("not a Keep note JSON");
    expect(skipped(plan, "Takeout/Keep/Random.json")).toBe("not a Keep note JSON");
    expect(skipped(plan, "Takeout/Keep/Empty.json")).toBe("empty note");
    expect(skipped(plan, "Takeout/orphan.txt")).toBe("not referenced by any note");
  });
});

interface FakeApi {
  notes: Map<string, PutNoteInput & { version: number }>;
  files: Map<string, { data: Uint8Array; contentType: string }>;
  calls: string[];
  fetchImpl: typeof fetch;
}

function fakeApi(token: string, failNote?: string): FakeApi {
  const notes = new Map<string, PutNoteInput & { version: number }>();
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
    if (req.headers.get("Authorization") !== `Bearer ${token}`) return json({ error: "no" }, 401);

    const noteId = /^\/api\/notes\/([^/]+)$/.exec(url.pathname)?.[1];
    if (noteId && req.method === "PUT") {
      if (noteId === failNote) return json({ error: "boom" }, 500);
      const input = (await req.json()) as PutNoteInput;
      const force = url.searchParams.get("force") === "1";
      if (!force && notes.has(noteId)) return json({ error: "conflict" }, 409);
      const saved = { ...input, version: (notes.get(noteId)?.version ?? 0) + 1 };
      notes.set(noteId, saved);
      return json(saved, 201);
    }

    const fileKeyFromUrl = /^\/api\/files\/(.+)$/.exec(url.pathname)?.[1];
    if (fileKeyFromUrl && req.method === "PUT") {
      files.set(fileKeyFromUrl, {
        data: new Uint8Array(await req.arrayBuffer()),
        contentType: req.headers.get("Content-Type") ?? "",
      });
      return new Response(null, { status: 204 });
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;

  return { notes, files, calls, fetchImpl };
}

describe("runKeepImport", () => {
  const clientFor = (api: FakeApi) => new ApiClient("https://apunte.test", "secret", api.fetchImpl);
  const one = () => noteByTitle(e2ePlan, "One");
  const trashed = () => noteByTitle(planKeepImport(e2eFiles, { includeTrashed: true }), "Trash");

  it("uploads files before notes, with source and timestamps", async () => {
    const api = fakeApi("secret");
    const result = await runKeepImport({ source: e2eDir, client: clientFor(api), log: () => {} });
    expect(result).toEqual({
      importedNotes: 1,
      importedFiles: 1,
      skipped: 0,
      skippedLocked: 0,
      failed: [],
    });
    expect(api.notes.get(one().id)).toMatchObject({
      body: one().body,
      version: 1,
      path: null,
      source: "keep",
      sourceRef: one().id,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
    });
    expect(api.files.size).toBe(1);
    const firstNote = api.calls.findIndex((call) => call.startsWith("PUT /api/notes/"));
    expect(firstNote).toBeGreaterThan(0);
    expect(api.calls.slice(0, firstNote).every((call) => call.startsWith("PUT /api/files/"))).toBe(
      true,
    );
  });

  it("skips notes that are already present on a second run", async () => {
    const api = fakeApi("secret");
    const client = clientFor(api);
    await runKeepImport({ source: e2eDir, client, log: () => {} });
    const second = await runKeepImport({ source: e2eDir, client, log: () => {} });
    expect(second).toEqual({
      importedNotes: 0,
      importedFiles: 1,
      skipped: 1,
      skippedLocked: 0,
      failed: [],
    });
    expect(api.notes.size).toBe(1);
  });

  it("overwrites with force", async () => {
    const api = fakeApi("secret");
    const client = clientFor(api);
    await runKeepImport({ source: e2eDir, client, log: () => {} });
    const again = await runKeepImport({ source: e2eDir, client, force: true, log: () => {} });
    expect(again.importedNotes).toBe(1);
    expect(api.notes.get(one().id)?.version).toBe(2);
    expect(api.calls).toContain(`PUT /api/notes/${one().id}?force=1`);
  });

  it("sends nothing on a dry run", async () => {
    const api = fakeApi("secret");
    const lines: string[] = [];
    const result = await runKeepImport({
      source: e2eDir,
      client: clientFor(api),
      dryRun: true,
      log: (message) => lines.push(message),
    });
    expect(api.calls).toEqual([]);
    expect(result).toEqual({
      importedNotes: 0,
      importedFiles: 0,
      skipped: 0,
      skippedLocked: 0,
      failed: [],
    });
    expect(lines.at(-1)).toBe("Dry run: would import 1 notes, 1 files.");
  });

  it("imports trashed notes with --include-trashed", async () => {
    const api = fakeApi("secret");
    const result = await runKeepImport({
      source: e2eDir,
      client: clientFor(api),
      includeTrashed: true,
      log: () => {},
    });
    expect(result.importedNotes).toBe(2);
    expect(api.notes.get(trashed().id)).toMatchObject({ path: "Trash", source: "keep" });
  });

  it("collects failures instead of stopping", async () => {
    const api = fakeApi("secret", one().id);
    const lines: string[] = [];
    const result = await runKeepImport({
      source: e2eDir,
      client: clientFor(api),
      log: (message) => lines.push(message),
    });
    expect(result).toEqual({
      importedNotes: 0,
      importedFiles: 1,
      skipped: 0,
      skippedLocked: 0,
      failed: [`One (${one().id}): PUT note ${one().id} failed: 500 {"error":"boom"}`],
    });
    expect(lines.at(-1)).toBe(result.failed[0]);
  });
});

describe("planKeepImport hardening", () => {
  it("does not resolve an attachment path that climbs out of the note folder", () => {
    const hardened = planKeepImport(
      new Map([
        [
          "Takeout/Keep/Escape.json",
          jsonNote({
            title: "Escape",
            attachments: [{ filePath: "../secret.png", mimetype: "image/png" }],
          }),
        ],
        ["Takeout/secret.png", IMAGE],
      ]),
    );
    const note = noteByTitle(hardened, "Escape");
    expect(note.body).toContain("[Missing attachment: ../secret.png]");
    expect(note.body).not.toContain("/files/");
    expect(hardened.files).toEqual([]);
    expect(skipped(hardened, "Takeout/secret.png")).toBe("not referenced by any note");
  });

  it("escapes brackets and collapses whitespace in attachment and link labels", () => {
    const hardened = planKeepImport(
      new Map([
        [
          "Takeout/Keep/Brackets.json",
          jsonNote({
            title: "Brackets",
            textContent: "see links",
            attachments: [{ filePath: "shot [1].png", mimetype: "image/png" }],
            annotations: [{ url: "https://example.com/a", title: "Docs [beta]\n  page" }],
          }),
        ],
        ["Takeout/Keep/shot [1].png", IMAGE],
      ]),
    );
    const body = noteByTitle(hardened, "Brackets").body;
    const key = fileKey("keep", "shot [1].png", IMAGE);
    expect(body).toContain(`![shot \\[1\\].png](/files/${key})`);
    expect(body).toContain("- [Docs \\[beta\\] page](https://example.com/a)");
  });

  it("keeps a title with embedded line breaks on one heading line", () => {
    const hardened = planKeepImport(
      new Map([
        [
          "Takeout/Keep/Multi.json",
          jsonNote({ title: "Shopping\nlist  for\r\nweekend", textContent: "milk" }),
        ],
      ]),
    );
    expect(hardened.notes[0]?.body).toBe("# Shopping list for weekend\n\nmilk\n");
  });

  it("ignores non-Keep Takeout JSON files that only happen to have a title field", () => {
    const hardened = planKeepImport(
      new Map([
        [
          "Takeout/Google Photos/IMG_001.jpg.json",
          jsonNote({ title: "IMG_001.jpg", photoTakenTime: { timestamp: "1700000000" } }),
        ],
        ["Takeout/Keep/Real.json", jsonNote({ title: "Real", textContent: "hello" })],
      ]),
    );
    expect(hardened.notes).toHaveLength(1);
    expect(hardened.notes[0]?.body).toBe("# Real\n\nhello\n");
    expect(skipped(hardened, "Takeout/Google Photos/IMG_001.jpg.json")).toBe(
      "not a Keep note JSON",
    );
  });

  it("encodes parentheses in annotation URLs so markdown links stay valid", () => {
    const hardened = planKeepImport(
      new Map([
        [
          "Takeout/Keep/Wiki.json",
          jsonNote({
            title: "Wiki",
            textContent: "ref",
            annotations: [
              { title: "Markdown", url: "https://en.wikipedia.org/wiki/Markdown_(markup)" },
            ],
          }),
        ],
      ]),
    );
    expect(hardened.notes[0]?.body).toContain(
      "- [Markdown](https://en.wikipedia.org/wiki/Markdown_%28markup%29)",
    );
  });
});
