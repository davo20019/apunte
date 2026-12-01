// Moving between the formatted note and the editor: where a tap puts the caret, and keeping
// the text on screen in the same place.

/** Offset of the start of line `line` in `text`; the end of the text past the last line. */
export function lineStart(text: string, line: number): number {
  let at = 0;
  for (let i = 0; i < line; i++) {
    const next = text.indexOf("\n", at);
    if (next < 0) return text.length;
    at = next + 1;
  }
  return at;
}

/** The line that offset `pos` in `text` sits on. */
export function lineOf(text: string, pos: number): number {
  let line = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < pos; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

/**
 * The caret for a tap on a block that starts on `line`, where `before` is the text shown in that
 * block before the tap. The shown characters are found in order in the source, skipping the
 * markdown around them; when they cannot all be found, the caret goes to the start of the line.
 */
export function caretFor(text: string, line: number, before = ""): number {
  const start = lineStart(text, line);
  let at = start;
  for (const ch of before) {
    if (/\s/.test(ch)) continue;
    while (at < text.length && text[at] !== ch) at++;
    if (at >= text.length) return start;
    at++;
  }
  if (/\s$/.test(before) && (text[at] === " " || text[at] === "\t")) at++;
  return at;
}

/** A press counts as a tap when it moved less than this many pixels... */
export const TAP_SLOP = 10;
/** ...and was let go within this many milliseconds; longer is a press to select text. */
export const TAP_TIME = 500;

export interface Press {
  x: number;
  y: number;
  at: number;
  scrollTop: number;
}

/** True when a press that ended at `x`, `y` and time `at` was a tap, not a scroll or a long press. */
export function isTap(down: Press | null, x: number, y: number, at: number, scrollTop: number) {
  if (!down) return false;
  return (
    Math.hypot(x - down.x, y - down.y) < TAP_SLOP &&
    at - down.at < TAP_TIME &&
    Math.abs(scrollTop - down.scrollTop) < 2
  );
}

function blocks(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>("[data-line]"));
}

/** The text of `block` before the point `x`, `y`, as far as the browser can tell. */
function textBefore(block: HTMLElement, x: number, y: number): string {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let node: Node | undefined;
  let offset = 0;
  if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    node = p?.offsetNode;
    offset = p?.offset ?? 0;
  } else if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y);
    node = r?.startContainer;
    offset = r?.startOffset ?? 0;
  }
  if (!node || !block.contains(node)) return "";
  const range = document.createRange();
  range.setStart(block, 0);
  range.setEnd(node, offset);
  return range.toString();
}

/**
 * Where the caret goes for a tap at `x`, `y` on `target` inside the formatted note `root`:
 * near the tapped spot in its block, the start of the block above for a tap between blocks,
 * the end of the note for a tap below the last one.
 */
export function tapCaret(
  root: HTMLElement,
  target: Element | null,
  text: string,
  x: number,
  y: number,
): number {
  const hit = target?.closest<HTMLElement>("[data-line]");
  if (hit && root.contains(hit))
    return caretFor(text, Number(hit.dataset.line), textBefore(hit, x, y));
  const all = blocks(root);
  const last = all[all.length - 1];
  if (!last || y > last.getBoundingClientRect().bottom) return text.length;
  let above: HTMLElement | undefined;
  for (const b of all) if (b.getBoundingClientRect().top <= y) above = b;
  return above ? lineStart(text, Number(above.dataset.line)) : 0;
}

/** The first block whose bottom is below `y` (a screen position): the one at the top of the view. */
export function blockAt(root: HTMLElement, y: number): HTMLElement | null {
  for (const b of blocks(root)) if (b.getBoundingClientRect().bottom > y) return b;
  return null;
}

/** The block the source line `line` belongs to: the last one starting on or before it. */
export function blockForLine(root: HTMLElement, line: number): HTMLElement | null {
  let found: HTMLElement | null = null;
  for (const b of blocks(root)) if (Number(b.dataset.line) <= line) found = b;
  return found;
}

const MIRRORED = [
  "boxSizing",
  "width",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "letterSpacing",
  "lineHeight",
  "tabSize",
  "textIndent",
  "wordSpacing",
] as const;

/** How far below the top of the textarea's content offset `pos` sits, in pixels. */
export function caretTop(ta: HTMLTextAreaElement, pos: number): number {
  const style = getComputedStyle(ta);
  const mirror = document.createElement("div");
  for (const key of MIRRORED) mirror.style[key] = style[key];
  // Match the textarea's inner wrapping width when a classic scrollbar takes space inside it.
  if (ta.clientWidth > 0) {
    const borders =
      (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
    mirror.style.width = `${ta.clientWidth + borders}px`;
  }
  mirror.style.position = "absolute";
  mirror.style.visibility = "hidden";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.textContent = ta.value.slice(0, pos);
  const mark = document.createElement("span");
  mark.textContent = "​";
  mirror.appendChild(mark);
  document.body.appendChild(mirror);
  const top = mark.offsetTop;
  mirror.remove();
  return top;
}

/** The first line of the textarea's text that is in view. */
export function topLine(ta: HTMLTextAreaElement, scrollTop = ta.scrollTop): number {
  let lo = 0;
  let hi = lineOf(ta.value, ta.value.length);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (caretTop(ta, lineStart(ta.value, mid)) <= scrollTop) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
