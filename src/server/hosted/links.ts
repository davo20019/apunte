import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { hashToken } from "../auth/tokens.js";

export const CHECKOUT_COOKIE = "apunte_checkout";
export const CLAIM_COOKIE = "apunte_claim";

const cookieOptions = { httpOnly: true, secure: true, sameSite: "Lax", path: "/" } as const;

// 32 random bytes, base64url. Goes into a link or a cookie; only its hash is stored.
export function newSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// SHA-256, hex.
export function hashSecret(s: string): Promise<string> {
  return hashToken(s);
}

export function setSecretCookie(c: Context, name: string, secret: string, maxAgeSec: number): void {
  setCookie(c, name, secret, { ...cookieOptions, maxAge: maxAgeSec });
}

export function readSecretCookie(c: Context, name: string): string | null {
  return getCookie(c, name) || null;
}

export function clearSecretCookie(c: Context, name: string): void {
  setCookie(c, name, "", { ...cookieOptions, maxAge: 0 });
}

// Shared by setup, checkout and recovery.
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email) ? email : null;
}
