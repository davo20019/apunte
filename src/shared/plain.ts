// Markdown to the plain words a person sees, for one-line previews in lists. Not a renderer:
// it drops the marks (#, **, `, links' URLs, list bullets) and keeps the text.

export function plainLine(line: string): string {
  return (
    line
      // Images keep their alt text; links keep their text.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      // <https://example.com> autolinks and stray HTML tags.
      .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
      .replace(/<\/?[a-zA-Z][^>]*>/g, "")
      // Block markers at the start of the line.
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s*>\s?/, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
      .replace(/^\s*(?:[-*_]\s*){3,}$/, "")
      .replace(/^\s*```.*$/, "")
      // Table pipes and alignment rows.
      .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/, "")
      .replace(/\s*\|\s*/g, " ")
      // Emphasis and code marks around words.
      .replace(/(?<!\w)(\*\*|__)(?=\S)([\s\S]*?\S)\1(?!\w)/g, "$2")
      .replace(/(?<![\w*])(\*|_)(?=\S)([\s\S]*?\S)\1(?![\w*])/g, "$2")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
      .replace(/`+([^`]*)`+/g, "$1")
      // Escaped characters.
      .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1")
  );
}

/** Joins lines into one plain line, collapsing whitespace. */
export function plainText(markdown: string): string {
  return markdown.split(/\r?\n/).map(plainLine).join(" ").replace(/\s+/g, " ").trim();
}

export const MAX_PREVIEW_LEN = 600;

/** The raw markdown after a note's title line, newlines kept, for card previews in a grid. */
export function bodyPreview(body: string): string {
  const lines = body.split(/\r?\n/);
  const titleIdx = lines.findIndex((l) => l.trim().length > 0);
  if (titleIdx === -1) return "";
  return lines
    .slice(titleIdx + 1)
    .join("\n")
    .replace(/^\s*\n/, "")
    .trimEnd()
    .slice(0, MAX_PREVIEW_LEN);
}
