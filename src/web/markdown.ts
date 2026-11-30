import type { Renderer as MarkedRenderer, Tokens } from "marked";
import { findTasks } from "./tasks.js";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&amp;/gi, "&");
}

export function isSafeUrl(href: string | null | undefined): boolean {
  if (!href) return false;
  // Strip control characters and whitespace after decoding HTML entities (browsers strip these before scheme parsing).
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of ASCII control characters in URLs
  const normalized = decodeHtmlEntities(href).replace(/[\u0000-\u0020]+/g, "");
  if (normalized.length === 0) return false;
  try {
    const parsed = new URL(normalized, "https://apunte.local");
    return (
      parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

/**
 * Markdown to safe HTML. Block elements (paragraphs, headings, list items, quotes, code, rules,
 * tables) carry `data-line`, the line of the note they start on, so a tap can open the editor
 * there. With `tasks`, checklist boxes carry `data-task` (their order in the
 * note) so a tap can tick that line; without it, or when the boxes cannot be matched to lines
 * one for one, they are shown but cannot be changed.
 */
export async function renderSafeMarkdown(
  markdown: string,
  opts?: { tasks?: boolean },
): Promise<string> {
  const marked = await import("marked");
  if (opts?.tasks) {
    const lines = findTasks(markdown);
    const seen: boolean[] = [];
    const html = await parse(marked, markdown, (checked) => {
      const n = seen.push(checked) - 1;
      // No space after it: the label's margin makes the gap, so a crossed-out line starts at the text.
      return `<label class="task-box"><input type="checkbox" data-task="${n}"${checked ? " checked" : ""}></label>`;
    });
    const matches =
      seen.length === lines.length && seen.every((checked, i) => lines[i]?.checked === checked);
    if (matches) return html;
  }
  return parse(
    marked,
    markdown,
    (checked) => `<input type="checkbox" disabled${checked ? " checked" : ""}> `,
  );
}

interface Block {
  raw: string;
  text?: string;
  tokens?: Block[];
  items?: Block[];
  line?: number;
}

/** Gives each block token the line it starts on, counting from `line` at the start of `src`. */
function setLines(tokens: Block[], src: string, line: number): void {
  let cursor = 0;
  for (const token of tokens) {
    const at = src.indexOf(token.raw, cursor);
    if (at >= 0) {
      line += lineBreaks(src.slice(cursor, at));
      cursor = at;
    }
    token.line = line;
    // A quote's and a list item's children were read from their text with the markers removed,
    // which keeps one line for one line.
    if (token.items) setLines(token.items, token.raw, line);
    else if (token.tokens && token.text !== undefined) setLines(token.tokens, token.text, line);
    line += lineBreaks(token.raw);
    cursor += at >= 0 ? token.raw.length : 0;
  }
}

function lineBreaks(text: string): number {
  let n = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

async function parse(
  { Marked, Renderer }: typeof import("marked"),
  markdown: string,
  checkbox: (checked: boolean) => string,
): Promise<string> {
  const base = Renderer.prototype;
  const instance = new Marked({ gfm: true, breaks: true });
  // The default HTML for a block, with its line added to the first tag.
  const tag = <A, R>(render: (this: R, token: A) => string) =>
    function (this: R, token: A): string {
      const html = render.call(this, token);
      const line = (token as { line?: number }).line;
      return line === undefined ? html : html.replace(/^<([a-z0-9]+)/, `<$1 data-line="${line}"`);
    };
  instance.use({
    renderer: {
      paragraph: tag(base.paragraph),
      heading: tag(base.heading),
      code: tag(base.code),
      blockquote: tag(base.blockquote),
      hr: tag(base.hr),
      // A checklist item's own line goes in a row of its own, apart from any list under it,
      // so the whole row can tick the box and a ticked item's sub-items are not struck out.
      listitem: tag(function (this: MarkedRenderer<string, string>, token: Tokens.ListItem) {
        if (!token.task) return base.listitem.call(this, token);
        const own = token.tokens.filter((t) => t.type !== "list");
        const lists = token.tokens.filter((t) => t.type === "list");
        const done = token.checked ? " task-done" : "";
        return `<li class="task${done}"><div class="task-row">${this.parser.parse(own)}</div>${this.parser.parse(lists)}</li>\n`;
      }),
      table: tag(base.table),
      checkbox({ checked }) {
        return checkbox(checked);
      },
      html({ text }) {
        return escapeHtml(text);
      },
      link(token) {
        if (!isSafeUrl(token.href)) return escapeHtml(token.text);
        // Links to other sites open in a new tab, so the app (often installed) stays put.
        if (!/^https?:\/\//i.test(token.href)) return false;
        const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
        const text = this.parser.parseInline(token.tokens);
        return `<a href="${escapeHtml(token.href)}"${title} target="_blank" rel="noopener noreferrer">${text}</a>`;
      },
      image(token) {
        if (!isSafeUrl(token.href)) return escapeHtml(token.text);
        return false;
      },
    },
  });
  const src = markdown.replace(/\r\n?/g, "\n");
  const tokens = instance.lexer(src);
  setLines(tokens as unknown as Block[], src, 0);
  return instance.parser(tokens);
}
