import {
  MAX_LOCKED_PLAINTEXT_BYTES,
  MIN_PBKDF2_ITERATIONS,
  MIN_SALT_BYTES,
  noteAad,
  type PublicLockWrap,
  parseWrappedPayload,
  validateEnvelopeJson,
  wrapAad,
} from "../shared/lock.js";

// Lazy-loaded client-side WebCrypto module for Locked Notes. Zero external dependencies.

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RECOVERY_CODE_BYTES = 20;
const RECOVERY_CODE_CHARS = 32;
const LOCK_KEY_BYTES = 32;
const IV_BYTES = 12;
const KID_BYTES = 16;
const PASSWORD_SALT_BYTES = 16;
const HKDF_SALT_BYTES = 32;

const enc = new TextEncoder();
const dec = new TextDecoder();

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

function toBuf(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
}

/** Encodes bytes to standard base64, chunked to avoid call-stack limits on large notes. */
export function toBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

/** Decodes standard base64 into bytes. */
export function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Encodes bytes to unpadded base64url. */
export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes standard or URL-safe base64 (padded or unpadded) into bytes. */
export function fromBase64Url(b64url: string): Uint8Array {
  const mod = b64url.length % 4;
  if (mod === 1) throw new Error("Invalid base64url string");
  const normalized =
    b64url.replace(/-/g, "+").replace(/_/g, "/") + (mod === 0 ? "" : "=".repeat(4 - mod));
  return fromBase64(normalized);
}

/** Generates a 160-bit Crockford base32 recovery code formatted as 8 groups of 4. */
export function generateRecoveryCode(): string {
  const bytes = randomBytes(RECOVERY_CODE_BYTES);
  let chars = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      chars += CROCKFORD_ALPHABET[(value >>> bits) & 31];
    }
  }
  const groups: string[] = [];
  for (let i = 0; i < RECOVERY_CODE_CHARS; i += 4) {
    groups.push(chars.slice(i, i + 4));
  }
  return groups.join("-");
}

/**
 * Normalizes and decodes a 160-bit Crockford base32 recovery code to its exact 20 bytes.
 * Ignores whitespace/hyphens, uppercases, and maps O->0, I/L->1. Returns null if invalid.
 */
export function normalizeRecoveryCode(input: string): Uint8Array | null {
  const cleaned = input
    .replace(/[\s-]+/g, "")
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (cleaned.length !== RECOVERY_CODE_CHARS) return null;

  const out = new Uint8Array(RECOVERY_CODE_BYTES);
  let bits = 0;
  let value = 0;
  let idx = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === undefined) return null;
    const digit = CROCKFORD_ALPHABET.indexOf(ch);
    if (digit < 0) return null;
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[idx++] = (value >>> bits) & 0xff;
    }
  }
  if (idx !== RECOVERY_CODE_BYTES || bits !== 0) return null;
  return out;
}

/** Returns the 8th (last) 4-character group of a recovery code, uppercased. */
export function lastRecoveryGroup(code: string): string {
  const cleaned = code.replace(/[\s-]+/g, "").toUpperCase();
  return cleaned.slice(-4);
}

/** Generates a random 32-byte PRF evaluation salt for a passkey wrap. */
export function generatePrfSalt(): Uint8Array {
  return randomBytes(HKDF_SALT_BYTES);
}

/** Imports a raw 256-bit lock key as a non-extractable AES-GCM CryptoKey. */
export async function importNonExtractableLockKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.byteLength !== LOCK_KEY_BYTES) {
    throw new Error("Invalid lock key length");
  }
  return crypto.subtle.importKey("raw", toBuf(raw), { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Generates a new account lock key (raw bytes + non-extractable CryptoKey + 128-bit kid). */
export async function generateLockKey(): Promise<{
  raw: Uint8Array;
  key: CryptoKey;
  kid: string;
}> {
  const raw = randomBytes(LOCK_KEY_BYTES);
  const key = await importNonExtractableLockKey(raw);
  const kid = toBase64Url(randomBytes(KID_BYTES));
  return { raw, key, kid };
}

/** Exports raw bytes from a temporarily extractable lock key (throws on non-extractable keys). */
export async function exportRawLockKey(extractableKey: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey("raw", extractableKey));
}

/** Derives an AES-GCM-256 wrap key from a lock password via PBKDF2-SHA256. */
export async function derivePasswordWrapKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be at least ${MIN_PBKDF2_ITERATIONS}`);
  }
  if (salt.byteLength < MIN_SALT_BYTES) {
    throw new Error(`Salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: toBuf(salt), iterations, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Derives an AES-GCM-256 wrap key from 20-byte recovery code material via HKDF-SHA256. */
export async function deriveRecoveryWrapKey(
  codeBytes: Uint8Array,
  salt: Uint8Array,
): Promise<CryptoKey> {
  if (salt.byteLength < MIN_SALT_BYTES) {
    throw new Error(`Salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  if (codeBytes.byteLength !== RECOVERY_CODE_BYTES) {
    throw new Error("Invalid recovery code length");
  }
  const keyMaterial = await crypto.subtle.importKey("raw", toBuf(codeBytes), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toBuf(salt),
      info: enc.encode("apunte-lock-v1-recovery"),
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Derives an AES-GCM-256 wrap key from WebAuthn PRF output via HKDF-SHA256. */
export async function derivePasskeyWrapKey(
  prfOutput: Uint8Array,
  salt: Uint8Array,
): Promise<CryptoKey> {
  if (salt.byteLength < MIN_SALT_BYTES) {
    throw new Error(`Salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  if (prfOutput.byteLength === 0) {
    throw new Error("Empty PRF output");
  }
  const keyMaterial = await crypto.subtle.importKey("raw", toBuf(prfOutput), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toBuf(salt),
      info: enc.encode("apunte-lock-v1-passkey"),
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Wraps raw 32-byte LK with AES-GCM and AAD, returning serialized `{ iv, ct }` JSON. */
export async function wrapRawLockKey(
  rawLk: Uint8Array,
  wrapKey: CryptoKey,
  aad: string,
): Promise<string> {
  if (rawLk.byteLength !== LOCK_KEY_BYTES) {
    throw new Error("Invalid lock key length");
  }
  const iv = randomBytes(IV_BYTES);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toBuf(iv), additionalData: enc.encode(aad) },
      wrapKey,
      toBuf(rawLk),
    ),
  );
  return JSON.stringify({ iv: toBase64(iv), ct: toBase64(ct) });
}

/** Unwraps serialized `{ iv, ct }` JSON into an AES-GCM CryptoKey (non-extractable by default). */
export async function unwrapLockKey(
  wrappedJson: string,
  wrapKey: CryptoKey,
  aad: string,
  opts?: { extractable?: boolean },
): Promise<CryptoKey> {
  const payload = parseWrappedPayload(wrappedJson);
  if (!payload) {
    throw new Error("Invalid wrapped key payload");
  }
  const iv = fromBase64Url(payload.iv);
  const ct = fromBase64Url(payload.ct);
  const raw = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toBuf(iv), additionalData: enc.encode(aad) },
      wrapKey,
      toBuf(ct),
    ),
  );
  try {
    if (raw.byteLength !== LOCK_KEY_BYTES) {
      throw new Error("Invalid unwrapped lock key length");
    }
    return await crypto.subtle.importKey(
      "raw",
      toBuf(raw),
      { name: "AES-GCM", length: 256 },
      opts?.extractable ?? false,
      ["encrypt", "decrypt"],
    );
  } finally {
    raw.fill(0);
  }
}

export async function createPasswordWrap(args: {
  rawLk: Uint8Array;
  userId: string;
  kid: string;
  password: string;
}): Promise<{
  id: string;
  kind: "password";
  credentialId: null;
  salt: string;
  params: { kdf: "pbkdf2-sha256"; iterations: number };
  wrapped: string;
}> {
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const iterations = MIN_PBKDF2_ITERATIONS;
  const wrapKey = await derivePasswordWrapKey(args.password, salt, iterations);
  const aad = wrapAad(args.userId, "password", null, args.kid);
  const wrapped = await wrapRawLockKey(args.rawLk, wrapKey, aad);
  return {
    id: crypto.randomUUID(),
    kind: "password",
    credentialId: null,
    salt: toBase64(salt),
    params: { kdf: "pbkdf2-sha256", iterations },
    wrapped,
  };
}

export async function createRecoveryWrap(args: {
  rawLk: Uint8Array;
  userId: string;
  kid: string;
  code: string;
}): Promise<{
  id: string;
  kind: "recovery";
  credentialId: null;
  salt: string;
  params: null;
  wrapped: string;
}> {
  const codeBytes = normalizeRecoveryCode(args.code);
  if (!codeBytes) {
    throw new Error("Invalid recovery code");
  }
  const salt = randomBytes(HKDF_SALT_BYTES);
  let wrapKey: CryptoKey;
  try {
    wrapKey = await deriveRecoveryWrapKey(codeBytes, salt);
  } finally {
    codeBytes.fill(0);
  }
  const aad = wrapAad(args.userId, "recovery", null, args.kid);
  const wrapped = await wrapRawLockKey(args.rawLk, wrapKey, aad);
  return {
    id: crypto.randomUUID(),
    kind: "recovery",
    credentialId: null,
    salt: toBase64(salt),
    params: null,
    wrapped,
  };
}

export async function createPasskeyWrap(args: {
  rawLk: Uint8Array;
  userId: string;
  kid: string;
  credentialId: string;
  salt: Uint8Array;
  prfOutput: Uint8Array;
}): Promise<{
  id: string;
  kind: "passkey";
  credentialId: string;
  salt: string;
  params: null;
  wrapped: string;
}> {
  if (!args.credentialId) {
    throw new Error("Missing passkey credentialId");
  }
  const wrapKey = await derivePasskeyWrapKey(args.prfOutput, args.salt);
  const aad = wrapAad(args.userId, "passkey", args.credentialId, args.kid);
  const wrapped = await wrapRawLockKey(args.rawLk, wrapKey, aad);
  return {
    id: crypto.randomUUID(),
    kind: "passkey",
    credentialId: args.credentialId,
    salt: toBase64(args.salt),
    params: null,
    wrapped,
  };
}

export async function unwrapWithPassword(
  wrap: PublicLockWrap,
  userId: string,
  password: string,
  opts?: { extractable?: boolean },
): Promise<CryptoKey> {
  if (wrap.kind !== "password") {
    throw new Error("Expected a password wrap");
  }
  const kdf = wrap.params?.kdf;
  const iterations = wrap.params?.iterations;
  if (
    kdf !== "pbkdf2-sha256" ||
    typeof iterations !== "number" ||
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS
  ) {
    throw new Error("Unsupported or weak password KDF parameters");
  }
  const salt = fromBase64Url(wrap.salt);
  if (salt.byteLength < MIN_SALT_BYTES) {
    throw new Error(`Salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  const wrapKey = await derivePasswordWrapKey(password, salt, iterations);
  const aad = wrapAad(userId, "password", null, wrap.kid);
  return unwrapLockKey(wrap.wrapped, wrapKey, aad, opts);
}

export async function unwrapWithRecovery(
  wrap: PublicLockWrap,
  userId: string,
  code: string,
  opts?: { extractable?: boolean },
): Promise<CryptoKey> {
  if (wrap.kind !== "recovery") {
    throw new Error("Expected a recovery wrap");
  }
  const codeBytes = normalizeRecoveryCode(code);
  if (!codeBytes) {
    throw new Error("Invalid recovery code");
  }
  const salt = fromBase64Url(wrap.salt);
  if (salt.byteLength < MIN_SALT_BYTES) {
    codeBytes.fill(0);
    throw new Error(`Salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  let wrapKey: CryptoKey;
  try {
    wrapKey = await deriveRecoveryWrapKey(codeBytes, salt);
  } finally {
    codeBytes.fill(0);
  }
  const aad = wrapAad(userId, "recovery", null, wrap.kid);
  return unwrapLockKey(wrap.wrapped, wrapKey, aad, opts);
}

export async function unwrapWithPasskey(
  wrap: PublicLockWrap,
  userId: string,
  prfOutput: Uint8Array,
  opts?: { extractable?: boolean },
): Promise<CryptoKey> {
  if (wrap.kind !== "passkey" || !wrap.credentialId) {
    throw new Error("Expected a passkey wrap");
  }
  const salt = fromBase64Url(wrap.salt);
  if (salt.byteLength < MIN_SALT_BYTES) {
    throw new Error(`Salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  const wrapKey = await derivePasskeyWrapKey(prfOutput, salt);
  const aad = wrapAad(userId, "passkey", wrap.credentialId, wrap.kid);
  return unwrapLockKey(wrap.wrapped, wrapKey, aad, opts);
}

/** Encrypts a note's full Markdown body under LK with AAD binding (userId, noteId, kid). */
export async function encryptNoteBody(
  lk: CryptoKey,
  plaintext: string,
  userId: string,
  noteId: string,
  kid: string,
): Promise<string> {
  const plainBytes = enc.encode(plaintext);
  if (plainBytes.byteLength > MAX_LOCKED_PLAINTEXT_BYTES) {
    throw new Error("too_large");
  }
  const iv = randomBytes(IV_BYTES);
  const aad = noteAad(userId, noteId, kid);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toBuf(iv), additionalData: enc.encode(aad) },
      lk,
      toBuf(plainBytes),
    ),
  );
  return JSON.stringify({ v: 1, kid, iv: toBase64(iv), ct: toBase64(ct) });
}

/** Decrypts a validated lock envelope JSON string under LK with AAD binding (userId, noteId, kid). */
export async function decryptNoteBody(
  lk: CryptoKey,
  envelopeJson: string,
  userId: string,
  noteId: string,
): Promise<string> {
  const env = validateEnvelopeJson(envelopeJson);
  if (!env) {
    throw new Error("Invalid lock envelope");
  }
  const iv = fromBase64Url(env.iv);
  const ct = fromBase64Url(env.ct);
  const aad = noteAad(userId, noteId, env.kid);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toBuf(iv), additionalData: enc.encode(aad) },
    lk,
    toBuf(ct),
  );
  return dec.decode(plain);
}

interface PrfExtensionOutput {
  prf?: {
    results?: {
      first?: BufferSource;
    };
  };
}

/**
 * Evaluates WebAuthn PRF for any of the given passkey credentials (with userVerification: "required").
 * Returns `{ credentialId, prfOutput }`, or `null` if PRF is unavailable or returns no output.
 */
export async function evaluatePasskeyPrf(
  saltsByCred: Record<string, Uint8Array>,
): Promise<{ credentialId: string; prfOutput: Uint8Array } | null> {
  if (typeof navigator === "undefined" || !navigator.credentials?.get) {
    return null;
  }
  const credIds = Object.keys(saltsByCred);
  if (credIds.length === 0) return null;

  const allowCredentials: PublicKeyCredentialDescriptor[] = [];
  const evalByCredential: Record<string, { first: Uint8Array<ArrayBuffer> }> = {};
  for (const id of credIds) {
    const salt = saltsByCred[id];
    if (!salt) continue;
    allowCredentials.push({ type: "public-key", id: toBuf(fromBase64Url(id)) });
    evalByCredential[id] = { first: toBuf(salt) };
  }
  if (allowCredentials.length === 0) return null;

  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: toBuf(randomBytes(32)),
    allowCredentials,
    userVerification: "required",
    extensions: {
      prf: { evalByCredential },
    } as AuthenticationExtensionsClientInputs,
  };

  const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (!cred || typeof cred.getClientExtensionResults !== "function") {
    return null;
  }
  const ext = cred.getClientExtensionResults() as PrfExtensionOutput | undefined;
  const first = ext?.prf?.results?.first;
  if (!first) return null;

  const prfOutput =
    first instanceof ArrayBuffer
      ? new Uint8Array(first)
      : ArrayBuffer.isView(first)
        ? new Uint8Array(first.buffer, first.byteOffset, first.byteLength)
        : null;
  if (!prfOutput || prfOutput.byteLength === 0) return null;

  const credentialId = cred.id || (cred.rawId ? toBase64Url(new Uint8Array(cred.rawId)) : "");
  if (!credentialId) return null;

  return { credentialId, prfOutput };
}
