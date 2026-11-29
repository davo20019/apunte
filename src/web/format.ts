import { insideFence } from "./tasks.js";

// The editor's formatting buttons and list typing, as pure functions on the text and selection.
// Each returns one replacement (the editor applies it as a single, undoable insert) and the
// selection to leave behind.

export interface Edit {
  start: number;
  end: number;
  text: string;
  selStart: number;
  selEnd: number;
}

export function applyEdit(value: string, edit: Edit) {
  return {
    value: value.slice(0, edit.start) + edit.text + value.slice(edit.end),
    selStart: edit.selStart,
    selEnd: edit.selEnd,
  };
}

interface Block {
  start: number; // offset of the first line
  end: number; // offset just past the last line (before its newline)
  lines: string[];
}

/** The whole lines the selection touches; a selection ending at a line start skips that line. */
function blockAt(value: string, s: number, e: number): Block {
  const last = e > s && value[e - 1] === "\n" ? e - 1 : e;
  const start = value.lastIndexOf("\n", s - 1) + 1;
  const nl = value.indexOf("\n", last);
  const end = nl === -1 ? value.length : nl;
  return { start, end, lines: value.slice(start, end).split("\n") };
}

/** Replaces each line's prefix (its first `oldLen` chars) and maps the selection across. */
function rewritePrefixes(
  block: Block,
  s: number,
  e: number,
  change: (line: string, index: number) => { oldLen: number; prefix: string },
): Edit {
  const changes = block.lines.map((line, i) => change(line, i));
  const out: string[] = [];
  const map = (pos: number) => {
    let lineStart = block.start;
    let newStart = block.start;
    for (let i = 0; i < block.lines.length; i++) {
      const line = block.lines[i] as string;
      const c = changes[i] as { oldLen: number; prefix: string };
      const lineEnd = lineStart + line.length;
      if (pos <= lineEnd) {
        const offset = pos - lineStart;
        return newStart + c.prefix.length + Math.max(0, offset - c.oldLen);
      }
      lineStart = lineEnd + 1;
      newStart += c.prefix.length + line.length - c.oldLen + 1;
    }
    return pos;
  };
  for (let i = 0; i < block.lines.length; i++) {
    const line = block.lines[i] as string;
    const c = changes[i] as { oldLen: number; prefix: string };
    out.push(c.prefix + line.slice(c.oldLen));
  }
  const text = out.join("\n");
  // A caret keeps its place in the text; a selection grows to cover the changed lines.
  const caret = s === e ? map(s) : -1;
  return {
    start: block.start,
    end: block.end,
    text,
    selStart: caret === -1 ? block.start : caret,
    selEnd: caret === -1 ? block.start + text.length : caret,
  };
}

const ITEM = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;

function parseItem(line: string) {
  const m = ITEM.exec(line);
  if (!m) return null;
  return {
    indent: m[1] as string,
    bullet: m[2] ?? null,
    number: m[3] ? Number(m[3]) : null,
    delimiter: m[4] ?? "",
    space: m[5] as string,
    box: m[6] ?? null,
    length: m[0].length,
  };
}

const indentOf = (line: string) => /^[ \t]*/.exec(line)?.[0] ?? "";

export function toggleHeading(value: string, s: number, _e: number): Edit {
  const block = blockAt(value, s, s);
  return rewritePrefixes(block, s, s, (line) => {
    const m = /^#{1,6}[ \t]*/.exec(line);
    return m ? { oldLen: m[0].length, prefix: "" } : { oldLen: 0, prefix: "# " };
  });
}

/** Lines a list button acts on: blank lines are left alone unless the line is the only one. */
function targets(block: Block): boolean[] {
  return block.lines.map((line) => block.lines.length === 1 || line.trim() !== "");
}

export function toggleBullets(value: string, s: number, e: number): Edit {
  const block = blockAt(value, s, e);
  const use = targets(block);
  const allBullets = block.lines.every((line, i) => {
    const item = parseItem(line);
    return !use[i] || (item?.bullet && !item.box);
  });
  return rewritePrefixes(block, s, e, (line, i) => {
    const item = parseItem(line);
    if (!use[i]) return { oldLen: 0, prefix: "" };
    if (allBullets && item) return { oldLen: item.length, prefix: item.indent };
    if (item?.bullet && !item.box) return { oldLen: 0, prefix: "" };
    if (item) return { oldLen: item.length, prefix: `${item.indent}${item.bullet ?? "-"} ` };
    const indent = indentOf(line);
    return { oldLen: indent.length, prefix: `${indent}- ` };
  });
}

export function toggleChecklist(value: string, s: number, e: number): Edit {
  const block = blockAt(value, s, e);
  const use = targets(block);
  const allTasks = block.lines.every((line, i) => !use[i] || parseItem(line)?.box);
  return rewritePrefixes(block, s, e, (line, i) => {
    const item = parseItem(line);
    if (!use[i]) return { oldLen: 0, prefix: "" };
    if (allTasks && item) return { oldLen: item.length, prefix: item.indent };
    if (item?.box) return { oldLen: 0, prefix: "" };
    if (item?.bullet) {
      return { oldLen: item.length, prefix: `${item.indent}${item.bullet}${item.space}[ ] ` };
    }
    if (item) return { oldLen: item.length, prefix: `${item.indent}- [ ] ` };
    const indent = indentOf(line);
    return { oldLen: indent.length, prefix: `${indent}- [ ] ` };
  });
}

export function toggleBold(value: string, s: number, e: number): Edit {
  if (s === e) return { start: s, end: e, text: "****", selStart: s + 2, selEnd: s + 2 };
  const inner = value.slice(s, e);
  if (value.slice(s - 2, s) === "**" && value.slice(e, e + 2) === "**") {
    return { start: s - 2, end: e + 2, text: inner, selStart: s - 2, selEnd: e - 2 };
  }
  if (inner.length >= 4 && inner.startsWith("**") && inner.endsWith("**")) {
    return { start: s, end: e, text: inner.slice(2, -2), selStart: s, selEnd: e - 4 };
  }
  return { start: s, end: e, text: `**${inner}**`, selStart: s + 2, selEnd: e + 2 };
}

export function insertLink(value: string, s: number, e: number): Edit {
  if (s === e) return { start: s, end: e, text: "[text](url)", selStart: s + 1, selEnd: s + 5 };
  const text = `[${value.slice(s, e)}](url)`;
  const url = s + text.length - 4;
  return { start: s, end: e, text, selStart: url, selEnd: url + 3 };
}

const URL_ONLY = /^https?:\/\/\S+$/i;

/** Pasting a link over selected words makes them a markdown link. */
export function linkOnPaste(value: string, s: number, e: number, pasted: string): Edit | null {
  const url = pasted.trim();
  const words = value.slice(s, e);
  if (s === e || !URL_ONLY.test(url) || words.includes("\n")) return null;
  const text = `[${words}](${url})`;
  return { start: s, end: e, text, selStart: s + text.length, selEnd: s + text.length };
}

/** Enter on a list line: the next line gets the same marker, or an empty item ends the list. */
export function continueList(value: string, caret: number): Edit | null {
  const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
  const nl = value.indexOf("\n", caret);
  const lineEnd = nl === -1 ? value.length : nl;
  const line = value.slice(lineStart, lineEnd);
  const item = parseItem(line);
  if (!item || caret - lineStart < item.length) return null;
  const lines = value.slice(0, lineEnd).split("\n");
  if (insideFence(lines, lines.length - 1)) return null;
  if (line.slice(item.length).trim() === "") {
    return { start: lineStart, end: lineEnd, text: "", selStart: lineStart, selEnd: lineStart };
  }
  const marker =
    item.number !== null ? `${item.number + 1}${item.delimiter}` : (item.bullet as string);
  const text = `\n${item.indent}${marker}${item.space}${item.box ? "[ ] " : ""}`;
  return {
    start: caret,
    end: caret,
    text,
    selStart: caret + text.length,
    selEnd: caret + text.length,
  };
}

/**
 * Applies an edit to the textarea as one native insert, so undo works and the editor's input
 * handler saves it like typing. Falls back to setRangeText where execCommand is missing.
 */
export function applyToTextarea(ta: HTMLTextAreaElement, edit: Edit): void {
  const expected = applyEdit(ta.value, edit).value;
  ta.focus();
  ta.setSelectionRange(edit.start, edit.end);
  if (edit.start !== edit.end || edit.text !== "") {
    let done = false;
    try {
      done =
        edit.text === ""
          ? document.execCommand("delete")
          : document.execCommand("insertText", false, edit.text);
    } catch {
      done = false;
    }
    if (!done || ta.value !== expected) {
      ta.value = expected;
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  ta.setSelectionRange(edit.selStart, edit.selEnd);
}
