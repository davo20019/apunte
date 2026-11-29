import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { unzipSync } from "fflate";

export interface PlannedNote {
  id: string;
  body: string;
  path: string | null;
  sourceRef: string;
}

export interface PlannedFile {
  key: string;
  data: Uint8Array;
  contentType: string;
}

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

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function toUuid(hex32: string): string {
  const h = hex32.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function stripHex(name: string): string {
  return name.replace(HEX_SUFFIX, "").trim();
}

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function stemOf(path: string): string {
  const base = posix.basename(path);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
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

function fileKey(path: string, data: Uint8Array): string {
  let name = posix
    .basename(path)
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(-100);
  if (name === "" || name === "." || name === "..") name = "file";
  return `notion/${sha256Hex(data).slice(0, 16)}/${name}`;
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

/** Turns the files of a Notion "Markdown & CSV" export into notes and uploads. Pure. */
export function planImport(input: Map<string, Uint8Array>): {
  notes: PlannedNote[];
  files: PlannedFile[];
  skipped: { path: string; reason: string }[];
} {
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
      if (resolved.startsWith("../") || !files.has(resolved)) continue;
      const noteId = idByPath.get(resolved);
      if (noteId) return `/n/${noteId}`;
      if (isCsv(resolved) || isMarkdown(resolved)) return null;
      const data = files.get(resolved) as Uint8Array;
      const key = fileKey(resolved, data);
      if (!uploads.has(key)) {
        uploads.set(key, { key, data, contentType: contentTypeFor(resolved) });
      }
      referenced.add(resolved);
      return `/files/${key}`;
    }
    return null;
  };

  // Pass 2: bodies.
  const notes: PlannedNote[] = [];
  for (const path of notePaths) {
    const id = idByPath.get(path) as string;
    const title = stripHex(stemOf(path));
    const folders = posix.dirname(path) === "." ? [] : posix.dirname(path).split("/");
    const notePath = folders.length > 0 ? folders.map(stripHex).join("/") : null;
    const raw = text(files.get(path) as Uint8Array);

    let content: string;
    if (isMarkdown(path)) {
      content = raw;
      const newline = content.search(/\r?\n/);
      const firstLine = newline === -1 ? content : content.slice(0, newline);
      const heading = /^#[ \t]+(.*)$/.exec(firstLine);
      if (heading?.[1]?.trim() === title) {
        content = newline === -1 ? "" : content.slice(newline).replace(/^(?:[ \t]*\r?\n)+/, "");
      }
      content = content.replace(LINK, (whole, target: string, linkTitle: string | undefined) => {
        const rewritten = resolveTarget(path, target);
        return rewritten ? `](${rewritten}${linkTitle ?? ""})` : whole;
      });
    } else {
      content = csvToTable(raw);
    }
    notes.push({ id, body: `# ${title}\n\n${content}`, path: notePath, sourceRef: id });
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

function isJunk(path: string): boolean {
  const parts = path.split("/");
  return parts.includes("__MACOSX") || parts[parts.length - 1] === ".DS_Store";
}

const MAX_ZIP_DEPTH = 5;

function addEntry(out: Map<string, Uint8Array>, path: string, data: Uint8Array, depth = 0): void {
  const clean = posix.normalize(path.replace(/\\/g, "/")).replace(/^\/+/, "");
  if (clean === "." || clean.startsWith("../") || isJunk(clean)) return;
  if (/\.zip$/i.test(clean) && depth < MAX_ZIP_DEPTH) {
    // Notion splits big exports into inner zips; unpack them in place.
    const parent = posix.dirname(clean);
    try {
      addZip(out, parent === "." ? "" : `${parent}/`, data, depth + 1);
      return;
    } catch {
      // Not a readable zip: keep it as an ordinary file.
    }
  }
  out.set(clean, data);
}

function addZip(out: Map<string, Uint8Array>, prefix: string, zip: Uint8Array, depth = 0): void {
  const entries = unzipSync(zip);
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/") || name.endsWith("\\")) continue;
    addEntry(out, prefix + name, data, depth);
  }
}

async function addDir(out: Map<string, Uint8Array>, dir: string, prefix: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__MACOSX") await addDir(out, full, `${prefix}${entry.name}/`);
    } else if (entry.isFile()) {
      addEntry(out, prefix + entry.name, new Uint8Array(await readFile(full)));
    }
  }
}

/** Reads a Notion export (a .zip or an unpacked folder) into relative path -> bytes. */
export async function readExport(zipOrDir: string): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  const info = await stat(zipOrDir);
  if (info.isDirectory()) {
    await addDir(out, zipOrDir, "");
  } else {
    addZip(out, "", new Uint8Array(await readFile(zipOrDir)));
  }
  return out;
}
