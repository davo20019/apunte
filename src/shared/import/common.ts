import { unzipSync } from "fflate";
import { md5Hex, sha256Hex } from "./hash";
import { posix } from "./path";

// Pieces shared by the importers (Notion, Evernote, Google Keep) in the command-line scripts and
// the web app: plan types, deterministic ids, safe file keys, content types and reading zips.
// No Node-only APIs here: this runs in the browser too.

export { md5Hex, sha256Hex };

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

export interface ReadState {
  out: Map<string, Uint8Array>;
  unpackInnerZips: boolean;
}

export function addEntry(state: ReadState, path: string, data: Uint8Array, depth: number): void {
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

export function addZip(state: ReadState, prefix: string, zip: Uint8Array, depth: number): void {
  // Unzip everything first so a corrupt archive adds nothing.
  const entries = unzipSync(zip);
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/") || name.endsWith("\\")) continue;
    addEntry(state, prefix + name, data, depth);
  }
}

const B64 = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) {
  B64["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charCodeAt(i)] = i;
}
B64[45] = 62; // "-" (URL-safe)
B64[95] = 63; // "_" (URL-safe)

/** Lenient base64 decode: ignores whitespace and anything outside the alphabet, padding optional. */
export function decodeBase64(raw: string): Uint8Array {
  const out = new Uint8Array(Math.floor((raw.length * 3) / 4) + 3);
  let n = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 61) break; // "="
    const v = code < 128 ? (B64[code] as number) : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (acc >> bits) & 0xff;
    }
  }
  return out.slice(0, n);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
