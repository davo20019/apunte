import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiClient, PutNoteInput } from "../../scripts/lib/client";
import { decodeHtmlEntities, htmlToMarkdown } from "../../scripts/lib/html-to-md";
import {
  contentTypeFor,
  decodeUtf8,
  executeImportPlan,
  extension,
  extensionForMime,
  fileKey,
  type ImportPlan,
  md5Hex,
  parseImportArgs,
  readExportSource,
  safeFileName,
  sha256Hex,
  stableUuid,
  stemOf,
  toUuid,
} from "../../scripts/lib/import-common";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The server's rule (src/shared/file-key.ts isValidFileKey).
const KEY_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const validKey = (key: string) =>
  key.length >= 1 &&
  key.length <= 200 &&
  KEY_RE.test(key) &&
  key.split("/").every((s) => s !== "." && s !== "..");

describe("hashing and ids", () => {
  it("hashes strings and bytes the same way", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex(strToU8("abc"))).toBe(sha256Hex("abc"));
    expect(md5Hex("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(md5Hex(strToU8("abc"))).toBe(md5Hex("abc"));
  });

  it("formats 32 hex digits as a lowercase uuid", () => {
    expect(toUuid("0123456789ABCDEF0123456789ABCDEF")).toBe("01234567-89ab-cdef-0123-456789abcdef");
  });

  it("derives stable uuids from a namespace and key", () => {
    const id = stableUuid("evernote", "note-1");
    expect(id).toMatch(UUID);
    expect(stableUuid("evernote", "note-1")).toBe(id);
    expect(stableUuid("keep", "note-1")).not.toBe(id);
    expect(id).toBe(toUuid(sha256Hex("evernote:note-1").slice(0, 32)));
  });
});

describe("names", () => {
  it("extension", () => {
    expect(extension("photo.JPG")).toBe("jpg");
    expect(extension("archive.tar.gz")).toBe("gz");
    expect(extension("README")).toBe("");
    expect(extension(".hidden")).toBe("");
  });

  it("stemOf", () => {
    expect(stemOf("a/b/My Note.html")).toBe("My Note");
    expect(stemOf("x.tar.gz")).toBe("x.tar");
    expect(stemOf("dir/.hidden")).toBe(".hidden");
    expect(stemOf("plain")).toBe("plain");
  });

  it("safeFileName keeps only key-safe characters", () => {
    expect(safeFileName("My Photo (1).png")).toBe("My-Photo--1-.png");
    expect(safeFileName("dir/sub/ok.txt")).toBe("ok.txt");
    expect(safeFileName("C:\\Users\\me\\scan.pdf")).toBe("scan.pdf");
    expect(safeFileName("")).toBe("file");
    expect(safeFileName(".")).toBe("file");
    expect(safeFileName("..")).toBe("file");
    expect(safeFileName("a/..")).toBe("file");
    expect(safeFileName("日本語.png")).toBe("---.png");
    const long = `${"x".repeat(300)}.png`;
    expect(safeFileName(long)).toHaveLength(100);
    expect(safeFileName(long).endsWith(".png")).toBe(true);
    for (const name of ["", ".", "..", "a b", "ü", "/", "a/", "?#%", "x".repeat(500)]) {
      expect(safeFileName(name)).toMatch(/^[A-Za-z0-9._-]+$/);
      expect(validKey(`p/${safeFileName(name)}`)).toBe(true);
    }
  });

  it("fileKey is prefix, content hash, safe name", () => {
    const data = strToU8("hello");
    const key = fileKey("evernote", "My Pic.png", data);
    expect(key).toBe(`evernote/${sha256Hex(data).slice(0, 16)}/My-Pic.png`);
    expect(validKey(key)).toBe(true);
    expect(validKey(fileKey("keep", "..", data))).toBe(true);
    expect(validKey(fileKey("keep", "y".repeat(400), data))).toBe(true);
  });
});

describe("content types", () => {
  it("maps extensions", () => {
    expect(contentTypeFor("a.PNG")).toBe("image/png");
    expect(contentTypeFor("a.jpeg")).toBe("image/jpeg");
    expect(contentTypeFor("a.heic")).toBe("image/heic");
    expect(contentTypeFor("a.3gp")).toBe("audio/3gpp");
    expect(contentTypeFor("a.m4a")).toBe("audio/mp4");
    expect(contentTypeFor("a.docx")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    for (const ext of ["gif", "webp", "svg", "bmp", "tif", "tiff", "ico", "pdf", "txt", "md"]) {
      expect(contentTypeFor(`f.${ext}`)).not.toBe("application/octet-stream");
    }
    for (const ext of ["csv", "json", "xml", "html", "htm", "zip", "mp4", "mov", "webm", "avi"]) {
      expect(contentTypeFor(`f.${ext}`)).not.toBe("application/octet-stream");
    }
    for (const ext of ["mp3", "wav", "ogg", "aac", "amr", "doc", "xls", "xlsx", "ppt", "pptx"]) {
      expect(contentTypeFor(`f.${ext}`)).not.toBe("application/octet-stream");
    }
  });

  it("falls back", () => {
    expect(contentTypeFor("a.unknown")).toBe("application/octet-stream");
    expect(contentTypeFor("noext")).toBe("application/octet-stream");
    expect(contentTypeFor("a.unknown", "image/x-thing")).toBe("image/x-thing");
    expect(contentTypeFor("a.unknown", "")).toBe("application/octet-stream");
    expect(contentTypeFor("a.png", "image/x-thing")).toBe("image/png");
  });

  it("extensionForMime", () => {
    expect(extensionForMime("image/jpeg")).toBe("jpg");
    expect(extensionForMime("image/png")).toBe("png");
    expect(extensionForMime("application/pdf")).toBe("pdf");
    expect(extensionForMime("audio/3gpp")).toBe("3gp");
    expect(extensionForMime("audio/mp4")).toBe("m4a");
    expect(extensionForMime("audio/mpeg")).toBe("mp3");
    expect(extensionForMime("text/plain")).toBe("txt");
    expect(extensionForMime("IMAGE/PNG; charset=utf-8")).toBe("png");
    expect(extensionForMime("application/x-unknown")).toBe("bin");
    expect(extensionForMime("")).toBe("bin");
  });

  it("decodeUtf8 drops a BOM", () => {
    expect(decodeUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))).toBe("hi");
    expect(decodeUtf8(strToU8("héllo"))).toBe("héllo");
    expect(decodeUtf8(new Uint8Array())).toBe("");
  });
});

describe("readExportSource", () => {
  let dir: string;
  const inner = zipSync({ "inner/a.txt": strToU8("A"), "inner/b.txt": strToU8("B") });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "apunte-import-common-"));
    const tree = join(dir, "tree");
    await mkdir(join(tree, "sub", "deep"), { recursive: true });
    await mkdir(join(tree, "__MACOSX"), { recursive: true });
    await writeFile(join(tree, "top.txt"), "top");
    await writeFile(join(tree, "sub", "deep", "x.json"), "{}");
    await writeFile(join(tree, ".DS_Store"), "junk");
    await writeFile(join(tree, "__MACOSX", "._top.txt"), "junk");
    await writeFile(join(tree, "sub", "part.zip"), inner);
    await writeFile(join(tree, "broken.zip"), "not a zip");

    await writeFile(
      join(dir, "export.ZIP"),
      zipSync({
        "folder/": new Uint8Array(),
        "folder/note.html": strToU8("<p>hi</p>"),
        "__MACOSX/folder/._note.html": strToU8("junk"),
        "folder/.DS_Store": strToU8("junk"),
        "../escape.txt": strToU8("evil"),
        "folder/../../escape2.txt": strToU8("evil"),
        "nested.zip": zipSync({
          "n.txt": strToU8("N"),
          "deeper.zip": zipSync({ "d.txt": strToU8("D") }),
        }),
      }),
    );
    await writeFile(join(dir, "notes.enex"), "<en-export/>");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads a folder recursively, unpacking inner zips", async () => {
    const files = await readExportSource(join(dir, "tree"));
    expect([...files.keys()].sort()).toEqual([
      "broken.zip",
      "sub/deep/x.json",
      "sub/inner/a.txt",
      "sub/inner/b.txt",
      "top.txt",
    ]);
    expect(decodeUtf8(files.get("top.txt") as Uint8Array)).toBe("top");
    expect(decodeUtf8(files.get("sub/inner/a.txt") as Uint8Array)).toBe("A");
  });

  it("keeps inner zips as files when asked", async () => {
    const files = await readExportSource(join(dir, "tree"), { unpackInnerZips: false });
    expect(files.has("sub/part.zip")).toBe(true);
    expect(files.has("sub/inner/a.txt")).toBe(false);
  });

  it("unpacks a zip, skipping folders, junk and escaping paths", async () => {
    const files = await readExportSource(join(dir, "export.ZIP"));
    expect([...files.keys()].sort()).toEqual(["d.txt", "folder/note.html", "n.txt"]);
    const flat = await readExportSource(join(dir, "export.ZIP"), { unpackInnerZips: false });
    expect([...flat.keys()].sort()).toEqual(["folder/note.html", "nested.zip"]);
  });

  it("returns any other file as one entry", async () => {
    const files = await readExportSource(join(dir, "notes.enex"));
    expect([...files.keys()]).toEqual(["notes.enex"]);
    expect(decodeUtf8(files.get("notes.enex") as Uint8Array)).toBe("<en-export/>");
  });

  it("rejects a missing path and a corrupt top-level zip", async () => {
    await expect(readExportSource(join(dir, "missing"))).rejects.toThrow();
    await expect(readExportSource(join(dir, "tree", "broken.zip"))).rejects.toThrow();
  });
});

interface Call {
  kind: "file" | "note";
  key: string;
  input?: PutNoteInput;
  force?: boolean;
}

function fakeClient(
  opts: { failFile?: string; failNote?: string; existing?: string; locked?: string } = {},
) {
  const calls: Call[] = [];
  let active = 0;
  let maxActive = 0;
  const track = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 1));
    active--;
  };
  const client = {
    async putFile(key: string) {
      calls.push({ kind: "file", key });
      await track();
      if (key === opts.failFile) throw new Error("disk full");
    },
    async putNoteOutcome(id: string, input: PutNoteInput, force?: boolean) {
      calls.push({ kind: "note", key: id, input, force });
      await track();
      if (id === opts.failNote) throw new Error("boom");
      if (id === opts.locked) return "locked";
      return id === opts.existing ? "exists" : "created";
    },
  } as unknown as ApiClient;
  return { client, calls, maxActive: () => maxActive };
}

function samplePlan(noteCount = 3, fileCount = 2): ImportPlan {
  return {
    notes: Array.from({ length: noteCount }, (_, i) => ({
      id: `id-${i}`,
      body: `# Note ${i}\n\nbody`,
      path: i === 0 ? "Folder/Sub" : null,
      sourceRef: `ref-${i}`,
      ...(i === 1 ? { createdAt: 1000, updatedAt: 2000 } : {}),
    })),
    files: Array.from({ length: fileCount }, (_, i) => ({
      key: `keep/abc/f${i}.png`,
      data: strToU8(`f${i}`),
      contentType: "image/png",
    })),
    skipped: [{ path: "x.bin", reason: "not referenced" }],
  };
}

describe("executeImportPlan", () => {
  it("uploads files before notes with the right note fields", async () => {
    const { client, calls } = fakeClient();
    const log: string[] = [];
    const result = await executeImportPlan(samplePlan(), {
      sourceName: "keep",
      client,
      force: true,
      log: (m) => log.push(m),
    });
    expect(result).toEqual({
      importedNotes: 3,
      importedFiles: 2,
      skipped: 0,
      skippedLocked: 0,
      failed: [],
    });
    expect(calls.map((c) => c.kind)).toEqual(["file", "file", "note", "note", "note"]);
    const notes = calls.filter((c) => c.kind === "note");
    expect(notes[0]?.input).toEqual({
      body: "# Note 0\n\nbody",
      version: 0,
      path: "Folder/Sub",
      source: "keep",
      sourceRef: "ref-0",
    });
    expect(notes[1]?.input).toMatchObject({ createdAt: 1000, updatedAt: 2000, path: null });
    expect(notes.every((c) => c.force === true)).toBe(true);
    expect(log[0]).toBe("Not imported: x.bin (not referenced)");
    expect(log.at(-1)).toBe("Imported 3 notes, 2 files. Skipped 0 (already there). Failed 0.");
  });

  it("collects failures and existing notes without stopping", async () => {
    const { client } = fakeClient({
      failFile: "keep/abc/f0.png",
      failNote: "id-1",
      existing: "id-2",
    });
    const log: string[] = [];
    const result = await executeImportPlan(samplePlan(4), {
      sourceName: "keep",
      client,
      log: (m) => log.push(m),
    });
    expect(result.importedFiles).toBe(1);
    expect(result.importedNotes).toBe(2);
    expect(result.skipped).toBe(1);
    expect(result.failed).toEqual(["keep/abc/f0.png: disk full", "Note 1 (id-1): boom"]);
    expect(log).toContain("Imported 2 notes, 1 files. Skipped 1 (already there). Failed 2.");
    expect(log.slice(-2)).toEqual(result.failed);
  });

  it("skips locked notes, even with force, and reports them", async () => {
    const { client } = fakeClient({ locked: "id-1" });
    const log: string[] = [];
    const result = await executeImportPlan(samplePlan(3, 0), {
      sourceName: "keep",
      client,
      force: true,
      log: (m) => log.push(m),
    });
    expect(result).toEqual({
      importedNotes: 2,
      importedFiles: 0,
      skipped: 0,
      skippedLocked: 1,
      failed: [],
    });
    expect(log).toContain("Skipped locked note Note 1 (id-1)");
    expect(log.at(-1)).toBe(
      "Imported 2 notes, 0 files. Skipped 0 (already there), 1 locked. Failed 0.",
    );
  });

  it("sends at most 10 at a time", async () => {
    const { client, calls, maxActive } = fakeClient();
    await executeImportPlan(samplePlan(25, 0), { sourceName: "x", client, log: () => {} });
    expect(calls).toHaveLength(25);
    expect(maxActive()).toBe(10);
  });

  it("only logs on a dry run", async () => {
    const { client, calls } = fakeClient();
    const log: string[] = [];
    const result = await executeImportPlan(samplePlan(2, 1), {
      sourceName: "keep",
      client,
      dryRun: true,
      log: (m) => log.push(m),
    });
    expect(calls).toEqual([]);
    expect(result).toEqual({
      importedNotes: 0,
      importedFiles: 0,
      skipped: 0,
      skippedLocked: 0,
      failed: [],
    });
    expect(log).toEqual([
      "Not imported: x.bin (not referenced)",
      "Would upload file keep/abc/f0.png",
      "Would import note Folder/Sub/Note 0 (id-0)",
      "Would import note Note 1 (id-1)",
      "Dry run: would import 2 notes, 1 files.",
    ]);
  });
});

describe("parseImportArgs", () => {
  const USAGE = "Usage: test";
  const withEnv = <T>(env: Record<string, string | undefined>, run: () => T): T => {
    const saved = { url: process.env.APUNTE_URL, token: process.env.APUNTE_TOKEN };
    const set = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    set("APUNTE_URL", env.APUNTE_URL);
    set("APUNTE_TOKEN", env.APUNTE_TOKEN);
    try {
      return run();
    } finally {
      set("APUNTE_URL", saved.url);
      set("APUNTE_TOKEN", saved.token);
    }
  };
  const parse = (argv: string[], extra?: readonly string[]) =>
    withEnv({}, () => parseImportArgs(argv, USAGE, extra));

  it("parses a full command line", () => {
    expect(
      parse(
        ["in.zip", "--url", "https://a", "--token", "t", "--force", "--include-trashed"],
        ["--include-trashed", "--other"],
      ),
    ).toEqual({
      kind: "ok",
      source: "in.zip",
      url: "https://a",
      token: "t",
      force: true,
      dryRun: false,
      flags: { "--include-trashed": true, "--other": false },
    });
  });

  it("accepts --name=value", () => {
    const r = parse(["--url=https://a", "--token=t", "x.enex"]);
    expect(r).toMatchObject({ kind: "ok", url: "https://a", token: "t", source: "x.enex" });
  });

  it("uses the environment", () => {
    const r = withEnv({ APUNTE_URL: "https://env", APUNTE_TOKEN: "envtok" }, () =>
      parseImportArgs(["x"], USAGE),
    );
    expect(r).toMatchObject({ kind: "ok", url: "https://env", token: "envtok" });
    const flagWins = withEnv({ APUNTE_URL: "https://env", APUNTE_TOKEN: "envtok" }, () =>
      parseImportArgs(["x", "--url", "https://flag"], USAGE),
    );
    expect(flagWins).toMatchObject({ kind: "ok", url: "https://flag", token: "envtok" });
  });

  it("needs no url or token for a dry run", () => {
    expect(parse(["x", "--dry-run"])).toMatchObject({ kind: "ok", dryRun: true, token: "" });
  });

  it("shows help", () => {
    expect(parse(["--help"])).toEqual({ kind: "help" });
    expect(parse(["x", "-h"])).toEqual({ kind: "help" });
  });

  it("reports errors with the usage", () => {
    const err = (argv: string[]) => {
      const r = parse(argv);
      expect(r.kind).toBe("error");
      return r.kind === "error" ? r.message : "";
    };
    expect(err(["x", "--token", "t", "--url"])).toBe(`Missing value for --url\n${USAGE}`);
    expect(err(["x", "--url", "--token", "t"])).toContain("Missing value for --url");
    expect(err(["x", "--url", "u", "--token="])).toContain("Missing value for --token");
    expect(err(["x", "--bogus"])).toContain("Unexpected argument: --bogus");
    expect(err(["x", "y"])).toContain("Unexpected argument: y");
    expect(err(["--url", "u", "--token", "t"])).toContain("Missing <source>");
    expect(err(["x", "--token", "t"])).toContain("Missing --url");
    expect(err(["x", "--url", "u"])).toContain("Missing --token");
  });
});

describe("decodeHtmlEntities", () => {
  it("decodes named and numeric entities", () => {
    expect(decodeHtmlEntities("a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;")).toBe(
      "a & b <c> \"d\" 'e'",
    );
    expect(decodeHtmlEntities("x&nbsp;y")).toBe("x y");
    expect(decodeHtmlEntities("&mdash;&ndash;&hellip;&lsquo;&rsquo;&ldquo;&rdquo;&bull;")).toBe(
      "—–…‘’“”•",
    );
    expect(decodeHtmlEntities("&copy;&reg;&trade;&times;&divide;&euro;&pound;&yen;")).toBe(
      "©®™×÷€£¥",
    );
    expect(decodeHtmlEntities("&rarr;&larr;&uarr;&darr;&laquo;&raquo;")).toBe("→←↑↓«»");
    expect(decodeHtmlEntities("&#65;&#x42;&#X43;&#x1F600;")).toBe("ABC😀");
  });

  it("guards invalid code points and leaves unknown text", () => {
    expect(decodeHtmlEntities("&#0;&#xD800;&#x110000;&#99999999999;")).toBe("\ufffd".repeat(4));
    expect(decodeHtmlEntities("&#xZZ; &bogus; & alone &amp")).toBe("&#xZZ; &bogus; & alone &amp");
    expect(decodeHtmlEntities("&constructor; &toString;")).toBe("&constructor; &toString;");
    expect(decodeHtmlEntities("&amp;lt;")).toBe("&lt;");
    expect(decodeHtmlEntities("plain")).toBe("plain");
  });
});

describe("htmlToMarkdown", () => {
  it("strips the prolog, comments and non-content elements", () => {
    const html =
      '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE en-note SYSTEM "x.dtd">' +
      "<html><head><title>T</title><style>p{}</style></head><body><!-- hidden -->" +
      "<script>alert('<p>x</p>')</script><en-note><div>Hello</div></en-note></body></html>";
    expect(htmlToMarkdown(html)).toBe("Hello");
  });

  it("renders headings, paragraphs, breaks and rules", () => {
    expect(htmlToMarkdown("<h1>Title</h1><p>One<br>two</p><hr/><h6>Small</h6><div>end</div>")).toBe(
      "# Title\n\nOne\ntwo\n\n---\n\n###### Small\n\nend",
    );
    expect(htmlToMarkdown("<h2> </h2><p>x</p>")).toBe("x");
  });

  it("collapses whitespace and blank lines", () => {
    expect(
      htmlToMarkdown("<p>  a\n   b  </p>\n\n<div><br/></div><div><br/></div><br><br><p>c</p>"),
    ).toBe("a b\n\nc");
  });

  it("renders inline formatting", () => {
    expect(htmlToMarkdown("<p>a <b>bold</b> <strong> s </strong>!</p>")).toBe("a **bold** **s** !");
    expect(htmlToMarkdown("<i>i</i> <em>e</em> <s>s</s> <strike>k</strike> <del>d</del>")).toBe(
      "*i* *e* ~~s~~ ~~k~~ ~~d~~",
    );
    expect(htmlToMarkdown("x<b></b><b> </b>y")).toBe("x y");
    expect(htmlToMarkdown("<b><b>twice</b></b>")).toBe("**twice**");
    expect(htmlToMarkdown("<b>a<br>b</b>")).toBe("**a**\n**b**");
    expect(
      htmlToMarkdown(
        '<span style="font-weight: bold;">B</span> <span style="font-style:italic">I</span>',
      ),
    ).toBe("**B** *I*");
  });

  it("renders inline code", () => {
    expect(htmlToMarkdown("<code>x = 1</code>")).toBe("`x = 1`");
    expect(htmlToMarkdown("<code>a`b</code>")).toBe("`` a`b ``");
    expect(htmlToMarkdown("<code>&lt;div&gt;</code>")).toBe("`<div>`");
  });

  it("renders links and drops unsafe ones", () => {
    expect(htmlToMarkdown('<a href="https://x.com/a b">see [this]</a>')).toBe(
      "[see \\[this\\]](https://x.com/a%20b)",
    );
    expect(htmlToMarkdown('<a href="mailto:me@x.com">mail</a> <a href="#top">top</a>')).toBe(
      "[mail](mailto:me@x.com) [top](#top)",
    );
    expect(htmlToMarkdown('<a href="/n/abc">rel</a>')).toBe("[rel](/n/abc)");
    expect(htmlToMarkdown('<a href="javascript:alert(1)">bad</a>')).toBe("bad");
    expect(htmlToMarkdown('<a href="java&#x09;script:alert(1)">bad</a>')).toBe("bad");
    expect(htmlToMarkdown('<a href=" JAVASCRIPT:x">bad</a>')).toBe("bad");
    expect(htmlToMarkdown('<a href="data:text/html,x">bad</a>')).toBe("bad");
    expect(htmlToMarkdown('<a href="https://x.com"> <b>Bold</b> </a>')).toBe(
      "[**Bold**](https://x.com)",
    );
    expect(htmlToMarkdown('<a name="anchor">text</a>')).toBe("text");
  });

  it("renders images through onImage or by default", () => {
    expect(htmlToMarkdown('<img src="https://x/a.png" alt="A pic">')).toBe(
      "![A pic](https://x/a.png)",
    );
    expect(htmlToMarkdown('<img src="/files/k/a.png"/>')).toBe("![](/files/k/a.png)");
    expect(htmlToMarkdown('<img src="javascript:x" alt="alt">')).toBe("alt");
    expect(htmlToMarkdown('<img src="data:image/png;base64,AAA">')).toBe("");
    const seen: { src: string; alt: string }[] = [];
    const md = htmlToMarkdown('<p><img src="a.png" alt="x"></p>', {
      onImage: (attrs) => {
        seen.push(attrs);
        return "![x](/files/keep/a.png)";
      },
    });
    expect(md).toBe("![x](/files/keep/a.png)");
    expect(seen).toEqual([{ src: "a.png", alt: "x" }]);
    expect(htmlToMarkdown('<img src="https://x/a.png">', { onImage: () => null })).toBe(
      "![](https://x/a.png)",
    );
  });

  it("lets onElement replace elements", () => {
    const md = htmlToMarkdown(
      '<en-note><div>Look:</div><en-media hash="abc" type="image/png"/><en-crypt>secret</en-crypt><span class="x">keep <b>me</b></span></en-note>',
      {
        onElement: (el) => {
          if (el.tag === "en-media") return `![](/files/en/${el.attrs.hash})`;
          if (el.tag === "span") return { markdown: ">>", skipChildren: false };
          if (el.tag === "en-crypt") return { markdown: "[encrypted]" };
          return undefined;
        },
      },
    );
    expect(md).toBe("Look:\n\n![](/files/en/abc)[encrypted]>>keep **me**");
    expect(htmlToMarkdown("<en-media hash='x'/><en-crypt>abc</en-crypt>")).toBe("");
  });

  it("renders nested and ordered lists", () => {
    expect(
      htmlToMarkdown("<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>"),
    ).toBe("- a\n  - b\n    - c\n- d");
    expect(htmlToMarkdown('<ol start="3"><li>x</li><li>y<ol><li>z</li></ol></li></ol>')).toBe(
      "3. x\n4. y\n   1. z",
    );
    expect(htmlToMarkdown("<ul><li><div>one</div></li><li><p>two</p><p>more</p></li></ul>")).toBe(
      "- one\n- two\n  more",
    );
    expect(htmlToMarkdown("<ul><li>a<li>b</ul>")).toBe("- a\n- b");
    expect(htmlToMarkdown("<ul><li>a</li><ul><li>b</li></ul></ul>")).toBe("- a\n  - b");
    expect(htmlToMarkdown("<p>before</p><ul><li>x</li></ul><p>after</p>")).toBe(
      "before\n\n- x\n\nafter",
    );
  });

  it("renders Evernote checklists and to-dos", () => {
    expect(
      htmlToMarkdown(
        '<ul style="--en-checklist:true;"><li style="--en-checked:true;"><div>milk</div></li>' +
          '<li style="--en-checked:false;"><div>eggs</div></li></ul>',
      ),
    ).toBe("- [x] milk\n- [ ] eggs");
    expect(
      htmlToMarkdown('<ul><li><en-todo checked="true"/>done</li><li><en-todo/>todo</li></ul>'),
    ).toBe("- [x] done\n- [ ] todo");
    expect(
      htmlToMarkdown(
        '<ul style="--en-checklist:true"><li style="--en-checked:true"><en-todo checked="true"/>x</li></ul>',
      ),
    ).toBe("- [x] x");
    expect(
      htmlToMarkdown(
        '<div><en-todo checked="false"/>Buy milk</div><div><en-todo checked="true"/>Call</div>',
      ),
    ).toBe("- [ ] Buy milk\n\n- [x] Call");
  });

  it("renders code blocks verbatim with a long enough fence", () => {
    expect(htmlToMarkdown("<pre>\n  a &lt; b\n\n\n    c\n</pre>")).toBe(
      "```\n  a < b\n\n\n    c\n```",
    );
    expect(htmlToMarkdown('<pre><code class="language-ts">let x = `y`;</code></pre>')).toBe(
      "```ts\nlet x = `y`;\n```",
    );
    expect(htmlToMarkdown("<pre>```inner```</pre>")).toBe("````\n```inner```\n````");
    expect(
      htmlToMarkdown(
        '<div style="box-sizing:border-box; --en-codeblock: true;"><div>if (a) {</div>' +
          "<div>  return;</div><div><br/></div><div>}</div></div>",
      ),
    ).toBe("```\nif (a) {\n  return;\n\n}\n```");
    expect(htmlToMarkdown("<ul><li>step<pre>x\n  y</pre></li></ul>")).toBe(
      "- step\n  ```\n  x\n    y\n  ```",
    );
    expect(htmlToMarkdown("<blockquote><pre>a\nb</pre></blockquote>")).toBe(
      "> ```\n> a\n> b\n> ```",
    );
  });

  it("renders blockquotes", () => {
    expect(
      htmlToMarkdown("<blockquote><p>one</p><p>two</p><blockquote>deep</blockquote></blockquote>"),
    ).toBe("> one\n>\n> two\n>\n> > deep");
    expect(htmlToMarkdown("<ul><li>a<blockquote>q</blockquote></li></ul>")).toBe("- a\n  > q");
  });

  it("renders tables", () => {
    expect(
      htmlToMarkdown(
        "<table><thead><tr><th>Name</th><th>A|B</th></tr></thead>" +
          "<tbody><tr><td>x<br>y</td><td><b>bold</b></td></tr><tr><td>only</td></tr></tbody></table>",
      ),
    ).toBe("| Name | A\\|B |\n| --- | --- |\n| x y | **bold** |\n| only | |");
    expect(htmlToMarkdown("<table><tr><td>a<td>b<tr><td>c<td><pre>d\ne</pre></table>")).toBe(
      "| a | b |\n| --- | --- |\n| c | `d e` |",
    );
    expect(htmlToMarkdown("<table></table><p>x</p>")).toBe("x");
  });

  it("copes with malformed markup", () => {
    expect(htmlToMarkdown("a < b and 1<2")).toBe("a < b and 1<2");
    expect(htmlToMarkdown("<p>unclosed <b>bold")).toBe("unclosed **bold**");
    expect(htmlToMarkdown("</div>stray</span> close")).toBe("stray close");
    expect(htmlToMarkdown("<p class=\"x\" data-a='1' hidden id=y>attrs</p>")).toBe("attrs");
    expect(htmlToMarkdown("<!-- never closed <p>gone</p>")).toBe("");
    expect(htmlToMarkdown("<a href='https://x")).toBe("[https://x](https://x)");
    expect(htmlToMarkdown("<![CDATA[<b>raw</b>]]>")).toBe("<b>raw</b>");
    expect(htmlToMarkdown("text\u0001with\u0000controls")).toBe("textwithcontrols");
    expect(htmlToMarkdown("")).toBe("");
  });

  it("stays fast on hostile input", () => {
    const hostile = [
      "<b> </b>".repeat(50_000),
      `<div>${" ".repeat(200_000)}x</div>`,
      "<".repeat(100_000),
      "&".repeat(100_000),
      "<a ".repeat(30_000),
      "<div>".repeat(50_000),
      `<pre>${"\n".repeat(100_000)}a${" ".repeat(100_000)}</pre>`,
      `<p a=${"=".repeat(100_000)}>`,
      `<!--${"-".repeat(100_000)}`,
      "<title>".repeat(60_000),
      "<head>".repeat(60_000),
    ];
    for (const html of hostile) {
      const started = Date.now();
      htmlToMarkdown(html);
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });
});
