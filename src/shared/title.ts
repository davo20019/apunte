export const MAX_TITLE_LEN = 200;

/** Derives a single-line title (at most 200 chars) from a note's Markdown body. */
export function deriveTitle(body: string): string {
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const stripped = line.replace(/^[#\s]+/, "").trim();
    if (stripped.length === 0) return "Untitled";
    return stripped.slice(0, MAX_TITLE_LEN);
  }
  return "Untitled";
}

/** Validates a client-supplied single-line title for a locked note. Null when invalid. */
export function validateLockedTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (/[\r\n]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length > MAX_TITLE_LEN) return null;
  return trimmed.length > 0 ? trimmed : "Untitled";
}

/**
 * The body to encrypt when a note is locked under `visibleTitle`. The body is never altered:
 * a different title goes in as a new first line, so the old first line (often the secret
 * itself) stays inside the encrypted body, and the title still derives from the first line.
 */
export function withVisibleTitle(body: string, visibleTitle: string): string {
  if (deriveTitle(body) === visibleTitle) return body;
  return body.trim() ? `# ${visibleTitle}\n${body}` : `# ${visibleTitle}`;
}
