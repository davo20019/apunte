import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runExport } from "../../scripts/export.js";
import { ApiClient } from "../../scripts/lib/client.js";
import type { Note, NoteSummary } from "../../src/server/types.js";
import { exportPaths, rewriteLinks, uniqueName } from "../../src/shared/export.js";

function makeFakeFetch(notes: Note[], files: Map<string, Uint8Array>): typeof fetch {
  return async (input) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.pathname === "/api/notes") {
      const summaries: NoteSummary[] = notes.map((n) => ({
        id: n.id,
        title: n.title,
        path: n.path,
        updatedAt: n.updatedAt,
        updatedBy: n.updatedBy,
        snippet: "",
      }));
      return Response.json({ notes: summaries, nextCursor: null });
    }
    if (url.pathname.startsWith("/api/notes/")) {
      const id = url.pathname.slice("/api/notes/".length);
      const found = notes.find((n) => n.id === id);
      return found ? Response.json(found) : Response.json({ error: "not_found" }, { status: 404 });
    }
    if (url.pathname === "/api/files") {
      return Response.json({ keys: [...files.keys()], nextCursor: null });
    }
    if (url.pathname.startsWith("/files/")) {
      const key = url.pathname.slice("/files/".length);
      const data = files.get(key);
      return data
        ? new Response(new Uint8Array(data), { status: 200 })
        : Response.json({ error: "not_found" }, { status: 404 });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
}

describe("shared export layout", () => {
  it("names clashing notes with -2, -3 and keeps them under notes/", () => {
    expect(uniqueName(new Set(), "a.md")).toBe("a.md");
    expect(uniqueName(new Set(["a.md", "a-2.md"]), "a.md")).toBe("a-3.md");
    const note = (id: string) => ({ id, title: "Same", path: "Work" });
    const paths = exportPaths([note("abcdefgh-1"), note("abcdefgh-2"), note("other-id")]);
    expect([...paths.values()]).toEqual([
      "notes/work/same-abcdefgh.md",
      "notes/work/same-abcdefgh-2.md",
      "notes/work/same-other-id.md",
    ]);
  });

  it("keeps link titles and leaves an empty /files/ link alone", () => {
    const out = rewriteLinks('[a](/files/x.png "Title") [b](/files/)', "notes/n.md", new Map());
    expect(out).toBe('[a](../files/x.png "Title") [b](/files/)');
  });
});

describe("full export script", () => {
  it("rewrites /files/ and /n/ links to relative paths and leaves unknown ids unchanged", () => {
    const idB = "22222222-2222-4222-8222-222222222222";
    const unknownId = "99999999-9999-4999-8999-999999999999";
    const noteFiles = new Map<string, string>([
      ["11111111-1111-4111-8111-111111111111", "notes/work/a-11111111.md"],
      [idB, "notes/b-22222222.md"],
    ]);

    const body = [
      "# A",
      "![pic](/files/notion/abc/pic.png)",
      `See [B](/n/${idB}) and [missing](/n/${unknownId}) and [web](https://example.com).`,
    ].join("\n");

    const rewritten = rewriteLinks(body, "notes/work/a-11111111.md", noteFiles);
    expect(rewritten).toContain("![pic](../../files/notion/abc/pic.png)");
    expect(rewritten).toContain("See [B](../b-22222222.md)");
    expect(rewritten).toContain(`[missing](/n/${unknownId})`);
    expect(rewritten).toContain("[web](https://example.com)");
  });

  it("writes all notes and files with identical bytes and rewritten links", async () => {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const id3 = "33333333-3333-4333-8333-333333333333";

    const notes: Note[] = [
      {
        id: id1,
        userId: "u1",
        title: "Alpha",
        body: `# Alpha\n\n![img](/files/notion/abc/pic.png)\n[Beta](/n/${id2})`,
        path: "Work",
        source: "notion",
        sourceRef: id1,
        version: 1,
        updatedBy: "owner",
        createdAt: 1000,
        updatedAt: 1000,
        deletedAt: null,
      },
      {
        id: id2,
        userId: "u1",
        title: "Beta",
        body: "# Beta\n\nSecond note",
        path: null,
        source: null,
        sourceRef: null,
        version: 1,
        updatedBy: "owner",
        createdAt: 1001,
        updatedAt: 1001,
        deletedAt: null,
      },
      {
        id: id3,
        userId: "u1",
        title: "Gamma",
        body: "# Gamma\n\n[doc](/files/docs/readme.txt)",
        path: null,
        source: null,
        sourceRef: null,
        version: 1,
        updatedBy: "owner",
        createdAt: 1002,
        updatedAt: 1002,
        deletedAt: null,
      },
    ];
    const files = new Map<string, Uint8Array>([
      ["notion/abc/pic.png", new Uint8Array([1, 2, 3, 4, 5])],
      ["docs/readme.txt", new TextEncoder().encode("hello file")],
    ]);

    const dir = await mkdtemp(join(tmpdir(), "apunte-export-"));
    try {
      const client = new ApiClient(
        "https://apunte.example",
        "apt_test",
        makeFakeFetch(notes, files),
      );
      const summary = await runExport({ client, outDir: dir, log: () => {} });
      expect(summary).toEqual({ notes: 3, files: 2 });

      const alpha = await readFile(join(dir, "notes/work/alpha-11111111.md"), "utf8");
      expect(alpha).toContain("![img](../../files/notion/abc/pic.png)");
      expect(alpha).toContain("[Beta](../beta-22222222.md)");

      const beta = await readFile(join(dir, "notes/beta-22222222.md"), "utf8");
      expect(beta).toBe("# Beta\n\nSecond note");

      const gamma = await readFile(join(dir, "notes/gamma-33333333.md"), "utf8");
      expect(gamma).toContain("[doc](../files/docs/readme.txt)");

      const pic = new Uint8Array(await readFile(join(dir, "files/notion/abc/pic.png")));
      expect(pic).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
      const doc = await readFile(join(dir, "files/docs/readme.txt"), "utf8");
      expect(doc).toBe("hello file");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
