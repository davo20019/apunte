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
 * Markdown to safe HTML. With `tasks`, checklist boxes carry `data-task` (their order in the
 * note) so a tap can tick that line; without it, or when the boxes cannot be matched to lines
 * one for one, they are shown but cannot be changed.
 */
export async function renderSafeMarkdown(
  markdown: string,
  opts?: { tasks?: boolean },
): Promise<string> {
  const { Marked } = await import("marked");
  if (opts?.tasks) {
    const lines = findTasks(markdown);
    const seen: boolean[] = [];
    const html = await parse(Marked, markdown, (checked) => {
      const n = seen.push(checked) - 1;
      return `<label class="task-box"><input type="checkbox" data-task="${n}"${checked ? " checked" : ""}></label>`;
    });
    const matches =
      seen.length === lines.length && seen.every((checked, i) => lines[i]?.checked === checked);
    if (matches) return html;
  }
  return parse(
    Marked,
    markdown,
    (checked) => `<input type="checkbox" disabled${checked ? " checked" : ""}>`,
  );
}

async function parse(
  Marked: typeof import("marked").Marked,
  markdown: string,
  checkbox: (checked: boolean) => string,
): Promise<string> {
  const instance = new Marked({ gfm: true, breaks: true });
  instance.use({
    renderer: {
      checkbox({ checked }) {
        return `${checkbox(checked)} `;
      },
      html({ text }) {
        return escapeHtml(text);
      },
      link(token) {
        if (!isSafeUrl(token.href)) return escapeHtml(token.text);
        return false;
      },
      image(token) {
        if (!isSafeUrl(token.href)) return escapeHtml(token.text);
        return false;
      },
    },
  });
  return await instance.parse(markdown);
}
