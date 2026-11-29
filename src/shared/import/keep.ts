import {
  contentTypeFor,
  decodeUtf8,
  extension,
  fileKey,
  type ImportPlan,
  type PlannedFile,
  type SkippedEntry,
  stableUuid,
  stemOf,
} from "./common";
import { htmlToMarkdown } from "./html-to-md";
import { posix } from "./path";

export interface KeepPlanOptions {
  includeTrashed?: boolean;
}

// Fields specific to Google Keep Takeout notes ("title" alone is omitted because other
// Takeout exports such as Google Photos sidecars also use "title").
const KEEP_FIELDS = [
  "textContent",
  "textContentHtml",
  "listContent",
  "attachments",
  "annotations",
  "isTrashed",
  "isArchived",
  "isPinned",
  "createdTimestampUsec",
  "userEditedTimestampUsec",
  "labels",
  "color",
] as const;

const FORMATTING_TAGS = /<(?:b|strong|i|em|h[1-6]|ul|ol|li|a|s|strike|del|code|pre|blockquote)\b/i;
const ITEM_FORMATTING_TAGS = /<(?:b|strong|i|em|s|strike|del|code)\b|<a\s/i;
const KEEP_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}_\d{2}_\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}_?\d{2})?$/;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for a parsed Takeout JSON that is a Keep note (not, say, a Google Photos sidecar). */
export function isKeepNote(value: unknown): value is JsonObject {
  return isObject(value) && KEEP_FIELDS.some((field) => Object.hasOwn(value, field));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function touchpoint(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value / 1000);
}

function normalizeMap(input: Map<string, Uint8Array>): Map<string, Uint8Array> {
  const entries = [...input]
    .map(([path, data]) => [path.normalize("NFC"), data] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return new Map(entries);
}

function dirEntries(files: Map<string, Uint8Array>): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const path of files.keys()) {
    const dir = posix.dirname(path);
    const list = result.get(dir) ?? [];
    list.push(path);
    result.set(dir, list);
  }
  return result;
}

/** One-line markdown link label: whitespace collapsed, brackets escaped. */
function escapeLabel(value: string): string {
  return value.replace(/\s+/g, " ").replace(/[[\]]/g, (c) => `\\${c}`);
}

/** True when `candidate` sits directly in `dir` (no `..` escape out of the note's folder). */
function insideDir(candidate: string, dir: string): boolean {
  if (candidate === ".." || candidate.startsWith("../")) return false;
  return posix.dirname(candidate) === dir;
}

function findCaseInsensitive(paths: string[], target: string): string | undefined {
  const wanted = target.toLowerCase();
  return paths.find((path) => path.toLowerCase() === wanted);
}

function attachmentNames(filePath: string): string[] {
  const clean = filePath.replace(/\\/g, "/").normalize("NFC");
  if (!clean) return [];
  const names = [clean];
  try {
    const decoded = decodeURIComponent(clean).normalize("NFC");
    if (decoded !== clean) names.push(decoded);
  } catch {}
  return [...new Set(names.map((name) => posix.basename(name)).filter((name) => name !== ""))];
}

function resolveAttachment(
  filePath: string,
  jsonPath: string,
  files: Map<string, Uint8Array>,
  entries: Map<string, string[]>,
): string | undefined {
  const clean = filePath.replace(/\\/g, "/").normalize("NFC");
  if (!clean) return undefined;
  const dir = posix.dirname(jsonPath);
  const variants = [clean];
  try {
    const decoded = decodeURIComponent(clean).normalize("NFC");
    if (decoded !== clean) variants.push(decoded);
  } catch {}

  for (const variant of variants) {
    if (variant.split("/").includes("..")) continue;
    const candidate = posix.join(dir, variant).normalize("NFC");
    if (insideDir(candidate, dir) && files.has(candidate)) return candidate;
  }

  const names = attachmentNames(filePath);
  const siblings = entries.get(dir) ?? [];
  for (const name of names) {
    const found = findCaseInsensitive(siblings, posix.join(dir, name).normalize("NFC"));
    if (found) return found;
  }

  for (const name of names) {
    const swapped = name.replace(/\.(jpe?g)$/i, (_match, ext: string) =>
      ext.toLowerCase() === "jpeg" ? ".jpg" : ".jpeg",
    );
    if (swapped === name) continue;
    const found = findCaseInsensitive(siblings, posix.join(dir, swapped).normalize("NFC"));
    if (found) return found;
  }

  for (const name of names) {
    const wanted = stemOf(name).toLowerCase();
    const matches = siblings.filter((path) => {
      const ext = extension(posix.basename(path));
      return (
        ext !== "json" && ext !== "html" && ext !== "htm" && stemOf(path).toLowerCase() === wanted
      );
    });
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

function renderList(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const lines: string[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const html = text(item.textHtml);
    const rich = html !== undefined && ITEM_FORMATTING_TAGS.test(html);
    const source =
      rich && html !== undefined ? htmlToMarkdown(html).trim() : (text(item.text) ?? "");
    const content = source.replace(/\r\n?/g, "\n").trim();
    const marker = item.isChecked === true ? "- [x] " : "- [ ] ";
    lines.push(
      content
        .split("\n")
        .map((line, i) => (i === 0 ? `${marker}${line}` : `  ${line}`))
        .join("\n"),
    );
  }
  return lines.join("\n").trim();
}

function renderText(note: JsonObject): string {
  const html = text(note.textContentHtml);
  if (html !== undefined && html.trim() !== "" && FORMATTING_TAGS.test(html)) {
    return htmlToMarkdown(html).trim();
  }
  return (text(note.textContent) ?? "").replace(/\r\n?/g, "\n").trim();
}

function renderAttachments(
  value: unknown,
  jsonPath: string,
  files: Map<string, Uint8Array>,
  entries: Map<string, string[]>,
  referenced: Set<string>,
  uploads: Map<string, PlannedFile>,
): string {
  if (!Array.isArray(value)) return "";
  const lines: string[] = [];
  for (const item of value) {
    const filePath = isObject(item) ? text(item.filePath) : undefined;
    if (filePath === undefined) {
      lines.push("[Missing attachment: ]");
      continue;
    }
    const actualPath = resolveAttachment(filePath, jsonPath, files, entries);
    if (actualPath === undefined) {
      lines.push(`[Missing attachment: ${escapeLabel(filePath)}]`);
      continue;
    }
    referenced.add(actualPath);
    const data = files.get(actualPath) as Uint8Array;
    const actualName = posix.basename(actualPath);
    const key = fileKey("keep", actualName, data);
    const contentType = contentTypeFor(
      actualName,
      isObject(item) ? text(item.mimetype) : undefined,
    );
    if (!uploads.has(key)) uploads.set(key, { key, data, contentType });
    const label = escapeLabel(actualName);
    lines.push(
      contentType.startsWith("image/") ? `![${label}](/files/${key})` : `[${label}](/files/${key})`,
    );
  }
  return lines.join("\n").trim();
}

function renderAnnotations(value: unknown, body: string): string {
  if (!Array.isArray(value)) return "";
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isObject(item)) continue;
    const url = text(item.url)?.trim();
    if (!url || body.includes(url) || seen.has(url)) continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    seen.add(url);
    const label = escapeLabel(text(item.title)?.trim() || url);
    const description = text(item.description)?.trim();
    const safeHref = url.replace(/\s+/g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
    lines.push(`- [${label}](${safeHref})${description ? ` — ${description}` : ""}`);
  }
  return lines.join("\n").trim();
}

function labelsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const labels: string[] = [];
  for (const item of value) {
    const name = isObject(item) ? text(item.name)?.trim() : undefined;
    if (name && !labels.includes(name)) labels.push(name);
  }
  return labels;
}

function stripLine(lines: string[], index: number): string {
  const out = [...lines];
  out.splice(index, 1);
  while (out[index] !== undefined && out[index]?.trim() === "") out.splice(index, 1);
  return out.join("\n").trim();
}

function fallbackTitle(jsonPath: string): string {
  const stem = stemOf(jsonPath)
    .replace(/\s*\([1-9]\d*\)$/, "")
    .trim();
  return stem !== "" && !KEEP_TIMESTAMP.test(stem) ? stem : "Untitled";
}

function deriveTitle(
  jsonPath: string,
  givenTitle: string,
  body: string,
  hasList: boolean,
): { title: string; body: string } {
  if (givenTitle) {
    const lines = body.split("\n");
    return {
      title: givenTitle,
      body: lines[0] === `# ${givenTitle}` ? stripLine(lines, 0) : body,
    };
  }
  const lines = body.split("\n");
  const index = lines.findIndex((line) => line.trim() !== "");
  const first = index === -1 ? "" : (lines[index] as string).trim();
  if (hasList || first === "") return { title: fallbackTitle(jsonPath), body };

  const stripped = first.replace(/^#+\s*/, "");
  const title = stripped.slice(0, 80);
  if (title === "") return { title: fallbackTitle(jsonPath), body };
  const repeats = stripped === title && (first === stripped || first === `# ${title}`);
  return { title, body: repeats ? stripLine(lines, index) : body };
}

function stemKey(path: string): string {
  return `${posix.dirname(path)}/${stemOf(path)}`.normalize("NFC");
}

function isHtmlTwin(path: string, stems: Set<string>): boolean {
  return /\.html?$/i.test(path) && stems.has(stemKey(path));
}

function notePathOf(note: JsonObject, labels: string[]): string | null {
  const primary = labels[0] ?? null;
  if (note.isTrashed === true) return primary ? `Trash/${primary}` : "Trash";
  if (note.isArchived === true) return primary ? `Archive/${primary}` : "Archive";
  return primary;
}

export function planKeepImport(input: Map<string, Uint8Array>, opts?: KeepPlanOptions): ImportPlan {
  const files = normalizeMap(input);
  const entries = dirEntries(files);
  const plan: ImportPlan = { notes: [], files: [], skipped: [] };
  const uploads = new Map<string, PlannedFile>();
  const skippedPaths = new Set<string>();
  const referenced = new Set<string>();
  const usedIds = new Set<string>();
  const notes = new Map<string, JsonObject>();
  const noteStems = new Set<string>();

  const skip = (path: string, reason: string): void => {
    const entry: SkippedEntry = { path, reason };
    plan.skipped.push(entry);
    skippedPaths.add(path);
  };

  for (const [path, data] of files) {
    if (!/\.json$/i.test(path)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeUtf8(data));
    } catch {
      skip(path, "not a Keep note JSON");
      continue;
    }
    if (!isKeepNote(parsed)) {
      skip(path, "not a Keep note JSON");
      continue;
    }
    notes.set(path, parsed);
    noteStems.add(stemKey(path));
  }

  for (const [jsonPath, note] of notes) {
    if (note.isTrashed === true && !opts?.includeTrashed) {
      skip(jsonPath, "trashed note");
      continue;
    }

    const originalText = renderText(note);
    const listBody = renderList(note.listContent);
    const attachmentBody = renderAttachments(
      note.attachments,
      jsonPath,
      files,
      entries,
      referenced,
      uploads,
    );
    const givenTitle = (text(note.title) ?? "").replace(/\s+/g, " ").trim();
    const preview = [originalText, listBody, attachmentBody].filter((part) => part !== "");
    const annotations = renderAnnotations(note.annotations, preview.join("\n\n"));
    if (givenTitle === "" && preview.length === 0 && annotations === "") {
      skip(jsonPath, "empty note");
      continue;
    }

    const hasList = listBody !== "";
    const titled = deriveTitle(jsonPath, givenTitle, originalText, hasList);
    const sections: string[] = [];
    if (titled.body !== "") sections.push(titled.body);
    if (listBody !== "") sections.push(listBody);
    if (attachmentBody !== "") sections.push(attachmentBody);
    if (annotations !== "") sections.push(annotations);

    const labels = labelsOf(note.labels);
    if (labels.length > 0) sections.push(`Labels: ${labels.join(", ")}`);

    const createdAt = touchpoint(note.createdTimestampUsec);
    const updatedAt = touchpoint(note.userEditedTimestampUsec);
    const finalCreatedAt = createdAt ?? updatedAt;
    const finalUpdatedAt = updatedAt ?? createdAt;
    const baseKey = `${jsonPath}\0${note.createdTimestampUsec ?? note.userEditedTimestampUsec ?? ""}`;
    let id = stableUuid("keep", baseKey);
    for (let duplicate = 2; usedIds.has(id); duplicate++) {
      id = stableUuid("keep", `${baseKey}\0${duplicate}`);
    }
    usedIds.add(id);

    plan.notes.push({
      id,
      body:
        sections.length > 0
          ? `# ${titled.title}\n\n${sections.join("\n\n")}\n`
          : `# ${titled.title}\n`,
      path: notePathOf(note, labels),
      sourceRef: id,
      ...(finalCreatedAt !== undefined ? { createdAt: finalCreatedAt } : {}),
      ...(finalUpdatedAt !== undefined ? { updatedAt: finalUpdatedAt } : {}),
    });
  }

  plan.files = [...uploads.values()];

  for (const path of files.keys()) {
    if (notes.has(path) || skippedPaths.has(path) || referenced.has(path)) continue;
    if (isHtmlTwin(path, noteStems)) skip(path, "HTML twin of JSON note");
    else if (posix.basename(path).toLowerCase() === "archive_browser.html")
      skip(path, "Takeout archive index");
    else skip(path, "not referenced by any note");
  }

  return plan;
}
