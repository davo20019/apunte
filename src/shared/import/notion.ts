import {
  extension,
  type ImportPlan,
  type PlannedFile,
  sha256Hex,
  fileKey as sharedFileKey,
  stemOf,
  toUuid,
} from "./common";
import { posix } from "./path";

// A Notion "Markdown & CSV" export to an import plan. Page and folder names carry Notion's
// 32-hex id, which becomes the note id; links between pages become /n/<id> links and linked
// attachments become uploads.

export type { PlannedFile, PlannedNote } from "./common";

const HEX_SUFFIX = /[ ]([0-9a-fA-F]{32})$/;
const decoder = new TextDecoder();

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  json: "application/json",
  mp4: "video/mp4",
  mp3: "audio/mpeg",
};

function stripHex(name: string): string {
  return name.replace(HEX_SUFFIX, "").trim();
}

function contentTypeFor(name: string): string {
  return CONTENT_TYPES[extension(name)] ?? "application/octet-stream";
}

function text(data: Uint8Array): string {
  return decoder.decode(data).replace(/^﻿/, "");
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** RFC 4180: quoted fields, "" as an escaped quote, commas and newlines inside quotes. */
function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let started = false; // the current row has at least one character or field
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
      started = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      started = true;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      if (started || field !== "") {
        row.push(field);
        rows.push(row);
      }
      row = [];
      field = "";
      started = false;
    } else {
      field += ch;
    }
  }
  if (started || field !== "") {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function csvToTable(input: string): string {
  const rows = parseCsv(input);
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (width === 0) return "";
  const cell = (value: string | undefined) =>
    (value ?? "")
      .replace(/\r\n|\r|\n/g, " ")
      .replace(/\|/g, "\\|")
      .trim();
  const line = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => cell(row[i])).join(" | ")} |`;
  const [header = [], ...rest] = rows;
  const separator = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  return `${[line(header), separator, ...rest.map(line)].join("\n")}\n`;
}

// "](target)" or "](target "title")"; the target may hold one level of parentheses.
const LINK = /\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)(\s+"[^"]*")?\)/g;
const EXTERNAL = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|#|\/)/;

// Notion's zip puts everything under one "Export-<uuid>" folder ("-Part-N" for multi-part exports).
const WRAPPER =
  /^Export-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-Part-\d+)?$/i;

/** Drops Notion's top "Export-<uuid>" folder from a note path; nothing else changes. */
function stripWrapper(folders: string[]): string[] {
  return folders.length > 0 && WRAPPER.test(folders[0] as string) ? folders.slice(1) : folders;
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const NOTION_DATE =
  /^([A-Za-z]+)[ \t]+(\d{1,2}),[ \t]*(\d{4})(?:[ \t]+(\d{1,2}):(\d{2})[ \t]*([AaPp])[Mm])?$/;

/**
 * Parses Notion's "April 14, 2016 2:10 PM" (English month, 12-hour clock). The export has no
 * time zone, so the value is read as local time on the device doing the import. Undefined when
 * the text is not in that form. Explicit on purpose: Date.parse differs between browsers.
 */
export function parseNotionDate(value: string): number | undefined {
  const m = NOTION_DATE.exec(value.trim());
  if (!m) return undefined;
  const month = MONTHS.indexOf((m[1] as string).toLowerCase());
  const day = Number(m[2]);
  const year = Number(m[3]);
  let hour = 0;
  let minute = 0;
  if (m[4] !== undefined) {
    hour = Number(m[4]);
    minute = Number(m[5]);
    if (hour < 1 || hour > 12 || minute > 59) return undefined;
    hour = hour % 12;
    if ((m[6] as string).toLowerCase() === "p") hour += 12;
  }
  if (month < 0) return undefined;
  const date = new Date(year, month, day, hour, minute);
  // Reject days the month does not have (Date would roll "February 30" over into March).
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) {
    return undefined;
  }
  return date.getTime();
}

// A line of a page's property block: "Name: value".
const PROPERTY_LINE = /^[^\s:#>|*`-][^:\r\n]{0,99}:(?:[ \t]|$)/;
const CREATED_KEYS = new Set(["created", "created time"]);
const UPDATED_KEYS = new Set(["updated", "last edited time"]);

interface Dates {
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Reads Created/Updated from the property block a database page starts with (the text right
 * after its title heading) and removes those lines; other properties stay. `content` must start
 * at the block. Only that leading block is looked at, never the rest of the body.
 */
function takeDates(content: string): { content: string } & Dates {
  const block = /^(?:[^\r\n]*\S[^\r\n]*(?:\r?\n|$))+/.exec(content)?.[0];
  if (!block) return { content };
  const lines = block.split(/(?<=\n)/);
  if (!lines.every((line) => PROPERTY_LINE.test(line))) return { content };

  let created: number | undefined;
  let updated: number | undefined;
  const kept: string[] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    const key = line.slice(0, colon).trim().toLowerCase();
    const isCreated = CREATED_KEYS.has(key);
    const isUpdated = UPDATED_KEYS.has(key);
    const value = isCreated || isUpdated ? parseNotionDate(line.slice(colon + 1)) : undefined;
    if (value === undefined) {
      kept.push(line);
    } else if (isCreated) {
      created ??= value;
    } else {
      updated ??= value;
    }
  }
  if (created === undefined && updated === undefined) return { content };

  const rest = content.slice(block.length);
  let next: string;
  if (kept.length === 0) {
    next = rest.replace(/^(?:[ \t]*\r?\n)+/, "");
  } else {
    // The last kept line may have been the one without a newline before the removed ones.
    const last = kept.length - 1;
    const eol = /\r?\n$/.exec(lines[lines.length - 1] as string)?.[0] ?? "";
    kept[last] = (kept[last] as string).replace(/\r?\n$/, "") + eol;
    next = kept.join("") + rest;
  }
  // Only one of them: use it for both. Updated before created: use created for both.
  const createdAt = created ?? (updated as number);
  const updatedAt = Math.max(updated ?? createdAt, createdAt);
  return { content: next, createdAt, updatedAt };
}

const HEADING_LINE = /^#[ \t]+.*(?:\r?\n|$)/;
const BLANK_LINES = /^(?:[ \t]*\r?\n)+/;

/**
 * Fixes a note imported by an earlier version of planImport: drops the "Export-<uuid>" folder
 * from its path and moves the Created/Updated property lines after its title into
 * createdAt/updatedAt. The body is expected to start "# Title" then blank lines then the block
 * (a second heading, kept from a file whose heading differed from its name, is allowed). Pure;
 * returns the note unchanged (no dates) when there is nothing to fix.
 */
export function repairImportedNote(note: { body: string; path: string | null }): {
  body: string;
  path: string | null;
  createdAt?: number;
  updatedAt?: number;
} {
  const folders = stripWrapper(note.path === null ? [] : note.path.split("/"));
  const path = note.path === null ? null : folders.length > 0 ? folders.join("/") : null;

  let head = "";
  let rest = note.body;
  for (let i = 0; i < 2; i++) {
    const heading = HEADING_LINE.exec(rest)?.[0];
    if (!heading) break;
    const blanks = BLANK_LINES.exec(rest.slice(heading.length))?.[0] ?? "";
    head += heading + blanks;
    rest = rest.slice(heading.length + blanks.length);
    if (i === 0 && !HEADING_LINE.test(rest)) break;
  }
  if (head === "") return { body: note.body, path };
  const taken = takeDates(rest);
  if (taken.createdAt === undefined) return { body: note.body, path };
  return {
    body: head + taken.content,
    path,
    createdAt: taken.createdAt,
    updatedAt: taken.updatedAt as number,
  };
}

/** Turns the files of a Notion "Markdown & CSV" export into notes and uploads. Pure. */
export function planImport(input: Map<string, Uint8Array>): ImportPlan {
  // NFC so names read from macOS folders match the links written in the pages.
  const files = new Map<string, Uint8Array>();
  for (const [path, data] of input) files.set(path.normalize("NFC"), data);
  const paths = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const isMarkdown = (p: string) => extension(p) === "md";
  const isCsv = (p: string) => extension(p) === "csv";
  const isAllCsv = (p: string) => /_all\.csv$/i.test(p);

  const skipped: { path: string; reason: string }[] = [];
  const notePaths = [...paths.filter(isMarkdown), ...paths.filter((p) => isCsv(p) && !isAllCsv(p))];

  // Pass 1: an id for every note, so links can point at pages planned later.
  const idByPath = new Map<string, string>();
  const usedIds = new Set<string>();
  for (const path of notePaths) {
    const match = HEX_SUFFIX.exec(stemOf(path));
    const hashed = toUuid(sha256Hex(path).slice(0, 32));
    let id = match?.[1] ? toUuid(match[1]) : hashed;
    // A database's page and its CSV can share one Notion id; the later one gets a path id.
    if (usedIds.has(id)) id = hashed;
    usedIds.add(id);
    idByPath.set(path, id);
  }

  const uploads = new Map<string, PlannedFile>();
  const referenced = new Set<string>();

  const resolveTarget = (fromPath: string, rawTarget: string): string | null => {
    if (EXTERNAL.test(rawTarget)) return null;
    const hash = rawTarget.indexOf("#");
    const candidates = [safeDecode(rawTarget)];
    if (hash > 0) candidates.push(safeDecode(rawTarget.slice(0, hash)));
    for (const candidate of candidates) {
      const resolved = posix
        .normalize(posix.join(posix.dirname(fromPath), candidate))
        .normalize("NFC");
      if (resolved.startsWith("../")) continue;
      if (isAllCsv(resolved)) {
        // The database's full-view CSV is skipped; point at the note made from its plain CSV.
        const plainId = idByPath.get(`${resolved.slice(0, -8)}${resolved.slice(-4)}`);
        if (plainId) return `/n/${plainId}`;
      }
      if (!files.has(resolved)) continue;
      const noteId = idByPath.get(resolved);
      if (noteId) return `/n/${noteId}`;
      if (isCsv(resolved) || isMarkdown(resolved)) return null;
      const data = files.get(resolved) as Uint8Array;
      const key = sharedFileKey("notion", resolved, data);
      if (!uploads.has(key)) {
        uploads.set(key, { key, data, contentType: contentTypeFor(resolved) });
      }
      referenced.add(resolved);
      return `/files/${key}`;
    }
    return null;
  };

  // Pass 2: bodies.
  const notes: ImportPlan["notes"] = [];
  for (const path of notePaths) {
    const id = idByPath.get(path) as string;
    const title = stripHex(stemOf(path));
    const folders = stripWrapper(posix.dirname(path) === "." ? [] : posix.dirname(path).split("/"));
    const notePath = folders.length > 0 ? folders.map(stripHex).join("/") : null;
    const raw = text(files.get(path) as Uint8Array);

    let content: string;
    let dates: Dates = {};
    if (isMarkdown(path)) {
      content = raw;
      const newline = content.search(/\r?\n/);
      const firstLine = newline === -1 ? content : content.slice(0, newline);
      const heading = /^#[ \t]+(.*)$/.exec(firstLine);
      if (heading) {
        const afterHeading = newline === -1 ? "" : content.slice(newline).replace(BLANK_LINES, "");
        const taken = takeDates(afterHeading);
        if (heading[1]?.trim() === title) {
          content = taken.content;
        } else if (taken.createdAt !== undefined) {
          content = `${firstLine}\n\n${taken.content}`;
        }
        if (taken.createdAt !== undefined) {
          dates = { createdAt: taken.createdAt, updatedAt: taken.updatedAt as number };
        }
      }
      content = content.replace(LINK, (whole, target: string, linkTitle: string | undefined) => {
        const rewritten = resolveTarget(path, target);
        return rewritten ? `](${rewritten}${linkTitle ?? ""})` : whole;
      });
    } else {
      content = csvToTable(raw);
    }
    notes.push({ id, body: `# ${title}\n\n${content}`, path: notePath, sourceRef: id, ...dates });
  }

  for (const path of paths) {
    if (isAllCsv(path)) {
      skipped.push({ path, reason: "duplicate of the database CSV (_all.csv)" });
    } else if (!idByPath.has(path) && !referenced.has(path)) {
      skipped.push({ path, reason: "not referenced by any page" });
    }
  }

  return { notes, files: [...uploads.values()], skipped };
}
