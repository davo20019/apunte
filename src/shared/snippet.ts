import { plainLine } from "./plain.js";

// The one line a note shows under its title in a list. Shared by the server (lists and
// search) and the web app (a note just saved), so both read the same.

export const MAX_SNIPPET_LEN = 120;

const TASK_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\](?:\s+|$)/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;

/**
 * "2 of 5 done · Milk, Eggs, Coffee" for a note that is mostly a checklist: most of its
 * non-blank lines after the title are `- [ ]` / `- [x]` items (a title that is itself an
 * item counts too). Items left to do come first. Null for any other note.
 */
export function checklistSnippet(body: string): string | null {
  const lines = body.split(/\r?\n/);
  const titleIdx = lines.findIndex((l) => l.trim().length > 0);
  if (titleIdx === -1) return null;
  const open: string[] = [];
  const done: string[] = [];
  let other = 0;
  let fence: string | null = null;
  lines.forEach((line, i) => {
    if (line.trim().length === 0) return;
    const marker = FENCE_RE.exec(line)?.[1];
    if (marker && (fence === null || marker.startsWith(fence))) {
      fence = fence === null ? marker : null;
      return;
    }
    const task = fence === null ? TASK_RE.exec(line) : null;
    if (!task) {
      if (i !== titleIdx) other++;
      return;
    }
    (task[1] === " " ? open : done).push(plainLine(line.replace(TASK_RE, "")).trim());
  });
  const total = open.length + done.length;
  if (total === 0 || total <= other) return null;
  const items = [...open, ...done].filter((t) => t.length > 0).join(", ");
  const head = `${done.length} of ${total} done`;
  return (items ? `${head} · ${items}` : head).slice(0, MAX_SNIPPET_LEN);
}

/** The plain text after a note's title line, or its checklist progress. */
export function makeSnippet(body: string): string {
  const checklist = checklistSnippet(body);
  if (checklist !== null) return checklist;
  const lines = body.split(/\r?\n/);
  const titleIdx = lines.findIndex((l) => l.trim().length > 0);
  if (titleIdx === -1) return "";
  return lines
    .slice(titleIdx + 1)
    .map(plainLine)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SNIPPET_LEN);
}
