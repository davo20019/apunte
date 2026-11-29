import type { Note } from "../server/types.js";
import { posix } from "./import/path";

// The export layout, shared by the server's notes-only zip, the command-line export and the
// web app's full export: notes under `notes/<exportFileName(note)>`, files under `files/<key>`,
// and links rewritten to relative paths so the folder works on disk. No Node-only APIs here.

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

/** `name`, or `name` with -2, -3… before `.md` when it is already taken. */
export function uniqueName(taken: { has(name: string): boolean }, name: string): string {
  if (!taken.has(name)) return name;
  const stem = name.slice(0, -".md".length);
  let n = 2;
  while (taken.has(`${stem}-${n}.md`)) n++;
  return `${stem}-${n}.md`;
}

/** Every note id mapped to its path in the export, `notes/…`, in the order given. */
export function exportPaths(notes: Pick<Note, "id" | "title" | "path">[]): Map<string, string> {
  const taken = new Set<string>();
  const paths = new Map<string, string>();
  for (const note of notes) {
    const name = uniqueName(taken, exportFileName(note));
    taken.add(name);
    paths.set(note.id, `notes/${name}`);
  }
  return paths;
}

const LINK_RE = /\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)(\s+"[^"]*")?\)/g;

export function rewriteLinks(
  body: string,
  notePath: string,
  noteFiles: Map<string, string>,
): string {
  const fromDir = posix.dirname(notePath);
  return body.replace(LINK_RE, (whole, target: string, title: string | undefined) => {
    if (target.startsWith("/files/")) {
      const key = target.slice("/files/".length);
      if (!key) return whole;
      const rel = posix.relative(fromDir, `files/${key}`);
      return `](${rel}${title ?? ""})`;
    }
    if (target.startsWith("/n/")) {
      const id = target.slice("/n/".length);
      const dest = noteFiles.get(id);
      if (!dest) return whole;
      const rel = posix.relative(fromDir, dest);
      return `](${rel}${title ?? ""})`;
    }
    return whole;
  });
}
