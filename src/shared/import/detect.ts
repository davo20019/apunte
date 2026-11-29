import { decodeUtf8, extension } from "./common";
import { isKeepNote } from "./keep";

export type ImportSource = "notion" | "evernote" | "keep";

/**
 * Which app an export came from, from the files inside it: any .enex is Evernote, a JSON file
 * shaped like a Keep note is Google Keep (Takeout), and markdown or CSV pages are Notion.
 */
export function detectSource(entries: Map<string, Uint8Array>): ImportSource | null {
  let markdown = false;
  for (const path of entries.keys()) {
    const ext = extension(path);
    if (ext === "enex") return "evernote";
    if (ext === "md" || ext === "csv") markdown = true;
  }
  for (const [path, data] of entries) {
    if (extension(path) !== "json") continue;
    try {
      if (isKeepNote(JSON.parse(decodeUtf8(data)))) return "keep";
    } catch {
      // Not JSON: not a Keep note.
    }
  }
  return markdown ? "notion" : null;
}
