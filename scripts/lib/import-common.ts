import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { unzipSync } from "fflate";
import type { ApiClient } from "./client";

// Shared pieces for the import scripts (Evernote, Google Keep, ...): hashing and ids, safe file
// keys, reading an export from disk, sending a plan to the API, and argument parsing.

export interface PlannedNote {
  id: string;
  body: string;
  path: string | null;
  sourceRef: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface PlannedFile {
  key: string;
  data: Uint8Array;
  contentType: string;
}

export interface SkippedEntry {
  path: string;
  reason: string;
}

export interface ImportPlan {
  notes: PlannedNote[];
  files: PlannedFile[];
  skipped: SkippedEntry[];
}

export interface ImportOptions {
  source: string;
  client: ApiClient;
  force?: boolean;
  dryRun?: boolean;
  log?: (msg: string) => void;
}

export interface ImportResult {
  importedNotes: number;
  importedFiles: number;
  skipped: number;
  failed: string[];
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function md5Hex(data: string | Uint8Array): string {
  return createHash("md5").update(data).digest("hex");
}

/** Formats 32 hex digits as a lowercase 8-4-4-4-12 UUID. */
export function toUuid(hex32: string): string {
  const h = hex32.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The same namespace and key always give the same id, so re-running an import is idempotent. */
export function stableUuid(namespace: string, key: string): string {
  return toUuid(sha256Hex(`${namespace}:${key}`).slice(0, 32));
}

/** Lowercase extension after the last dot; "" when there is none or the name starts with it. */
export function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Posix basename without its extension. */
export function stemOf(path: string): string {
  const base = posix.basename(path);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/** A file name that is always a valid file key segment (`[A-Za-z0-9._-]+`, never "." or ".."). */
export function safeFileName(name: string): string {
  const safe = posix
    .basename(name.replace(/\\/g, "/"))
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(-100);
  return safe === "" || safe === "." || safe === ".." ? "file" : safe;
}

/** `<prefix>/<content hash>/<safe name>`: identical bytes share a key across runs. */
export function fileKey(prefix: string, name: string, data: Uint8Array): string {
  return `${prefix}/${sha256Hex(data).slice(0, 16)}/${safeFileName(name)}`;
}

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  ico: "image/x-icon",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  zip: "application/zip",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  avi: "video/x-msvideo",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  aac: "audio/aac",
  "3gp": "audio/3gpp",
  amr: "audio/amr",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function contentTypeFor(name: string, fallback?: string): string {
  return CONTENT_TYPES[extension(name)] ?? (fallback ? fallback : "application/octet-stream");
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/pjpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/heic": "heic",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/html": "html",
  "application/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "application/zip": "zip",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-msvideo": "avi",
  "video/3gpp": "3gp",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/ogg": "ogg",
  "audio/aac": "aac",
  "audio/3gpp": "3gp",
  "audio/amr": "amr",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};

/** File extension (no dot) for a MIME type, ignoring parameters; "bin" when unknown. */
export function extensionForMime(mime: string): string {
  const base = mime.replace(/;.*$/s, "").trim().toLowerCase();
  return MIME_EXTENSIONS[base] ?? "bin";
}

const decoder = new TextDecoder();

/** UTF-8 decode, dropping a leading byte order mark. */
export function decodeUtf8(data: Uint8Array): string {
  const text = decoder.decode(data);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

const MAX_ZIP_DEPTH = 5;

function isJunk(path: string): boolean {
  const parts = path.split("/");
  return parts.includes("__MACOSX") || parts[parts.length - 1] === ".DS_Store";
}

interface ReadState {
  out: Map<string, Uint8Array>;
  unpackInnerZips: boolean;
}

function addEntry(state: ReadState, path: string, data: Uint8Array, depth: number): void {
  const clean = posix.normalize(path.replace(/\\/g, "/")).replace(/^\/+/, "");
  if (clean === "." || clean === ".." || clean.startsWith("../") || isJunk(clean)) return;
  if (state.unpackInnerZips && /\.zip$/i.test(clean) && depth < MAX_ZIP_DEPTH) {
    const parent = posix.dirname(clean);
    try {
      addZip(state, parent === "." ? "" : `${parent}/`, data, depth + 1);
      return;
    } catch {
      // Not a readable zip: keep it as an ordinary file.
    }
  }
  state.out.set(clean, data);
}

function addZip(state: ReadState, prefix: string, zip: Uint8Array, depth: number): void {
  // Unzip everything first so a corrupt archive adds nothing.
  const entries = unzipSync(zip);
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/") || name.endsWith("\\")) continue;
    addEntry(state, prefix + name, data, depth);
  }
}

async function addDir(state: ReadState, dir: string, prefix: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__MACOSX") await addDir(state, full, `${prefix}${entry.name}/`);
    } else if (entry.isFile()) {
      addEntry(state, prefix + entry.name, new Uint8Array(await readFile(full)), 0);
    }
  }
}

/**
 * Reads an export into relative path -> bytes. A folder is read recursively, a .zip is unpacked,
 * and any other file (.enex, .json, ...) comes back as a single entry under its base name.
 * Inner .zip files are unpacked in place unless `unpackInnerZips` is false.
 */
export async function readExportSource(
  sourcePath: string,
  opts?: { unpackInnerZips?: boolean },
): Promise<Map<string, Uint8Array>> {
  const state: ReadState = { out: new Map(), unpackInnerZips: opts?.unpackInnerZips ?? true };
  const info = await stat(sourcePath);
  if (info.isDirectory()) {
    await addDir(state, sourcePath, "");
  } else if (/\.zip$/i.test(sourcePath)) {
    addZip(state, "", new Uint8Array(await readFile(sourcePath)), 0);
  } else {
    const name = posix.basename(sourcePath.replace(/\\/g, "/"));
    state.out.set(name, new Uint8Array(await readFile(sourcePath)));
  }
  return state.out;
}

const BATCH = 10;

async function inBatches<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH) {
    await Promise.all(items.slice(i, i + BATCH).map(run));
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function noteLabel(note: PlannedNote): string {
  const title = note.body.split("\n", 1)[0]?.replace(/^# /, "") ?? "";
  return `${note.path ? `${note.path}/` : ""}${title} (${note.id})`;
}

/** Uploads a plan: files first (so notes never link to missing files), then notes. */
export async function executeImportPlan(
  plan: ImportPlan,
  opts: {
    sourceName: string;
    client: ApiClient;
    force?: boolean;
    dryRun?: boolean;
    log?: (msg: string) => void;
  },
): Promise<ImportResult> {
  const log = opts.log ?? ((msg: string) => console.log(msg));
  const result: ImportResult = { importedNotes: 0, importedFiles: 0, skipped: 0, failed: [] };

  for (const entry of plan.skipped) log(`Not imported: ${entry.path} (${entry.reason})`);

  if (opts.dryRun) {
    for (const file of plan.files) log(`Would upload file ${file.key}`);
    for (const note of plan.notes) log(`Would import note ${noteLabel(note)}`);
    log(`Dry run: would import ${plan.notes.length} notes, ${plan.files.length} files.`);
    return result;
  }

  await inBatches(plan.files, async (file) => {
    try {
      await opts.client.putFile(file.key, file.data, file.contentType);
      result.importedFiles++;
    } catch (error) {
      result.failed.push(`${file.key}: ${errorText(error)}`);
    }
  });

  await inBatches(plan.notes, async (note) => {
    try {
      const outcome = await opts.client.putNote(
        note.id,
        {
          body: note.body,
          version: 0,
          path: note.path,
          source: opts.sourceName,
          sourceRef: note.sourceRef,
          ...(note.createdAt !== undefined ? { createdAt: note.createdAt } : {}),
          ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {}),
        },
        opts.force,
      );
      if (outcome === "exists") result.skipped++;
      else result.importedNotes++;
    } catch (error) {
      result.failed.push(`${noteLabel(note)}: ${errorText(error)}`);
    }
  });

  log(
    `Imported ${result.importedNotes} notes, ${result.importedFiles} files. ` +
      `Skipped ${result.skipped} (already there). Failed ${result.failed.length}.`,
  );
  for (const failure of result.failed) log(failure);
  return result;
}

export type ParsedImportArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "ok";
      source: string;
      url: string;
      token: string;
      force: boolean;
      dryRun: boolean;
      /** Every flag in `extraBoolFlags`, keyed exactly as listed (e.g. "--include-trashed"). */
      flags: Record<string, boolean>;
    };

/**
 * Parses `<source> [--url <base>] [--token <token>] [--force] [--dry-run] [extra flags]`.
 * `--url` and `--token` fall back to APUNTE_URL and APUNTE_TOKEN; both are needed unless
 * `--dry-run` is given. `--url=<base>` and `--token=<token>` work too.
 */
export function parseImportArgs(
  argv: string[],
  usage: string,
  extraBoolFlags: readonly string[] = [],
): ParsedImportArgs {
  let source: string | undefined;
  let url = process.env.APUNTE_URL || undefined;
  let token = process.env.APUNTE_TOKEN || undefined;
  let force = false;
  let dryRun = false;
  const flags: Record<string, boolean> = {};
  for (const flag of extraBoolFlags) flags[flag] = false;
  const error = (problem: string): ParsedImportArgs => ({
    kind: "error",
    message: `${problem}\n${usage}`,
  });

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name === "--url" || name === "--token") {
      let value: string | undefined;
      if (eq !== -1) value = arg.slice(eq + 1);
      else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          value = next;
          i++;
        }
      }
      if (!value) return error(`Missing value for ${name}`);
      if (name === "--url") url = value;
      else token = value;
    } else if (arg === "--force") force = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") return { kind: "help" };
    else if (Object.hasOwn(flags, arg)) flags[arg] = true;
    else if (arg.startsWith("-") || source !== undefined) {
      return error(`Unexpected argument: ${arg}`);
    } else source = arg;
  }

  if (!source) return error("Missing <source>");
  if (!dryRun && !url) return error("Missing --url (or APUNTE_URL)");
  if (!dryRun && !token) return error("Missing --token (or APUNTE_TOKEN)");
  return {
    kind: "ok",
    source,
    url: url ?? "http://localhost",
    token: token ?? "",
    force,
    dryRun,
    flags,
  };
}
