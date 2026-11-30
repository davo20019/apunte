import { plainLine } from "../shared/plain.js";

// A light reading of a note's markdown for a card in the grid: checklists, bullets,
// numbers and headings keep their shape; every other mark is dropped. Not a renderer.

export type PreviewLine =
  | { kind: "task"; text: string; done: boolean; indent: number }
  | { kind: "bullet"; text: string; marker: string; indent: number }
  | { kind: "heading"; text: string }
  | { kind: "text"; text: string };

export const CARD_LINES = 8;

/** The text a card shows: none for a locked note; the one-line snippet for a list cached before previews. */
export function cardSource(note: { locked: boolean; preview?: string; snippet: string }): string {
  return note.locked ? "" : (note.preview ?? note.snippet);
}

const TASK_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\](?:\s+|$)(.*)$/;
const BULLET_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const HEADING_RE = /^\s{0,3}#{1,6}\s+(.*)$/;

const indentOf = (lead: string) => Math.min(2, Math.floor(lead.replace(/\t/g, "  ").length / 2));

/** Up to `max` lines to show, and whether anything was left out. */
export function previewLines(
  markdown: string,
  max = CARD_LINES,
): { lines: PreviewLine[]; more: boolean } {
  const lines: PreviewLine[] = [];
  let more = false;
  let fence: string | null = null;
  for (const raw of markdown.split(/\r?\n/)) {
    const open = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
    if (open && (fence === null || open.startsWith(fence))) {
      fence = fence === null ? open : null;
      continue;
    }
    // Code stays as written.
    const line =
      fence !== null
        ? raw.trim()
          ? { kind: "text" as const, text: raw.trim() }
          : null
        : readLine(raw);
    if (!line) continue;
    if (lines.length === max) {
      more = true;
      break;
    }
    lines.push(line);
  }
  return { lines, more };
}

function readLine(raw: string): PreviewLine | null {
  const task = TASK_RE.exec(raw);
  if (task) {
    const text = plainLine(task[3] ?? "").trim();
    return text
      ? { kind: "task", text, done: task[2] !== " ", indent: indentOf(task[1] ?? "") }
      : null;
  }
  const bullet = BULLET_RE.exec(raw);
  if (bullet && !/^\s*(?:[-*_]\s*){3,}$/.test(raw)) {
    const text = plainLine(bullet[3] ?? "").trim();
    const mark = bullet[2] ?? "-";
    return text
      ? {
          kind: "bullet",
          text,
          marker: /\d/.test(mark) ? `${mark.slice(0, -1)}.` : "•",
          indent: indentOf(bullet[1] ?? ""),
        }
      : null;
  }
  const heading = HEADING_RE.exec(raw);
  if (heading) {
    const text = plainLine(heading[1] ?? "").trim();
    return text ? { kind: "heading", text } : null;
  }
  const text = plainLine(raw).trim();
  return text ? { kind: "text", text } : null;
}
