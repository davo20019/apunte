import type { LockWrap, LockWrapKind } from "../../src/shared/lock.js";

// Shapes the server accepts for locked notes and wraps. The bytes are random: the server never
// decrypts anything, it only checks shape, size and the key id.

export function b64(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function newKid(): string {
  return b64(16).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function envelope(kid: string, ctBytes = 48): string {
  return JSON.stringify({ v: 1, kid, iv: b64(12), ct: b64(ctBytes) });
}

export function wrapped(): string {
  return JSON.stringify({ iv: b64(12), ct: b64(48) });
}

export const PASSWORD_PARAMS = { kdf: "pbkdf2-sha256", iterations: 600_000 };

/** A wrap as a client sends it (no userId, no createdAt). */
export function wrapBody(
  kind: LockWrapKind,
  kid: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: crypto.randomUUID(),
    kid,
    kind,
    ...(kind === "passkey" ? { credentialId: "missing" } : {}),
    salt: b64(kind === "passkey" ? 32 : 16),
    params: kind === "password" ? PASSWORD_PARAMS : null,
    wrapped: wrapped(),
    ...extra,
  };
}

export function setupBody(
  kid: string,
  passkeys: string[] = [],
): { kid: string; wraps: Record<string, unknown>[] } {
  return {
    kid,
    wraps: [
      wrapBody("password", kid),
      wrapBody("recovery", kid),
      ...passkeys.map((credentialId) => wrapBody("passkey", kid, { credentialId })),
    ],
  };
}

/** Store-level wraps for setupLock. */
export function storeWraps(
  userId: string,
  kid: string,
  now: number,
  passkeys: string[] = [],
): LockWrap[] {
  return setupBody(kid, passkeys).wraps.map((w) => ({
    id: w.id as string,
    userId,
    kid,
    kind: w.kind as LockWrapKind,
    credentialId: (w.credentialId as string | undefined) ?? null,
    salt: w.salt as string,
    params: (w.params as Record<string, unknown> | null) ?? null,
    wrapped: w.wrapped as string,
    createdAt: now,
  }));
}
