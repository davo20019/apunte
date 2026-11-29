import { strToU8, zipSync } from "fflate";
import { Hono } from "hono";
import { requireAuth } from "../auth/principal.js";
import type { Deps, Note, Principal } from "../types.js";

function slugify(input: string, fallback: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

export function exportFileName(note: Pick<Note, "id" | "title" | "path">): string {
  const titleSlug = slugify(note.title, "untitled");
  const shortId = note.id.slice(0, 8).toLowerCase();
  const file = `${titleSlug}-${shortId}.md`;
  if (!note.path) return file;
  const folderSegments = note.path
    .split("/")
    .map((seg) => slugify(seg, ""))
    .filter(Boolean);
  return folderSegments.length > 0 ? `${folderSegments.join("/")}/${file}` : file;
}

function uniqueName(taken: Record<string, unknown>, name: string): string {
  if (!(name in taken)) return name;
  const stem = name.slice(0, -".md".length);
  let n = 2;
  while (`${stem}-${n}.md` in taken) n++;
  return `${stem}-${n}.md`;
}

export function exportRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();

  app.get("/", requireAuth(deps), async (c) => {
    const principal = c.get("principal");
    const files: Record<string, Uint8Array> = {};
    let cursor: string | null = null;
    do {
      const page = await deps.notes.allNotes(principal.userId, cursor, 100);
      for (const note of page.notes) {
        files[uniqueName(files, exportFileName(note))] = strToU8(note.body);
      }
      cursor = page.nextCursor;
    } while (cursor);

    // Store-only: compression is the CPU cost that matters on Workers.
    const zipped = zipSync(files, { level: 0 });
    return new Response(new Uint8Array(zipped), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="apunte-export.zip"',
      },
    });
  });

  return app;
}
