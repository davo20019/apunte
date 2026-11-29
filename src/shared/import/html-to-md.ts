// HTML / Evernote ENML to Markdown, with no dependencies. The input is scanned once, character by
// character, into a small tree (no backtracking regexes), and the tree is rendered recursively.
//
// While rendering, a few private-use control characters stand in for things that must survive the
// per-line whitespace cleanup and be expanded at the very end:
//   INDENT  one space of list continuation indent
//   QUOTE   one "> " blockquote level
//   CODE    delimits a placeholder for a fenced code block (kept verbatim until the end)
// Text from the input has these characters removed, so it cannot forge them.

const INDENT = "\u0001";
const QUOTE = "\u0002";
const CODE = "\u0000";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  divide: "÷",
  euro: "€",
  pound: "£",
  yen: "¥",
  rarr: "→",
  larr: "←",
  uarr: "↑",
  darr: "↓",
  laquo: "«",
  raquo: "»",
};

const MAX_ENTITY_LENGTH = 32;

function codePointText(cp: number): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return "�";
  }
  return String.fromCodePoint(cp);
}

/** Decodes numeric (`&#38;`, `&#x26;`) and common named entities; unknown ones are left as is. */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  let out = "";
  let i = 0;
  while (i < input.length) {
    const amp = input.indexOf("&", i);
    if (amp === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);
    const semi = input.indexOf(";", amp + 1);
    if (semi === -1 || semi - amp > MAX_ENTITY_LENGTH) {
      out += "&";
      i = amp + 1;
      continue;
    }
    const body = input.slice(amp + 1, semi);
    let decoded: string | undefined;
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const hex = body.slice(2);
      if (/^[0-9a-fA-F]+$/.test(hex)) decoded = codePointText(Number.parseInt(hex, 16));
    } else if (body.startsWith("#")) {
      const dec = body.slice(1);
      if (/^[0-9]+$/.test(dec)) decoded = codePointText(Number.parseInt(dec, 10));
    } else if (Object.hasOwn(NAMED_ENTITIES, body)) {
      decoded = NAMED_ENTITIES[body];
    }
    if (decoded === undefined) {
      out += "&";
      i = amp + 1;
    } else {
      out += decoded;
      i = semi + 1;
    }
  }
  return out;
}

export interface HtmlElementInfo {
  tag: string;
  attrs: Record<string, string>;
  selfClosing: boolean;
}

export interface HtmlToMarkdownOptions {
  /**
   * Called for every element before the default handling. Return a string to replace the element
   * and everything inside it; `{ markdown, skipChildren: false }` to emit `markdown` and then
   * render the children as usual (the element itself is dropped); null/undefined for the default.
   */
  onElement?: (
    el: HtmlElementInfo,
  ) => string | { markdown: string; skipChildren?: boolean } | null | undefined;
  /** Called for `<img>` before the default `![alt](src)`. Return null/undefined for the default. */
  onImage?: (attrs: { src: string; alt: string }) => string | null | undefined;
}

// --- Tokenizer and tree -------------------------------------------------------------------------

interface ElementNode {
  type: "el";
  tag: string;
  attrs: Record<string, string>;
  selfClosing: boolean;
  children: Node[];
}

interface TextNode {
  type: "text";
  text: string;
}

type Node = ElementNode | TextNode;

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
  "en-todo",
  "en-media",
]);

/** Elements whose whole subtree is dropped. */
const SKIPPED_TAGS = new Set(["script", "style", "head", "title", "template", "noscript"]);

const MAX_DEPTH = 200;

function isTagNameStart(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z"));
}

function isSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === "\f";
}

/** Index just past the case-insensitive `</tag ...>` at or after `from`, or -1. */
function findClosingTag(html: string, tag: string, from: number): number {
  let i = from;
  while (true) {
    const lt = html.indexOf("</", i);
    if (lt === -1) return -1;
    const name = html.slice(lt + 2, lt + 2 + tag.length).toLowerCase();
    const after = html[lt + 2 + tag.length];
    if (name === tag && (after === undefined || after === ">" || isSpace(after) || after === "/")) {
      const gt = html.indexOf(">", lt);
      return gt === -1 ? html.length : gt + 1;
    }
    i = lt + 2;
  }
}

function parseHtml(html: string): ElementNode {
  const root: ElementNode = {
    type: "el",
    tag: "#root",
    attrs: {},
    selfClosing: false,
    children: [],
  };
  const stack: ElementNode[] = [root];
  const top = () => stack[stack.length - 1] as ElementNode;
  let text = "";
  const flushText = () => {
    if (text) top().children.push({ type: "text", text: decodeHtmlEntities(text) });
    text = "";
  };
  // Pops up to and including the nearest open `tags` element, unless a `stopAt` element comes first.
  const closeNearest = (tags: Set<string>, stopAt: Set<string>) => {
    for (let s = stack.length - 1; s > 0; s--) {
      const tag = (stack[s] as ElementNode).tag;
      if (tags.has(tag)) {
        stack.length = s;
        return;
      }
      if (stopAt.has(tag)) return;
    }
  };

  const n = html.length;
  // Once a closing tag isn't found anywhere in the remainder, don't rescan to EOF on repeats.
  const missingClosingTags = new Set<string>();
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      text += html.slice(i);
      break;
    }
    text += html.slice(i, lt);
    i = lt;
    const next = html[i + 1];

    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", i)) {
      const end = html.indexOf("]]>", i + 9);
      const raw = html.slice(i + 9, end === -1 ? n : end);
      flushText();
      if (raw) top().children.push({ type: "text", text: raw });
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", i + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (next === "/" && isTagNameStart(html[i + 2])) {
      let j = i + 2;
      while (j < n && !isSpace(html[j]) && html[j] !== ">" && html[j] !== "/") j++;
      const tag = html.slice(i + 2, j).toLowerCase();
      const end = html.indexOf(">", j);
      i = end === -1 ? n : end + 1;
      flushText();
      for (let s = stack.length - 1; s > 0; s--) {
        if ((stack[s] as ElementNode).tag === tag) {
          stack.length = s;
          break;
        }
      }
      continue;
    }
    if (!isTagNameStart(next)) {
      text += "<";
      i++;
      continue;
    }

    // Opening tag: name, then attributes.
    let j = i + 1;
    while (j < n && !isSpace(html[j]) && html[j] !== ">" && html[j] !== "/") j++;
    const tag = html.slice(i + 1, j).toLowerCase();
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    while (j < n) {
      const ch = html[j];
      if (isSpace(ch)) {
        j++;
        continue;
      }
      if (ch === ">") {
        j++;
        break;
      }
      if (ch === "/") {
        if (html[j + 1] === ">") {
          selfClosing = true;
          j += 2;
          break;
        }
        j++;
        continue;
      }
      const nameStart = j;
      while (j < n && !isSpace(html[j]) && html[j] !== ">" && html[j] !== "/" && html[j] !== "=") {
        j++;
      }
      // A stray "=" with no name: skip it so the scan always moves forward.
      if (j === nameStart) j++;
      const name = html.slice(nameStart, j).toLowerCase();
      let k = j;
      while (k < n && isSpace(html[k])) k++;
      let value = "";
      if (html[k] === "=") {
        k++;
        while (k < n && isSpace(html[k])) k++;
        const quote = html[k];
        if (quote === '"' || quote === "'") {
          const close = html.indexOf(quote, k + 1);
          value = html.slice(k + 1, close === -1 ? n : close);
          j = close === -1 ? n : close + 1;
        } else {
          const start = k;
          while (k < n && !isSpace(html[k]) && html[k] !== ">") k++;
          value = html.slice(start, k);
          j = k;
        }
      }
      if (name && name !== "=" && !Object.hasOwn(attrs, name)) {
        attrs[name] = decodeHtmlEntities(value);
      }
    }
    i = j;
    flushText();

    if (SKIPPED_TAGS.has(tag)) {
      if (selfClosing) continue;
      const end = missingClosingTags.has(tag) ? -1 : findClosingTag(html, tag, i);
      // A <head> or <title> with no end tag only loses the tag itself, not the rest of the page.
      if (end !== -1) i = end;
      else {
        missingClosingTags.add(tag);
        if (tag === "script" || tag === "style") i = n;
      }
      continue;
    }

    if (tag === "li") closeNearest(new Set(["li"]), new Set(["ul", "ol"]));
    else if (tag === "tr") closeNearest(new Set(["tr"]), new Set(["table"]));
    else if (tag === "td" || tag === "th") {
      closeNearest(new Set(["td", "th"]), new Set(["tr", "table"]));
    } else if (tag === "p" && top().tag === "p") stack.length -= 1;

    const el: ElementNode = { type: "el", tag, attrs, selfClosing, children: [] };
    top().children.push(el);
    if (!selfClosing && !VOID_TAGS.has(tag) && stack.length < MAX_DEPTH) stack.push(el);
  }
  flushText();
  return root;
}

// --- Rendering ----------------------------------------------------------------------------------

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "body",
  "center",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "en-note",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "header",
  "html",
  "main",
  "nav",
  "p",
  "section",
  "summary",
]);

/** Elements that end a line in `<pre>` / code block text. */
const LINE_TAGS = new Set([...BLOCK_TAGS, "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "pre"]);

interface Ctx {
  inList: boolean;
  inTable: boolean;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  inLink: boolean;
}

function styleMap(style: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!style) return map;
  for (const part of style.split(";")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    map.set(
      part.slice(0, colon).trim().toLowerCase(),
      part
        .slice(colon + 1)
        .trim()
        .toLowerCase(),
    );
  }
  return map;
}

// Strips the stand-in characters (and other C0 controls except tab and newline) from input text.
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters on purpose
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
// The same, but keeping carriage returns (code blocks turn them into newlines).
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters on purpose
const CODE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the stand-in characters
const MARKERS = /[\u0000\u0001\u0002]/;

function longestRun(text: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

function isBlank(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

/** Trims spaces and tabs from both ends (a loop: `/[ \t]+$/` is quadratic on long runs). */
function trimBlanks(line: string): string {
  let start = 0;
  let end = line.length;
  while (start < end && isBlank(line[start])) start++;
  while (end > start && isBlank(line[end - 1])) end--;
  return line.slice(start, end);
}

function trimBlanksEnd(line: string): string {
  let end = line.length;
  while (end > 0 && isBlank(line[end - 1])) end--;
  return line.slice(0, end);
}

/** Joins lines with single spaces, trimming each and dropping empty ones. */
function flattenLines(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");
}

/** Trims spaces and tabs from every line, collapses blank-line runs, trims outer newlines. */
function cleanLines(text: string): string {
  // Adjacent text and inline elements can leave double spaces; code blocks are placeholders here.
  const lines = text.split("\n").map((line) => trimBlanks(line).replace(/[ \t]{2,}/g, " "));
  const out: string[] = [];
  let blank = 0;
  for (const line of lines) {
    if (line === "") {
      blank++;
      if (blank > 1) continue;
    } else blank = 0;
    out.push(line);
  }
  while (out[0] === "") out.shift();
  while (out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

/** The index of the first and one past the last non-whitespace character. */
function coreBounds(text: string): [number, number] {
  let start = 0;
  let end = text.length;
  while (start < end && /\s/.test(text[start] as string)) start++;
  while (end > start && /\s/.test(text[end - 1] as string)) end--;
  return [start, end];
}

function wrapInline(inner: string, mark: string): string {
  const [start, end] = coreBounds(inner);
  if (start === end) return inner;
  const core = inner.slice(start, end);
  if (MARKERS.test(core) || core.includes("\n\n")) return inner;
  const wrapped = core
    .split("\n")
    .map((line) => {
      const [s, e] = coreBounds(line);
      return s === e
        ? line
        : `${line.slice(0, s)}${mark}${line.slice(s, e)}${mark}${line.slice(e)}`;
    })
    .join("\n");
  return inner.slice(0, start) + wrapped + inner.slice(end);
}

function inlineCode(text: string): string {
  const flat = text.includes("\n") ? flattenLines(text) : text;
  if (flat.trim() === "") return flat;
  const fence = "`".repeat(longestRun(flat, "`") + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") || fence.length > 1 ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/** The URL with spaces and controls removed, or null if its scheme is not allowed. */
function safeUrl(raw: string, allowed: readonly string[], allowRelative: (u: string) => boolean) {
  // Browsers ignore tabs and newlines inside URLs ("java\tscript:"), so check without them.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters
  const url = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!url) return null;
  const scheme = SCHEME.exec(url)?.[1]?.toLowerCase();
  if (scheme !== undefined) return allowed.includes(scheme) ? url : null;
  return allowRelative(url) ? url : null;
}

function markdownUrl(url: string): string {
  return url.replace(/[ ()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function escapeBrackets(text: string): string {
  return text.replace(/[[\]]/g, (c) => `\\${c}`);
}

class Renderer {
  private readonly codeBlocks: string[] = [];

  constructor(private readonly opts: HtmlToMarkdownOptions) {}

  render(root: ElementNode): string {
    const ctx: Ctx = {
      inList: false,
      inTable: false,
      bold: false,
      italic: false,
      strike: false,
      inLink: false,
    };
    const cleaned = cleanLines(this.children(root, ctx));
    const out: string[] = [];
    for (const line of cleaned.split("\n")) {
      const at = line.indexOf(CODE);
      if (at === -1) {
        out.push(trimBlanksEnd(expandMarkers(line)));
        continue;
      }
      const end = line.indexOf(CODE, at + 1);
      const block = this.codeBlocks[Number(line.slice(at + 1, end))] ?? "";
      const prefix = line.slice(0, at);
      // Later lines line up under the first: list markers become spaces, quote levels stay.
      const continuation = [...prefix].map((c) => (c === QUOTE ? c : INDENT)).join("");
      block.split("\n").forEach((codeLine, n) => {
        const lead = expandMarkers(n === 0 ? prefix : continuation);
        out.push(codeLine === "" ? trimBlanksEnd(lead) : lead + codeLine);
      });
    }
    return out.join("\n");
  }

  private children(node: ElementNode, ctx: Ctx): string {
    let out = "";
    for (const child of node.children) out += this.node(child, ctx);
    return out;
  }

  private node(node: Node, ctx: Ctx): string {
    if (node.type === "text") {
      return node.text.replace(CONTROL, "").replace(/[ \t\n\r\f ]+/g, " ");
    }
    const custom = this.opts.onElement?.({
      tag: node.tag,
      attrs: node.attrs,
      selfClosing: node.selfClosing,
    });
    if (typeof custom === "string") return custom;
    if (custom) {
      if (custom.skipChildren !== false) return custom.markdown;
      return custom.markdown + this.children(node, ctx);
    }
    return this.element(node, ctx);
  }

  private element(el: ElementNode, ctx: Ctx): string {
    const tag = el.tag;
    const style = styleMap(el.attrs.style);
    switch (tag) {
      case "br":
        return "\n";
      case "hr":
        return "\n\n---\n\n";
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const text = flattenLines(cleanLines(this.children(el, ctx)));
        if (!text) return "\n\n";
        if (ctx.inTable) return text;
        return `\n\n${"#".repeat(Number(tag[1]))} ${text}\n\n`;
      }
      case "b":
      case "strong":
        return this.inline(el, ctx, "bold", "**");
      case "i":
      case "em":
        return this.inline(el, ctx, "italic", "*");
      case "s":
      case "strike":
      case "del":
        return this.inline(el, ctx, "strike", "~~");
      case "code":
      case "kbd":
      case "samp":
      case "tt":
        return inlineCode(textContent(el));
      case "a":
        return this.link(el, ctx);
      case "img":
        return this.image(el);
      case "ul":
      case "ol":
        return this.list(el, ctx);
      case "li":
        // An <li> outside any list: render it as a one-item bullet list.
        return `\n\n${this.listItem(el, ctx, "- ", 2, false)}\n\n`;
      case "pre":
        return this.codeBlock(el, ctx);
      case "blockquote":
        return this.blockquote(el, ctx);
      case "table":
        return this.table(el, ctx);
      case "en-todo":
        return this.todo(el.attrs.checked === "true", ctx);
      case "en-crypt":
      case "en-media":
        return "";
      case "input":
        if ((el.attrs.type ?? "").toLowerCase() === "checkbox") {
          return this.todo(Object.hasOwn(el.attrs, "checked"), ctx);
        }
        return "";
    }

    if (tag === "div" && style.get("--en-codeblock") === "true") return this.codeBlock(el, ctx);

    // Evernote and pasted web pages often mark formatting with inline styles instead of tags.
    let inner: string;
    const weight = style.get("font-weight");
    const decoration = style.get("text-decoration") ?? style.get("text-decoration-line") ?? "";
    const bold = weight === "bold" || weight === "bolder" || Number(weight) >= 600;
    const italic = style.get("font-style") === "italic";
    const strike = decoration.includes("line-through");
    if (tag === "span" && (bold || italic || strike)) {
      const inner2: Ctx = {
        ...ctx,
        bold: ctx.bold || bold,
        italic: ctx.italic || italic,
        strike: ctx.strike || strike,
      };
      inner = this.children(el, inner2);
      if (strike && !ctx.strike) inner = wrapInline(inner, "~~");
      if (italic && !ctx.italic) inner = wrapInline(inner, "*");
      if (bold && !ctx.bold) inner = wrapInline(inner, "**");
      return inner;
    }

    inner = this.children(el, ctx);
    if (BLOCK_TAGS.has(tag)) return `\n\n${inner}\n\n`;
    return inner;
  }

  private inline(el: ElementNode, ctx: Ctx, flag: "bold" | "italic" | "strike", mark: string) {
    if (ctx[flag]) return this.children(el, ctx);
    return wrapInline(this.children(el, { ...ctx, [flag]: true }), mark);
  }

  private link(el: ElementNode, ctx: Ctx): string {
    const inner = this.children(el, { ...ctx, inLink: true });
    const href = el.attrs.href;
    if (ctx.inLink || href === undefined) return inner;
    const url = safeUrl(href, ["http", "https", "mailto"], () => true);
    const [start, end] = coreBounds(inner);
    const text = inner.slice(start, end);
    if (!url) return inner;
    if (MARKERS.test(text) || text.includes("\n\n")) return inner;
    const label = text === "" ? url : flattenLines(escapeBrackets(text));
    return `${inner.slice(0, start)}[${label}](${markdownUrl(url)})${inner.slice(end)}`;
  }

  private image(el: ElementNode): string {
    const src = el.attrs.src ?? "";
    const alt = el.attrs.alt ?? "";
    const custom = this.opts.onImage?.({ src, alt });
    if (custom !== null && custom !== undefined) return custom;
    const url = safeUrl(src, ["http", "https"], (u) => u.startsWith("/"));
    if (!url) return alt ? alt.replace(CONTROL, "") : "";
    return `![${escapeBrackets(alt.replace(CONTROL, "").replace(/\s+/g, " "))}](${markdownUrl(url)})`;
  }

  private todo(checked: boolean, ctx: Ctx): string {
    const box = checked ? "[x] " : "[ ] ";
    // Inside a list item the item supplies the "- ", which avoids "- - [x]".
    return ctx.inList ? box : `\n- ${box}`;
  }

  private list(el: ElementNode, ctx: Ctx): string {
    const ordered = el.tag === "ol";
    const checklist = styleMap(el.attrs.style).get("--en-checklist") === "true";
    const startAttr = Number.parseInt(el.attrs.start ?? "", 10);
    let number = Number.isFinite(startAttr) ? startAttr : 1;
    const items: string[] = [];
    for (const child of el.children) {
      if (child.type === "text") {
        if (child.text.trim() === "") continue;
        items.push(this.listItem({ ...el, tag: "li", children: [child] }, ctx, "- ", 2, false));
        continue;
      }
      if (child.tag === "ul" || child.tag === "ol") {
        // A list directly inside a list (no <li> around it) belongs to the item before it.
        const nested = indentLines(cleanLines(this.list(child, ctx)), INDENT.repeat(2));
        if (items.length > 0) items[items.length - 1] += `\n${nested}`;
        else items.push(nested);
        continue;
      }
      if (child.tag !== "li") {
        const rendered = this.node(child, { ...ctx, inList: true });
        if (cleanLines(rendered) === "") continue;
        items.push(this.listItem({ ...el, tag: "li", children: [child] }, ctx, "- ", 2, false));
        continue;
      }
      let marker = ordered ? `${number}. ` : "- ";
      let checked = false;
      if (checklist) {
        checked = styleMap(child.attrs.style).get("--en-checked") === "true";
        marker = `${marker}[${checked ? "x" : " "}] `;
      }
      number++;
      items.push(this.listItem(child, ctx, marker, ordered ? marker.length : 2, checklist));
    }
    if (items.length === 0) return "";
    return `\n\n${items.join("\n")}\n\n`;
  }

  private listItem(
    li: ElementNode,
    ctx: Ctx,
    marker: string,
    indent: number,
    hasBox: boolean,
  ): string {
    const raw = this.children(li, { ...ctx, inList: true });
    let content = cleanLines(raw).replace(/\n+/g, "\n");
    // A checklist item that also holds <en-todo> keeps only one box.
    if (hasBox) content = content.replace(/^\[[ x]\] /, "");
    if (content === "") return marker.trimEnd();
    const lines = content.split("\n");
    const pad = INDENT.repeat(indent);
    return lines.map((line, n) => (n === 0 ? marker + line : pad + line)).join("\n");
  }

  private codeBlock(el: ElementNode, ctx: Ctx): string {
    let code = textContent(el).replace(/\r\n?/g, "\n");
    if (code.startsWith("\n")) code = code.slice(1);
    let end = code.length;
    while (end > 0 && code[end - 1] === "\n") end--;
    code = code.slice(0, end);
    if (ctx.inTable) return inlineCode(code);
    const fence = "`".repeat(Math.max(3, longestRun(code, "`") + 1));
    const lang = /(?:^|\s)(?:language|lang)-([A-Za-z0-9_+-]+)/.exec(
      `${el.attrs.class ?? ""} ${firstCodeClass(el)}`,
    )?.[1];
    this.codeBlocks.push(`${fence}${lang ?? ""}\n${code}\n${fence}`);
    return `\n\n${CODE}${this.codeBlocks.length - 1}${CODE}\n\n`;
  }

  private blockquote(el: ElementNode, ctx: Ctx): string {
    const content = cleanLines(this.children(el, ctx));
    if (content === "") return "";
    if (ctx.inTable) return content;
    return `\n\n${indentLines(content, QUOTE)}\n\n`;
  }

  private table(el: ElementNode, ctx: Ctx): string {
    const rows: ElementNode[] = [];
    const collect = (node: ElementNode) => {
      for (const child of node.children) {
        if (child.type !== "el") continue;
        if (child.tag === "tr") rows.push(child);
        else if (child.tag !== "table") collect(child);
      }
    };
    collect(el);
    const cellCtx: Ctx = { ...ctx, inTable: true };
    const grid = rows.map((row) =>
      row.children
        .filter((c): c is ElementNode => c.type === "el" && (c.tag === "td" || c.tag === "th"))
        .map((cell) =>
          flattenLines(cleanLines(this.children(cell, cellCtx))).replace(/\|/g, "\\|"),
        ),
    );
    const width = Math.max(0, ...grid.map((r) => r.length));
    if (width === 0) return `\n\n${this.children(el, ctx)}\n\n`;
    const line = (cells: string[]) =>
      `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
    const [header = [], ...body] = grid;
    const separator = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
    const table = [line(header), separator, ...body.map(line)].join("\n");
    return ctx.inTable ? table.replace(/\n/g, " ") : `\n\n${table}\n\n`;
  }
}

function firstCodeClass(el: ElementNode): string {
  for (const child of el.children) {
    if (child.type === "el" && child.tag === "code") return child.attrs.class ?? "";
  }
  return "";
}

function indentLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => prefix + line)
    .join("\n");
}

function expandMarkers(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: expanding the stand-in characters
  return text.replace(/[\u0001\u0002]/g, (c) => (c === INDENT ? " " : "> "));
}

/** Raw text of a subtree for code: whitespace kept, <br> and block ends become newlines. */
function textContent(node: ElementNode): string {
  let out = "";
  for (const child of node.children) {
    if (child.type === "text") {
      out += child.text.replace(CODE_CONTROL, "");
    } else if (child.tag === "br") {
      out += "\n";
    } else {
      const inner = textContent(child);
      out += inner;
      if (LINE_TAGS.has(child.tag) && !out.endsWith("\n")) out += "\n";
    }
  }
  return out;
}

/** Converts HTML or Evernote ENML to Markdown. Runs in time linear in the input size. */
export function htmlToMarkdown(html: string, opts: HtmlToMarkdownOptions = {}): string {
  return new Renderer(opts).render(parseHtml(html));
}
