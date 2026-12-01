// Splits a plain-markdown note into a visible Title field and Body textarea,
// and joins edits back into markdown without corrupting existing notes.

export interface NoteParts {
  /** Text shown in the Title field (without leading "# "). */
  title: string;
  /** Text shown in the Body textarea. */
  content: string;
  /** Whether line 0 of the source was extracted into `title`. */
  hasTitle: boolean;
  /** Leading marker before `title` in the source ("# " or "" for a legacy plain first line). */
  prefix: string;
  /** Line break sequence between the title line and `content` ("", "\n", "\n\n", etc.). */
  separator: string;
  /** Character offset in the source where `title` begins. */
  titleOffset: number;
  /** Character offset in the source where `content` begins. */
  contentOffset: number;
}

const H1_RE = /^# (.*)$/;
// Block-level markdown starts that should stay in Body rather than being treated as a legacy title.
const NON_TITLE_LINE_RE =
  /^(?:\s*$|#{2,6}(?:\s|$)|\s*[-*+]\s|\s*\d+[.)]\s|\s*>|\s*(?:`{3,}|~{3,})|\s*(?:[-*_]\s*){3,}$|\s*\||https?:\/\/\S+$)/i;

/**
 * Splits a markdown note into Title and Body fields.
 * - A leading `# Title` line always populates Title.
 * - An existing multi-line note whose first line is short plain text (not a list, quote, fence,
 *   heading, or bare URL) also populates Title so notes written without `# ` still show a clear
 *   title while keeping the original source byte-for-byte until edited.
 * - Notes starting with checklists, bullets, code blocks, or a single plain line keep Title empty.
 */
export function splitNoteParts(markdown: string): NoteParts {
  if (!markdown) {
    return {
      title: "",
      content: "",
      hasTitle: false,
      prefix: "# ",
      separator: "\n\n",
      titleOffset: 0,
      contentOffset: 0,
    };
  }

  const lineBreak = /\r?\n/.exec(markdown);
  const firstLine = lineBreak ? markdown.slice(0, lineBreak.index) : markdown;
  const afterFirst = lineBreak ? markdown.slice(lineBreak.index) : "";

  const h1 = H1_RE.exec(firstLine);
  if (h1) {
    const sepMatch = /^(\r?\n(?:\r?\n)?)/.exec(afterFirst);
    const separator = sepMatch?.[1] ?? "";
    const content = afterFirst.slice(separator.length);
    return {
      title: h1[1] ?? "",
      content,
      hasTitle: true,
      prefix: "# ",
      separator,
      titleOffset: 2,
      contentOffset: firstLine.length + separator.length,
    };
  }

  if (lineBreak && firstLine.length <= 120 && !NON_TITLE_LINE_RE.test(firstLine)) {
    const sepMatch = /^(\r?\n(?:\r?\n)?)/.exec(afterFirst);
    const separator = sepMatch?.[1] ?? "";
    const content = afterFirst.slice(separator.length);
    return {
      title: firstLine,
      content,
      hasTitle: true,
      prefix: "",
      separator,
      titleOffset: 0,
      contentOffset: firstLine.length + separator.length,
    };
  }

  return {
    title: "",
    content: markdown,
    hasTitle: false,
    prefix: "# ",
    separator: "\n\n",
    titleOffset: 0,
    contentOffset: 0,
  };
}

/**
 * Joins Title and Body back into plain markdown.
 * Untouched parts round-trip byte-for-byte. Explicit title edits (or new titles) write `# Title`.
 */
export function joinNoteParts(
  parts: NoteParts,
  nextTitle: string,
  nextContent: string,
  titleEdited = false,
): string {
  const cleanTitle = nextTitle.replace(/\r?\n/g, " ");
  if (cleanTitle.length === 0) return nextContent;

  const prefix = parts.hasTitle && !titleEdited ? parts.prefix : "# ";
  if (nextContent.length === 0) {
    // Preserve trailing separator only if untouched and previously empty-with-newline.
    if (!titleEdited && parts.hasTitle && parts.content === "" && parts.separator) {
      return `${prefix}${cleanTitle}${parts.separator}`;
    }
    return `${prefix}${cleanTitle}`;
  }

  const separator = parts.hasTitle && parts.separator ? parts.separator : "\n\n";
  return `${prefix}${cleanTitle}${separator}${nextContent}`;
}

/**
 * Returns markdown for formatted preview rendering.
 * Legacy plain-text first lines extracted as titles are shown as H1 without changing line numbers
 * or mutating the stored markdown.
 */
export function previewMarkdown(markdown: string): string {
  const parts = splitNoteParts(markdown);
  if (parts.hasTitle && parts.prefix === "") {
    return `# ${markdown}`;
  }
  return markdown;
}

/** Maps a character offset in the full markdown to the Title or Body field and its local offset. */
export function mapSourceOffset(
  parts: NoteParts,
  pos: number,
): { field: "title" | "body"; offset: number } {
  const clamped = Math.max(0, pos);
  if (parts.hasTitle && clamped < parts.contentOffset) {
    const titleEnd = parts.titleOffset + parts.title.length;
    if (clamped <= titleEnd) {
      return { field: "title", offset: Math.max(0, clamped - parts.titleOffset) };
    }
    // Offset fell inside the blank separator between title and body -> start of body.
    return { field: "body", offset: 0 };
  }
  return {
    field: "body",
    offset: Math.max(0, clamped - parts.contentOffset),
  };
}

/** Maps a local Title or Body caret offset back to the full markdown offset. */
export function sourceOffsetFromField(
  parts: NoteParts,
  field: "title" | "body",
  offset: number,
): number {
  const clamped = Math.max(0, offset);
  if (field === "title" && parts.hasTitle) {
    return parts.titleOffset + Math.min(clamped, parts.title.length);
  }
  return parts.contentOffset + Math.min(clamped, parts.content.length);
}
