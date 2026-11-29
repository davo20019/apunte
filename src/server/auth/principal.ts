import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Deps, Principal } from "../types.js";
import { hashToken } from "./tokens.js";

export const SESSION_COOKIE_NAME = "apunte_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function resolveBearer(
  authHeader: string,
  deps: Deps,
): Promise<Extract<Principal, { kind: "token" }> | null> {
  if (!authHeader.startsWith("Bearer ")) return null;
  const plain = authHeader.slice("Bearer ".length).trim();
  if (!plain.startsWith("apt_")) return null;
  const hash = await hashToken(plain);
  const found = await deps.notes.findTokenByHash(hash);
  if (!found || found.revokedAt !== null) return null;
  await deps.notes.touchToken(found.id, deps.now());
  return {
    kind: "token",
    userId: found.userId,
    tokenId: found.id,
    scope: found.scope,
  };
}

export async function resolveSession(
  c: Context,
  deps: Deps,
): Promise<Extract<Principal, { kind: "session" }> | null> {
  const sessionId = getCookie(c, SESSION_COOKIE_NAME);
  if (!sessionId) return null;
  const sessionHash = await hashToken(sessionId);
  const session = await deps.notes.getSession(sessionHash, deps.now());
  if (!session) return null;
  return { kind: "session", userId: session.userId };
}

export function checkOrigin(c: Context): boolean {
  const method = c.req.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return true;
  const origin = c.req.header("Origin");
  if (!origin) return false;
  const expected = new URL(c.req.url).origin;
  return origin === expected;
}

export function requireAuth(
  deps: Deps,
): MiddlewareHandler<{ Variables: { principal: Principal } }> {
  return async (c, next) => {
    const authHeader = c.req.header("Authorization");
    if (authHeader !== undefined) {
      const principal = await resolveBearer(authHeader, deps);
      if (!principal) {
        return c.json({ error: "unauthorized" }, 401);
      }
      c.set("principal", principal);
      await next();
      return;
    }

    const sessionPrincipal = await resolveSession(c, deps);
    if (!sessionPrincipal) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!checkOrigin(c)) {
      return c.json({ error: "bad_origin" }, 403);
    }
    c.set("principal", sessionPrincipal);
    await next();
  };
}

export const requireSession: MiddlewareHandler<{ Variables: { principal: Principal } }> = async (
  c,
  next,
) => {
  const principal = c.get("principal");
  if (principal.kind !== "session") {
    return c.json({ error: "session_required" }, 403);
  }
  await next();
};

export const requireWrite: MiddlewareHandler<{ Variables: { principal: Principal } }> = async (
  c,
  next,
) => {
  const principal = c.get("principal");
  if (principal.kind === "token" && principal.scope !== "write") {
    return c.json({ error: "read_only_token" }, 403);
  }
  await next();
};
