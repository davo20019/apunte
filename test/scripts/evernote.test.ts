import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runEvernoteImport } from "../../scripts/import-evernote";
import { ApiClient } from "../../scripts/lib/client";
import {
  parseEnex,
  parseEnexTimestamp,
  planEvernoteImport,
  readEvernoteExport,
} from "../../scripts/lib/evernote";
import type { PlannedNote } from "../../scripts/lib/import-common";
import { isValidFileKey } from "../../src/shared/file-key";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const md5 = (data: Uint8Array) => createHash("md5").update(data).digest("hex");
const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64");

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6]);
const PDF = strToU8("%PDF-1.4 fake pdf body that is long enough to wrap in base64 lines");
const OTHER_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);

interface NoteSpec {
  title?: string;
  enml?: string;
  rawContent?: string;
  created?: string;
  updated?: string;
  tags?: string[];
  attrs?: string;
  resources?: string[];
}

function enml(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?><!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd"><en-note>${inner}</en-note>`;
}

function resource(data: Uint8Array, mime: string, fileName?: string): string {
  // Wrap base64 at 20 chars to exercise whitespace stripping.
  const wrapped = b64(data).replace(/(.{20})/g, "$1\n      ");
  const attrs = fileName
    ? `<resource-attributes><file-name>${fileName}</file-name></resource-attributes>`
    : "";
  return `<resource><data encoding="base64">\n      ${wrapped}\n    </data><mime>${mime}</mime>${attrs}</resource>`;
}

function note(spec: NoteSpec): string {
  const content = spec.rawContent ?? `<![CDATA[${enml(spec.enml ?? "")}]]>`;
  return [
    "<note>",
    spec.title !== undefined ? `<title>${spec.title}</title>` : "",
    `<content>${content}</content>`,
    spec.created ? `<created>${spec.created}</created>` : "",
    spec.updated ? `<updated>${spec.updated}</updated>` : "",
    ...(spec.tags ?? []).map((t) => `<tag>${t}</tag>`),
    spec.attrs ? `<note-attributes>${spec.attrs}</note-attributes>` : "",
    ...(spec.resources ?? []),
    "</note>",
  ].join("\n");
}

function enex(...notes: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">
<en-export export-date="20240101T000000Z" application="Evernote" version="10.0">
${notes.join("\n")}
</en-export>
`;
}

const single = (spec: NoteSpec, path = "Notebook.enex") =>
  planEvernoteImport(new Map([[path, strToU8(enex(note(spec)))]]));

const bodyOf = (spec: NoteSpec) => {
  const plan = single(spec);
  expect(plan.notes).toHaveLength(1);
  return (plan.notes[0] as PlannedNote).body;
};

describe("parseEnexTimestamp", () => {
  it("parses Evernote's basic UTC format with and without Z", () => {
    expect(parseEnexTimestamp("20230510T142311Z")).toBe(Date.UTC(2023, 4, 10, 14, 23, 11));
    expect(parseEnexTimestamp("20230510T142311")).toBe(Date.UTC(2023, 4, 10, 14, 23, 11));
    expect(parseEnexTimestamp("  20240229T000000Z\n")).toBe(Date.UTC(2024, 1, 29));
  });

  it("falls back to ISO-8601", () => {
    expect(parseEnexTimestamp("2023-05-10T14:23:11Z")).toBe(Date.UTC(2023, 4, 10, 14, 23, 11));
    expect(parseEnexTimestamp("2023-05-10T14:23:11.500+02:00")).toBe(
      Date.UTC(2023, 4, 10, 12, 23, 11, 500),
    );
  });

  it("rejects invalid dates", () => {
    for (const bad of [
      "",
      "garbage",
      "20231310T000000Z",
      "20230001T000000Z",
      "20230231T000000Z",
      "20230230T000000Z",
      "20230510T250000Z",
      "20230510T126000Z",
      "20230510T120060Z",
      "2023051T142311Z",
      "2023-13-45T00:00:00Z",
      "May 10, 2023",
    ]) {
      expect(parseEnexTimestamp(bad), bad).toBeUndefined();
    }
  });
});

describe("parseEnex", () => {
  it("reads CDATA content, dates, tags, attributes and resources", () => {
    const notes = parseEnex(
      enex(
        note({
          title: "  Fish &amp; Chips  ",
          enml: "<div>Hello</div>",
          created: "20230510T142311Z",
          updated: "20230511T080000Z",
          tags: ["food", " travel &lt;3 ", "  "],
          attrs: "<author>Ana</author><source-url>https://example.com/a?b=1&amp;c=2</source-url>",
          resources: [
            resource(PNG, " Image/PNG ", "pic &amp; co.png"),
            resource(PDF, "application/pdf"),
          ],
        }),
      ),
    );
    expect(notes).toHaveLength(1);
    const n = notes[0];
    expect(n?.title).toBe("Fish & Chips");
    expect(n?.content).toBe(enml("<div>Hello</div>"));
    expect(n?.createdAt).toBe(Date.UTC(2023, 4, 10, 14, 23, 11));
    expect(n?.updatedAt).toBe(Date.UTC(2023, 4, 11, 8));
    expect(n?.tags).toEqual(["food", "travel <3"]);
    expect(n?.author).toBe("Ana");
    expect(n?.sourceUrl).toBe("https://example.com/a?b=1&c=2");
    expect(n?.resources).toHaveLength(2);
    expect(n?.resources[0]).toEqual({
      data: PNG,
      md5: md5(PNG),
      mime: "image/png",
      fileName: "pic & co.png",
    });
    expect(n?.resources[1]?.data).toEqual(PDF);
    expect(n?.resources[1]?.fileName).toBeNull();
    expect(n?.resources[1]?.mime).toBe("application/pdf");
  });

  it("joins split CDATA sections", () => {
    const notes = parseEnex(
      enex(note({ title: "S", rawContent: "<![CDATA[<en-note>a]]]]><![CDATA[>b</en-note>]]>" })),
    );
    expect(notes[0]?.content).toBe("<en-note>a]]>b</en-note>");
  });

  it("decodes entity-escaped content without CDATA", () => {
    const notes = parseEnex(
      enex(
        note({
          title: "E",
          rawContent: "&lt;en-note&gt;&lt;div&gt;Tom &amp;amp; Jerry&lt;/div&gt;&lt;/en-note&gt;",
        }),
      ),
    );
    expect(notes[0]?.content).toBe("<en-note><div>Tom &amp; Jerry</div></en-note>");
    const plan = planEvernoteImport(
      new Map([
        [
          "E.enex",
          strToU8(
            enex(
              note({
                title: "E",
                rawContent:
                  "&lt;en-note&gt;&lt;div&gt;Tom &amp;amp; Jerry&lt;/div&gt;&lt;/en-note&gt;",
              }),
            ),
          ),
        ],
      ]),
    );
    expect(plan.notes[0]?.body).toBe("# E\n\nTom & Jerry\n");
  });

  it("reads several notes, skips empty resources, and leaves out missing fields", () => {
    const notes = parseEnex(
      enex(
        note({ title: "One", enml: "1" }),
        note({
          enml: "2",
          resources: ["<resource><data></data><mime>image/png</mime></resource>"],
        }),
        note({ title: "Three", enml: "3", created: "not a date" }),
      ),
    );
    expect(notes.map((n) => n.title)).toEqual(["One", "", "Three"]);
    expect(notes[1]?.resources).toEqual([]);
    expect(notes[2]?.createdAt).toBeUndefined();
    expect(notes[0]?.tags).toEqual([]);
    expect(notes[0]?.author).toBeUndefined();
  });

  it("returns nothing for XML that is not an export", () => {
    expect(parseEnex("<html><note><title>x</title></note></html>")).toEqual([]);
    expect(parseEnex("just text")).toEqual([]);
    expect(parseEnex("")).toEqual([]);
  });

  it("scans a large note quickly", () => {
    const big = new Uint8Array(3_000_000).fill(7);
    const xml = enex(
      note({
        title: "Big",
        enml: "<div>x</div>".repeat(50_000),
        resources: [resource(big, "image/png")],
      }),
    );
    const start = performance.now();
    const notes = parseEnex(xml);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(notes[0]?.resources[0]?.data.length).toBe(big.length);
  });
});

describe("planEvernoteImport", () => {
  it("plans a single .enex file as a notebook", () => {
    const plan = single(
      {
        title: "Hello",
        enml: "<div>World</div>",
        created: "20230510T142311Z",
        updated: "20230511T080000Z",
      },
      "Work.enex",
    );
    expect(plan.skipped).toEqual([]);
    expect(plan.files).toEqual([]);
    expect(plan.notes).toHaveLength(1);
    const n = plan.notes[0] as PlannedNote;
    expect(n.id).toMatch(UUID);
    expect(n.sourceRef).toBe(n.id);
    expect(n.path).toBe("Work");
    expect(n.body).toBe("# Hello\n\nWorld\n");
    expect(n.createdAt).toBe(Date.UTC(2023, 4, 10, 14, 23, 11));
    expect(n.updatedAt).toBe(Date.UTC(2023, 4, 11, 8));
  });

  it("leaves out dates that are missing", () => {
    const n = single({ title: "No dates", enml: "x" }).notes[0] as PlannedNote;
    expect("createdAt" in n).toBe(false);
    expect("updatedAt" in n).toBe(false);
  });

  it("gives the same ids on every run", () => {
    const spec = { title: "Same", enml: "<div>x</div>", created: "20230510T142311Z" };
    expect(single(spec)).toEqual(single(spec));
    expect(single(spec).notes[0]?.id).not.toBe(single(spec, "Other.enex").notes[0]?.id);
  });

  it("uses nested folders as the notebook path and skips other files", () => {
    const plan = planEvernoteImport(
      new Map([
        ["Stacks/Work/Projects.enex", strToU8(enex(note({ title: "P", enml: "p" })))],
        ["Personal.ENEX", strToU8(enex(note({ title: "Q", enml: "q" })))],
        ["readme.txt", strToU8("hi")],
        ["Empty.enex", strToU8(enex())],
        ["Broken.enex", strToU8("not xml at all")],
      ]),
    );
    expect(plan.notes.map((n) => [n.path, n.body])).toEqual([
      ["Personal", "# Q\n\nq\n"],
      ["Stacks/Work/Projects", "# P\n\np\n"],
    ]);
    expect(plan.skipped).toEqual([
      { path: "Broken.enex", reason: "no notes found in export" },
      { path: "Empty.enex", reason: "no notes found in export" },
      { path: "readme.txt", reason: "not an Evernote export (.enex)" },
    ]);
  });

  it("uses Untitled for a note without a title", () => {
    expect(bodyOf({ enml: "body" })).toBe("# Untitled\n\nbody\n");
    expect(bodyOf({ title: "Empty" })).toBe("# Empty\n");
  });

  it("does not repeat a leading <h1> that matches the title", () => {
    expect(bodyOf({ title: "Trip", enml: "<h1>Trip</h1><div>Day one</div>" })).toBe(
      "# Trip\n\nDay one\n",
    );
    expect(bodyOf({ title: "Trip", enml: "<h1>Other</h1><div>Day one</div>" })).toBe(
      "# Trip\n\n# Other\n\nDay one\n",
    );
  });

  it("turns <en-todo> into task items without doubling the bullet", () => {
    expect(
      bodyOf({
        title: "T",
        enml: '<div><en-todo checked="true"/>Milk</div><div><en-todo checked="false"/>Eggs</div><div><en-todo/>Bread</div>',
      }),
    ).toBe("# T\n\n- [x] Milk\n\n- [ ] Eggs\n\n- [ ] Bread\n");
    expect(
      bodyOf({
        title: "T",
        enml: '<ul><li><en-todo checked="true"/>Milk</li><li><en-todo/>Eggs</li></ul>',
      }),
    ).toBe("# T\n\n- [x] Milk\n- [ ] Eggs\n");
  });

  it("converts Evernote 10 checklists and code blocks", () => {
    expect(
      bodyOf({
        title: "T",
        enml:
          '<ul style="--en-checklist:true;"><li style="--en-checked:true;"><div>Done</div></li><li style="--en-checked:false;"><div>Open</div></li></ul>' +
          '<div style="--en-codeblock:true;"><div>let a = 1;</div><div>if (a &lt; 2) a++;</div></div>',
      }),
    ).toBe("# T\n\n- [x] Done\n- [ ] Open\n\n```\nlet a = 1;\nif (a < 2) a++;\n```\n");
  });

  it("converts tables, blockquotes, nested lists and links", () => {
    expect(
      bodyOf({
        title: "Mix",
        enml:
          "<table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>" +
          "<blockquote><div>Quoted</div></blockquote>" +
          "<ul><li>Top<ul><li>Child</li></ul></li></ul>" +
          '<div><a href="https://example.com/x">site</a> and <a href="javascript:alert(1)">bad</a></div>',
      }),
    ).toBe(
      "# Mix\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n> Quoted\n\n- Top\n  - Child\n\n[site](https://example.com/x) and bad\n",
    );
  });

  it("links <en-media> images and attachments by hash and uploads shared files once", () => {
    const first = note({
      title: "A",
      enml: `<div>See <en-media hash="${md5(PNG).toUpperCase()}" type="image/png"/></div><en-media hash="${md5(PDF)}" type="application/pdf"/>`,
      resources: [
        resource(PNG, "image/png", "photo one.png"),
        resource(PDF, "application/pdf", "report.pdf"),
      ],
    });
    const second = note({
      title: "B",
      enml: `<en-media hash="${md5(PNG)}" type="image/png" alt="Same [photo]"/>`,
      resources: [resource(PNG, "image/png", "photo one.png")],
    });
    const plan = planEvernoteImport(new Map([["N.enex", strToU8(enex(first, second))]]));

    expect(plan.files).toHaveLength(2);
    for (const f of plan.files) {
      expect(isValidFileKey(f.key)).toBe(true);
      expect(f.key.startsWith("evernote/")).toBe(true);
    }
    const png = plan.files.find((f) => f.contentType === "image/png");
    const pdf = plan.files.find((f) => f.contentType === "application/pdf");
    expect(png?.data).toEqual(PNG);
    expect(png?.key).toMatch(/^evernote\/[0-9a-f]{16}\/photo-one\.png$/);
    expect(pdf?.data).toEqual(PDF);
    expect(pdf?.key).toMatch(/\/report\.pdf$/);
    expect(plan.notes[0]?.body).toBe(
      `# A\n\nSee ![photo one.png](/files/${png?.key})\n\n[report.pdf](/files/${pdf?.key})\n`,
    );
    expect(plan.notes[1]?.body).toBe(`# B\n\n![Same \\[photo\\]](/files/${png?.key})\n`);
  });

  it("names an attachment without a file name from its MIME type", () => {
    const plan = single({
      title: "A",
      enml: `<en-media hash="${md5(PNG)}" type="image/png"/>`,
      resources: [resource(PNG, "image/png")],
    });
    expect(plan.files[0]?.key).toMatch(/^evernote\/[0-9a-f]{16}\/attachment\.png$/);
    expect(plan.notes[0]?.body).toBe(`# A\n\n![attachment.png](/files/${plan.files[0]?.key})\n`);
  });

  it("marks <en-media> whose resource is missing", () => {
    expect(
      bodyOf({
        title: "M",
        enml: '<div>Before <en-media hash="deadbeef" type="application/pdf"/> after</div><en-media hash="00" alt="Scan"/><en-media/>',
      }),
    ).toBe(
      "# M\n\nBefore [Missing attachment: application/pdf] after\n\n[Missing attachment: Scan][Missing attachment: file]\n",
    );
  });

  it("lists resources that the content never references", () => {
    const plan = single({
      title: "U",
      enml: `<div>Body</div><en-media hash="${md5(PNG)}"/>`,
      tags: ["x"],
      resources: [
        resource(PNG, "image/png", "used.png"),
        resource(PDF, "application/pdf", "extra.pdf"),
        resource(OTHER_PNG, "image/png", "loose.png"),
      ],
    });
    const key = (name: string) => plan.files.find((f) => f.key.endsWith(name))?.key;
    expect(plan.files).toHaveLength(3);
    expect(plan.notes[0]?.body).toBe(
      `# U\n\nBody\n\n![used.png](/files/${key("used.png")})\n\n## Attachments\n\n` +
        `- [extra.pdf](/files/${key("extra.pdf")})\n\n![loose.png](/files/${key("loose.png")})\n\nTags: x\n`,
    );
  });

  it("uploads inline data: images", () => {
    const plan = single({
      title: "I",
      enml: `<div><img src="data:image/png;base64,${b64(PNG)}" alt="dot"/><img src="data:image/gif;base64,${b64(OTHER_PNG)}"/><img src="https://example.com/a.png" alt="web"/><img src="data:text/html,hi"/></div>`,
    });
    expect(plan.files).toHaveLength(2);
    const [a, b] = plan.files;
    expect(a?.data).toEqual(PNG);
    expect(a?.contentType).toBe("image/png");
    expect(a?.key).toMatch(/^evernote\/[0-9a-f]{16}\/attachment\.png$/);
    expect(b?.key).toMatch(/\/attachment\.gif$/);
    expect(plan.notes[0]?.body).toBe(
      `# I\n\n![dot](/files/${a?.key})![attachment.gif](/files/${b?.key})![web](https://example.com/a.png)\n`,
    );
  });

  it("replaces <en-crypt> without leaking the ciphertext", () => {
    const body = bodyOf({
      title: "C",
      enml: '<div>Open</div><en-crypt cipher="AES" length="128" hint="pet">SECRETCIPHERTEXT==</en-crypt>',
    });
    expect(body).toBe("# C\n\nOpen\n\n[Encrypted Evernote content]\n");
    expect(body).not.toContain("SECRET");
  });

  it("puts tags and the source URL at the bottom", () => {
    expect(
      bodyOf({
        title: "Clip",
        enml: "<div>Clipped text</div>",
        tags: ["web", "read later"],
        attrs: "<source-url>https://example.com/post</source-url>",
      }),
    ).toBe("# Clip\n\nClipped text\n\nTags: web, read later\nSource: https://example.com/post\n");
    expect(bodyOf({ title: "Only tags", tags: ["a"] })).toBe("# Only tags\n\nTags: a\n");
  });

  it("gives exact duplicate notes distinct, stable ids", () => {
    const dup = note({ title: "Dup", enml: "same", created: "20230510T142311Z" });
    const input = () => new Map([["D.enex", strToU8(enex(dup, dup, dup))]]);
    const plan = planEvernoteImport(input());
    const ids = plan.notes.map((n) => n.id);
    expect(new Set(ids).size).toBe(3);
    expect(planEvernoteImport(input()).notes.map((n) => n.id)).toEqual(ids);
  });

  it("normalizes paths to NFC", () => {
    const decomposed = "Café.enex";
    const plan = planEvernoteImport(new Map([[decomposed, strToU8(enex(note({ title: "x" })))]]));
    expect(plan.notes[0]?.path).toBe("Café");
  });
});

describe("readEvernoteExport", () => {
  let tmp: string;
  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "apunte-evernote-"));
  });
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("reads a single .enex file", async () => {
    const path = join(tmp, "Solo.enex");
    await writeFile(path, enex(note({ title: "S", enml: "s" })));
    const plan = planEvernoteImport(await readEvernoteExport(path));
    expect(plan.notes.map((n) => [n.path, n.body])).toEqual([["Solo", "# S\n\ns\n"]]);
  });

  it("reads a folder of .enex files", async () => {
    const dir = join(tmp, "folder");
    await mkdir(join(dir, "Stacks", "Work"), { recursive: true });
    await writeFile(join(dir, "Stacks", "Work", "Projects.enex"), enex(note({ title: "P" })));
    await writeFile(join(dir, "Inbox.enex"), enex(note({ title: "I" })));
    const plan = planEvernoteImport(await readEvernoteExport(dir));
    expect(plan.notes.map((n) => n.path)).toEqual(["Inbox", "Stacks/Work/Projects"]);
  });

  it("reads a zip with .enex files and inner zips", async () => {
    const path = join(tmp, "export.zip");
    const inner = zipSync({ "Deep.enex": strToU8(enex(note({ title: "D" }))) });
    await writeFile(
      path,
      zipSync({
        "Work.enex": strToU8(enex(note({ title: "W" }))),
        "Stacks/Home.enex": strToU8(enex(note({ title: "H" }))),
        "Stacks/more.zip": inner,
        "__MACOSX/._Work.enex": strToU8("junk"),
      }),
    );
    const plan = planEvernoteImport(await readEvernoteExport(path));
    expect(plan.notes.map((n) => n.path)).toEqual(["Stacks/Deep", "Stacks/Home", "Work"]);
    expect(plan.skipped).toEqual([]);
  });
});

// --- End to end ---------------------------------------------------------------------------------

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
      const body = (await req.json()) as Record<string, unknown> & { version: number };
      const current = notes.get(noteId);
      const force = url.searchParams.get("force") === "1";
      if (!force && (current?.version ?? 0) !== body.version) {
        return json({ error: "conflict", note: current }, 409);
      }
      const saved = { ...body, id: noteId, version: (current?.version ?? 0) + 1 };
      notes.set(noteId, saved);
      return json(saved, current ? 200 : 201);
    }
    const key = /^\/api\/files\/(.+)$/.exec(url.pathname)?.[1];
    if (key && req.method === "PUT") {
      files.set(key, {
        data: new Uint8Array(await req.arrayBuffer()),
        contentType: req.headers.get("Content-Type") ?? "",
      });
      return json({ key }, 201);
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;
  return { notes, files, calls, fetchImpl };
}

describe("runEvernoteImport", () => {
  let tmp: string;
  let source: string;
  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "apunte-evernote-run-"));
    source = join(tmp, "Work.enex");
    await writeFile(
      source,
      enex(
        note({
          title: "Photo",
          enml: `<en-media hash="${md5(PNG)}" type="image/png"/>`,
          created: "20230510T142311Z",
          updated: "20230511T080000Z",
          resources: [resource(PNG, "image/png", "pic.png")],
        }),
        note({ title: "Plain", enml: "<div>text</div>" }),
        note({ title: "Failing", enml: "<div>boom</div>" }),
      ),
    );
  });
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("uploads files before notes and is idempotent", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test", "secret", api.fetchImpl);
    const lines: string[] = [];
    const log = (msg: string) => lines.push(msg);

    const first = await runEvernoteImport({ source, client, log });
    expect(first).toEqual({
      importedNotes: 3,
      importedFiles: 1,
      skipped: 0,
      skippedLocked: 0,
      failed: [],
    });
    expect(api.files.size).toBe(1);
    const [[key, file]] = [...api.files] as [[string, { data: Uint8Array; contentType: string }]];
    expect(file.contentType).toBe("image/png");
    expect(file.data).toEqual(PNG);
    const firstNote = api.calls.findIndex((c) => c.startsWith("PUT /api/notes/"));
    expect(api.calls.slice(0, firstNote)).toEqual([`PUT /api/files/${key}`]);

    const photo = [...api.notes.values()].find((n) => String(n.body).startsWith("# Photo\n"));
    expect(photo).toMatchObject({
      version: 1,
      source: "evernote",
      path: "Work",
      body: `# Photo\n\n![pic.png](/files/${key})\n`,
      createdAt: Date.UTC(2023, 4, 10, 14, 23, 11),
      updatedAt: Date.UTC(2023, 4, 11, 8),
    });
    expect(photo?.sourceRef).toBe(photo?.id);
    const plain = [...api.notes.values()].find((n) => String(n.body).startsWith("# Plain\n"));
    expect(plain && "createdAt" in plain).toBe(false);

    const before = JSON.stringify([...api.notes]);
    const second = await runEvernoteImport({ source, client, log });
    expect(second).toEqual({
      importedNotes: 0,
      importedFiles: 1,
      skipped: 3,
      skippedLocked: 0,
      failed: [],
    });
    expect(JSON.stringify([...api.notes])).toBe(before);
    expect(lines.at(-1)).toBe("Imported 0 notes, 1 files. Skipped 3 (already there). Failed 0.");
  });

  it("overwrites with force", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test", "secret", api.fetchImpl);
    await runEvernoteImport({ source, client, log: () => {} });
    const again = await runEvernoteImport({ source, client, force: true, log: () => {} });
    expect(again).toMatchObject({ importedNotes: 3, skipped: 0 });
    for (const n of api.notes.values()) expect(n.version).toBe(2);
  });

  it("sends nothing on a dry run", async () => {
    const api = fakeApi("secret");
    const client = new ApiClient("https://apunte.test", "secret", api.fetchImpl);
    const lines: string[] = [];
    const result = await runEvernoteImport({
      source,
      client,
      dryRun: true,
      log: (msg) => lines.push(msg),
    });
    expect(api.calls).toEqual([]);
    expect(result).toEqual({
      importedNotes: 0,
      importedFiles: 0,
      skipped: 0,
      skippedLocked: 0,
      failed: [],
    });
    expect(lines).toContain("Dry run: would import 3 notes, 1 files.");
    expect(lines.some((l) => l.startsWith("Would import note Work/Photo ("))).toBe(true);
  });

  it("collects failures instead of stopping", async () => {
    const api = fakeApi("secret");
    const failing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT" && String(init.body).includes("# Failing")) {
        return new Response("boom", { status: 500 });
      }
      return api.fetchImpl(input, init);
    }) as typeof fetch;
    const client = new ApiClient("https://apunte.test", "secret", failing);
    const lines: string[] = [];
    const result = await runEvernoteImport({ source, client, log: (msg) => lines.push(msg) });
    expect(result.importedNotes).toBe(2);
    expect(result.importedFiles).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toContain("Work/Failing");
    expect(lines.at(-1)).toBe(result.failed[0]);
  });
});
