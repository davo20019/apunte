import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { Note } from "../../src/server/types";
import { ApiError } from "../../src/web/api";
import { buildExport, type ExportProgress, type ExportSource } from "../../src/web/export/run";

const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";

function note(id: string, title: string, body: string, path: string | null): Note {
  return {
    id,
    userId: "u1",
    title,
    body,
    path,
    source: null,
    sourceRef: null,
    version: 1,
    updatedBy: "owner",
    createdAt: 1000,
    updatedAt: 1000,
    deletedAt: null,
  };
}

/** A fake API that pages one item at a time, to exercise the cursors. */
function fakeSource(notes: Note[], files: Map<string, Uint8Array>, broken: Set<string>) {
  const keys = [...files.keys(), ...broken];
  const page = <T>(items: T[], cursor?: string) => {
    const at = cursor ? Number(cursor) : 0;
    return { items: items.slice(at, at + 1), next: at + 1 < items.length ? String(at + 1) : null };
  };
  const source: ExportSource = {
    async listNotes(cursor) {
      const { items, next } = page(notes, cursor);
      return {
        notes: items.map((n) => ({
          id: n.id,
          title: n.title,
          path: n.path,
          updatedAt: n.updatedAt,
          updatedBy: n.updatedBy,
          snippet: "",
        })),
        nextCursor: next,
      };
    },
    async getNote(id) {
      const found = notes.find((n) => n.id === id);
      if (!found) throw new ApiError(404, { error: "not_found" });
      return found;
    },
    async listFiles(cursor) {
      const { items, next } = page(keys, cursor);
      return { keys: items, nextCursor: next };
    },
    async getFile(key) {
      const data = files.get(key);
      if (!data) throw new ApiError(500, null);
      return data;
    },
  };
  return source;
}

describe("full export in the browser", () => {
  it("zips notes and files at the script's paths with relative links, skipping broken files", async () => {
    const notes = [
      note(ID1, "Alpha", `# Alpha\n\n![img](/files/notion/abc/pic.png)\n[Beta](/n/${ID2})`, "Work"),
      note(ID2, "Beta", "# Beta\n\n[doc](/files/docs/readme.txt)", null),
    ];
    const files = new Map([
      ["notion/abc/pic.png", new Uint8Array([1, 2, 3, 4, 5])],
      ["docs/readme.txt", new TextEncoder().encode("hello file")],
    ]);
    const progress: ExportProgress[] = [];
    const result = await buildExport(fakeSource(notes, files, new Set(["gone/missing.png"])), (p) =>
      progress.push(p),
    );

    expect(result).toMatchObject({ notes: 2, files: 2, skipped: 1 });
    expect(result.blob.type).toBe("application/zip");
    const entries = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual([
      "files/docs/readme.txt",
      "files/notion/abc/pic.png",
      "notes/beta-22222222.md",
      "notes/work/alpha-11111111.md",
    ]);
    const alpha = strFromU8(entries["notes/work/alpha-11111111.md"] as Uint8Array);
    expect(alpha).toContain("![img](../../files/notion/abc/pic.png)");
    expect(alpha).toContain("[Beta](../beta-22222222.md)");
    const beta = strFromU8(entries["notes/beta-22222222.md"] as Uint8Array);
    expect(beta).toBe("# Beta\n\n[doc](../files/docs/readme.txt)");
    expect(entries["files/notion/abc/pic.png"]).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    expect(strFromU8(entries["files/docs/readme.txt"] as Uint8Array)).toBe("hello file");

    expect(progress[0]).toEqual({ done: 0, total: 0 });
    expect(progress.at(-1)).toEqual({ done: 5, total: 5 });
  });

  it("fails when the notes cannot be listed", async () => {
    const source = fakeSource([], new Map(), new Set());
    source.listNotes = async () => {
      throw new ApiError(500, null);
    };
    await expect(buildExport(source)).rejects.toBeInstanceOf(ApiError);
  });
});
