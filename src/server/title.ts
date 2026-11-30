import { plainLine } from "../shared/plain.js";

export { deriveTitle, MAX_TITLE_LEN, validateLockedTitle } from "../shared/title.js";

const MAX_SNIPPET_LEN = 120;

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
