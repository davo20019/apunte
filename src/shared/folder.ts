// A note's folder is its `path`: segments joined by "/", e.g. "Projects/Webfirst". Shared by the
// server, which normalizes every path it stores, and the web app, which shows the same name.

export const MAX_FOLDER_LENGTH = 500;

/**
 * Trims each segment, collapses whitespace and drops empty segments (so leading, trailing and
 * doubled slashes go). Empty means no folder (null). Returns undefined for a path that cannot be
 * stored: a "." or ".." segment, or longer than MAX_FOLDER_LENGTH.
 */
export function normalizeFolder(raw: string): string | null | undefined {
  const segments = raw
    .split("/")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0);
  if (segments.some((s) => s === "." || s === "..")) return undefined;
  const path = segments.join("/");
  if (path.length > MAX_FOLDER_LENGTH) return undefined;
  return path || null;
}
