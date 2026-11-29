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

export async function renderSafeMarkdown(markdown: string): Promise<string> {
  const { Marked } = await import("marked");
  const instance = new Marked({ gfm: true, breaks: true });
  instance.use({
    renderer: {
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
