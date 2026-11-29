import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { strToU8, Zip, ZipDeflate, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { readEvernoteExport } from "../../scripts/lib/evernote";
import { planImport, readExport } from "../../scripts/lib/notion";
import { detectSource } from "../../src/shared/import/detect";
import { planEvernoteImport } from "../../src/shared/import/evernote";
import { ApiError } from "../../src/web/api";
import { readExportFile } from "../../src/web/import/read";
import { type ImportTarget, planChosen, runImport } from "../../src/web/import/run";

const FIXTURE = join(process.cwd(), "test/fixtures/notion-export");

async function folderToZip(dir: string): Promise<Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  const walk = async (d: string) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files[relative(dir, full)] = new Uint8Array(await readFile(full));
    }
  };
  await walk(dir);
  return zipSync(files);
}

/** A zip written by fflate's streaming Zip, which uses data descriptors like many real tools. */
function streamedZip(files: Record<string, Uint8Array>): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const parts: Uint8Array[] = [];
    const zip = new Zip((err, chunk, final) => {
      if (err) return reject(err);
      parts.push(chunk);
      if (final) resolve(new Uint8Array(Buffer.concat(parts)));
    });
    for (const [name, data] of Object.entries(files)) {
      const entry = new ZipDeflate(name, { level: 6 });
      zip.add(entry);
      entry.push(data, true);
    }
    zip.end();
  });
}

const blob = (data: Uint8Array) => new Blob([data as Uint8Array<ArrayBuffer>]);

const keepNote = (fields: Record<string, unknown>) => strToU8(JSON.stringify(fields));
const ENEX = `<?xml version="1.0" encoding="UTF-8"?>
<en-export><note><title>Soup</title><content><![CDATA[<en-note><div>Hot soup</div></en-note>]]></content><created>20230510T142311Z</created></note></en-export>`;

describe("reading an export in the browser", () => {
  it("gives the Notion fixture the same ids and file keys as the command-line importer", async () => {
    const cli = planImport(await readExport(FIXTURE));
    const entries = await readExportFile(blob(await folderToZip(FIXTURE)), "Export.zip");
    const web = planImport(entries);
    expect(web.notes.map((n) => [n.id, n.path, n.body])).toEqual(
      cli.notes.map((n) => [n.id, n.path, n.body]),
    );
    expect(web.files.map((f) => f.key)).toEqual(cli.files.map((f) => f.key));
    // Pinned: ids from before the importers moved into shared code.
    const ids = Object.fromEntries(web.notes.map((n) => [n.body.split("\n")[0], n.id]));
    expect(ids["# Plain Page"]).toBe("3432f507-d8ed-21d3-40e5-dfff68fc51b8");
    expect(ids["# Welcome"]).toBe("01234567-89ab-cdef-0123-456789abcd01");
    expect(ids["# Zipped Page"]).toBe("01234567-89ab-cdef-0123-456789abcd0e");
    expect(web.files.map((f) => f.key)).toEqual(["notion/bc09c2590d2502c8/pic.png"]);
  });

  it("reads zips with data descriptors, skips junk and keeps inner zips unpacked", async () => {
    const inner = zipSync({ "Inner.md": strToU8("# Inner") });
    const zip = await streamedZip({
      "A/Page.md": strToU8("# Page\n\nhello"),
      "A/big.bin": new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251),
      "__MACOSX/A/._Page.md": strToU8("junk"),
      "A/.DS_Store": strToU8("junk"),
      "Part-2.zip": inner,
    });
    const entries = await readExportFile(blob(zip), "export.ZIP");
    expect([...entries.keys()].sort()).toEqual(["A/Page.md", "A/big.bin", "Inner.md"]);
    expect(entries.get("A/big.bin")?.[260]).toBe(9);
  });

  it("reads a single .enex under its own name, like the command-line importer", async () => {
    const entries = await readExportFile(blob(strToU8(ENEX)), "Recipes.enex");
    expect([...entries.keys()]).toEqual(["Recipes.enex"]);
    expect(planEvernoteImport(entries).notes[0]?.id).toBeDefined();
  });

  it("rejects a file that is not a zip", async () => {
    await expect(readExportFile(blob(strToU8("not a zip at all")), "x.zip")).rejects.toThrow();
  });
});

describe("detecting the source", () => {
  it("knows Notion, Evernote and Keep, and nothing else", async () => {
    expect(detectSource(await readExport(FIXTURE))).toBe("notion");
    expect(detectSource(new Map([["Recipes.enex", strToU8(ENEX)]]))).toBe("evernote");
    expect(
      detectSource(
        new Map([
          ["Takeout/Keep/Groceries.json", keepNote({ title: "Milk", textContent: "2 litres" })],
          ["Takeout/Keep/Groceries.html", strToU8("<html></html>")],
          ["Takeout/archive_browser.html", strToU8("<html></html>")],
        ]),
      ),
    ).toBe("keep");
    // A Google Photos sidecar is JSON with a title, but not a Keep note.
    expect(detectSource(new Map([["Takeout/Photos/a.json", keepNote({ title: "x" })]]))).toBe(null);
    expect(detectSource(new Map([["photo.png", new Uint8Array([1])]]))).toBe(null);
  });

  it("plans Notion parts together and lists files it does not recognise", async () => {
    const all = await readExport(FIXTURE);
    const [first, second] = [new Map<string, Uint8Array>(), new Map<string, Uint8Array>()];
    let i = 0;
    for (const [p, d] of all) (i++ % 2 ? first : second).set(p, d);
    const { plans, unknown } = planChosen([
      { name: "Part-1.zip", entries: first },
      { name: "Part-2.zip", entries: second },
      { name: "photo.zip", entries: new Map([["a.png", new Uint8Array([1])]]) },
    ]);
    expect(unknown).toEqual(["photo.zip"]);
    expect(plans.map((p) => p.source)).toEqual(["notion"]);
    expect(plans[0]?.plan.notes.map((n) => n.id).sort()).toEqual(
      planImport(all)
        .notes.map((n) => n.id)
        .sort(),
    );
  });

  it("gives Evernote the same ids as the command-line importer", async () => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "apunte-enex-"));
    try {
      await writeFile(join(dir, "Recipes.enex"), ENEX);
      const cli = planEvernoteImport(await readEvernoteExport(join(dir, "Recipes.enex")));
      const web = planChosen([
        {
          name: "Recipes.enex",
          entries: await readExportFile(blob(strToU8(ENEX)), "Recipes.enex"),
        },
      ]);
      expect(web.plans[0]?.plan.notes.map((n) => n.id)).toEqual(cli.notes.map((n) => n.id));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function fakeTarget(opts: {
  existing?: Set<string>;
  failNote?: (id: string, n: number) => unknown;
  failFile?: (key: string) => unknown;
}) {
  const notes: string[] = [];
  const files: string[] = [];
  let calls = 0;
  const target: ImportTarget = {
    async putNote(id) {
      calls++;
      const err = opts.failNote?.(id, calls);
      if (err) throw err;
      if (opts.existing?.has(id)) return "exists";
      notes.push(id);
      opts.existing?.add(id);
      return "created";
    },
    async putFile(key) {
      const err = opts.failFile?.(key);
      if (err) throw err;
      files.push(key);
    },
  };
  return { target, notes, files };
}

describe("uploading a plan", () => {
  const plans = async () =>
    planChosen([{ name: "e.zip", entries: await readExport(FIXTURE) }]).plans;

  it("uploads files first, then notes, and skips notes already there on a second run", async () => {
    const existing = new Set<string>();
    const first = fakeTarget({ existing });
    const seen: number[] = [];
    const out = await runImport(await plans(), first.target, (p) => seen.push(p.notesDone));
    expect(out).toMatchObject({ stopped: null, imported: 11, existing: 0, notesTotal: 11 });
    expect(first.files).toEqual(["notion/bc09c2590d2502c8/pic.png"]);
    expect(seen.at(-1)).toBe(11);
    const second = await runImport(await plans(), fakeTarget({ existing }).target);
    expect(second).toMatchObject({ stopped: null, imported: 0, existing: 11 });
  });

  it("stops when the plan ended, a limit is hit, or the network fails", async () => {
    const cases: [unknown, string][] = [
      [new ApiError(402, { error: "plan_ended" }), "plan_ended"],
      [new ApiError(403, { error: "note_limit" }), "note_limit"],
      [new TypeError("Failed to fetch"), "network"],
      [new ApiError(503, null), "network"],
    ];
    for (const [error, reason] of cases) {
      const { target, notes } = fakeTarget({ failNote: (_, n) => (n >= 4 ? error : null) });
      const out = await runImport(await plans(), target, undefined, [0, 0]);
      expect(out.stopped).toBe(reason);
      expect(notes.length).toBeLessThan(11);
    }
    const full = fakeTarget({ failFile: () => new ApiError(413, { error: "storage_full" }) });
    expect((await runImport(await plans(), full.target)).stopped).toBe("storage_full");
    expect(full.notes).toEqual([]);
  });

  it("skips what the account already has without sending it", async () => {
    const first = fakeTarget({});
    await runImport(await plans(), first.target);
    const again = fakeTarget({});
    const out = await runImport(await plans(), {
      ...again.target,
      existing: async () => ({ notes: new Set(first.notes), files: new Set(first.files) }),
    });
    expect(out).toMatchObject({ stopped: null, imported: 0, existing: 11, notesDone: 11 });
    expect(out.filesDone).toBe(out.filesTotal);
    expect(again.notes).toEqual([]);
    expect(again.files).toEqual([]);
  });

  it("sends everything when the account's lists can't be read", async () => {
    const { target, notes } = fakeTarget({});
    const out = await runImport(await plans(), {
      ...target,
      existing: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(out).toMatchObject({ stopped: null, imported: 11 });
    expect(notes).toHaveLength(11);
  });

  it("retries a dropped connection before stopping", async () => {
    let tries = 0;
    const { target, notes } = fakeTarget({
      // The fourth and fifth calls drop; both are tried again and go through.
      failNote: (_, n) => {
        if (n !== 4 && n !== 5) return null;
        tries++;
        return new TypeError("Failed to fetch");
      },
    });
    const out = await runImport(await plans(), target, undefined, [0, 0, 0]);
    expect(out).toMatchObject({ stopped: null, imported: 11 });
    expect(notes).toHaveLength(11);
    expect(tries).toBe(2);
  });

  it("records a note or file that is too big and carries on", async () => {
    const { target, notes } = fakeTarget({
      failNote: (_, n) => (n === 2 ? new ApiError(413, { error: "too_large" }) : null),
      failFile: () => new ApiError(413, { error: "too_large" }),
    });
    const out = await runImport(await plans(), target);
    expect(out.stopped).toBeNull();
    expect(out.failed).toHaveLength(2);
    expect(out.failed.map((f) => f.reason).sort()).toEqual([
      "File is over 25 MB",
      "Note is over 2 MB",
    ]);
    expect(notes).toHaveLength(10);
  });
});
