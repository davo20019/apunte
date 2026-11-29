import { plainLine } from "../shared/plain.js";

const MAX_TITLE_LEN = 200;
const MAX_SNIPPET_LEN = 120;

export function deriveTitle(body: string): string {
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const stripped = line.replace(/^[#\s]+/, "").trim();
    if (stripped.length === 0) return "Untitled";
    return stripped.slice(0, MAX_TITLE_LEN);
  }
  return "Untitled";
}

export function makeSnippet(body: string): string {
  const lines = body.split(/\r?\n/);
  let titleLineIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trim().length > 0) {
      titleLineIndex = i;
      break;
    }
  }
  if (titleLineIndex === -1) return "";
  const rest = lines
    .slice(titleLineIndex + 1)
    .map(plainLine)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return rest.slice(0, MAX_SNIPPET_LEN);
}
