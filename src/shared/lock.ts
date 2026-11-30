// Shared lock constants, types, AAD builders and pure payload validators.
// No Node-only or browser-only APIs: used by server, web app, and export scripts.

export const MAX_LOCKED_PLAINTEXT_BYTES = Math.floor(1.5 * 1024 * 1024);
// Base64 of (plaintext + 16-byte GCM tag) plus JSON overhead; fits inside MAX_JSON_BYTES (2.5 MiB).
export const MAX_LOCKED_ENVELOPE_BYTES =
  Math.ceil(((MAX_LOCKED_PLAINTEXT_BYTES + 16) * 4) / 3) + 512;
export const MAX_WRAPPED_PAYLOAD_BYTES = 4096;
export const MIN_PBKDF2_ITERATIONS = 600_000;
export const MIN_SALT_BYTES = 16;
export const MIN_LOCK_PASSWORD_LEN = 10;

export const LOCKED_NOTES_README_NAME = "LOCKED-NOTES.txt";
export const LOCK_WRAPS_FILE_NAME = "lock-wraps.json";

export const LOCKED_NOTES_README_TEXT = [
  "Locked notes in this export",
  "===========================",
  "",
  "Files ending in .locked.json are end-to-end encrypted locked notes from Apunte.",
  "Their titles are visible in the file name and JSON metadata, while their bodies",
  "are encrypted with your account's lock key (AES-256-GCM).",
  "",
  "To open them:",
  "- Sign in to Apunte and unlock your locked notes, or export from Settings while",
  '  unlocked with "Include locked notes as plain text" checked.',
  "- Browser and session exports also include lock-wraps.json (your encrypted",
  "  password and recovery key wraps) alongside the .locked.json files so this",
  "  backup can be decrypted offline with your lock password or recovery code",
  "  even without Apunte.",
  "- Exports made with an API token or the command-line script omit lock-wraps.json",
  "  for safety; use Settings -> Download all notes in the browser for a",
  "  self-contained offline backup.",
  "",
].join("\n");

export type LockWrapKind = "passkey" | "password" | "recovery";

export interface LockEnvelope {
  v: 1;
  kid: string;
  iv: string;
  ct: string;
}

export interface WrappedKeyPayload {
  iv: string;
  ct: string;
}

export interface LockWrap {
  id: string;
  userId: string;
  kid: string;
  kind: LockWrapKind;
  credentialId: string | null;
  salt: string;
  params: Record<string, unknown> | null;
  wrapped: string;
  createdAt: number;
}

export type PublicLockWrap = Omit<LockWrap, "userId">;

export interface LockStateResponse {
  userId: string;
  kid: string | null;
  wraps: PublicLockWrap[];
  lockedCount: number;
}

export interface ExportedLockedNote {
  v: 1;
  id: string;
  userId: string;
  title: string;
  path: string | null;
  createdAt: number;
  updatedAt: number;
  envelope: LockEnvelope;
}

export interface ExportedLockWraps {
  v: 1;
  userId: string;
  kid: string;
  wraps: PublicLockWrap[];
}

export function noteAad(userId: string, noteId: string, kid: string): string {
  return `apunte-note-v1|${userId}|${noteId}|${kid}`;
}

export function wrapAad(
  userId: string,
  kind: LockWrapKind,
  credentialId: string | null,
  kid: string,
): string {
  return `apunte-wrap-v1|${userId}|${kind}|${credentialId ?? ""}|${kid}`;
}

const B64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** Decodes standard or URL-safe base64 and returns its byte length, or -1 if malformed. */
export function base64ByteLength(s: string): number {
  if (!s || !B64_RE.test(s)) return -1;
  const mod = s.length % 4;
  if (mod === 1) return -1;
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + (mod === 0 ? "" : "=".repeat(4 - mod));
  const padding = padded.endsWith("==") ? 2 : padded.endsWith("=") ? 1 : 0;
  return (padded.length / 4) * 3 - padding;
}

export function isValidKid(kid: unknown): kid is string {
  return typeof kid === "string" && kid.length >= 8 && kid.length <= 128 && !kid.includes("|");
}

export function isValidWrapKind(kind: unknown): kind is LockWrapKind {
  return kind === "passkey" || kind === "password" || kind === "recovery";
}

/** Validates an envelope object `{ v: 1, kid, iv, ct }`. */
export function parseEnvelope(raw: unknown): LockEnvelope | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 4) return null;
  if (obj.v !== 1) return null;
  if (!isValidKid(obj.kid)) return null;
  if (typeof obj.iv !== "string" || base64ByteLength(obj.iv) !== 12) return null;
  // Minimum AES-GCM ciphertext is 16 bytes (tag for empty plaintext).
  if (typeof obj.ct !== "string" || base64ByteLength(obj.ct) < 16) return null;
  return { v: 1, kid: obj.kid, iv: obj.iv, ct: obj.ct };
}

/** Validates a serialized JSON envelope string (size, shape, and optional expected kid). */
export function validateEnvelopeJson(json: string, expectedKid?: string): LockEnvelope | null {
  if (typeof json !== "string") return null;
  if (new TextEncoder().encode(json).byteLength > MAX_LOCKED_ENVELOPE_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const env = parseEnvelope(parsed);
  if (!env) return null;
  if (expectedKid !== undefined && env.kid !== expectedKid) return null;
  return env;
}

/** Validates a serialized `{ iv, ct }` AES-GCM wrapped LK payload. */
export function parseWrappedPayload(raw: string): WrappedKeyPayload | null {
  if (typeof raw !== "string") return null;
  if (new TextEncoder().encode(raw).byteLength > MAX_WRAPPED_PAYLOAD_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (Object.keys(obj).length !== 2) return null;
  if (typeof obj.iv !== "string" || base64ByteLength(obj.iv) !== 12) return null;
  if (typeof obj.ct !== "string" || base64ByteLength(obj.ct) < 16) return null;
  return { iv: obj.iv, ct: obj.ct };
}

const ATTACHMENT_LINK_RE = /\]\(\/files\/([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"]*")?\)/;

/** True when the note Markdown body references at least one uploaded `/files/...` attachment. */
export function hasAttachmentLinks(body: string): boolean {
  return ATTACHMENT_LINK_RE.test(body);
}
