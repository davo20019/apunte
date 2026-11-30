import { Hono } from "hono";
import { isMetered, requireWritable, TOKEN_LIMIT } from "../account.js";
import type { Deps, Principal, Scope } from "../types.js";
import { requireAuth, requireSession } from "./principal.js";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function hashToken(plain: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plain));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export function newToken(): { plain: string; hash: Promise<string> } {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const plain = `apt_${toBase64Url(bytes)}`;
  return { plain, hash: hashToken(plain) };
}

export function tokenRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();

  app.use("*", requireAuth(deps));
  app.post("/", requireWritable(deps));
  app.use("*", requireSession);

  app.get("/", async (c) => {
    const principal = c.get("principal");
    const tokens = await deps.notes.listTokens(principal.userId);
    return c.json(tokens);
  });

  app.post("/", async (c) => {
    const principal = c.get("principal");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    if (typeof body !== "object" || body === null) {
      return c.json({ error: "invalid_input" }, 400);
    }
    const { name, scope } = body as { name?: unknown; scope?: unknown };
    if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > 100) {
      return c.json({ error: "invalid_name" }, 400);
    }
    if (scope !== "read" && scope !== "write") {
      return c.json({ error: "invalid_scope" }, 400);
    }

    if (deps.hosted && isMetered((await deps.notes.getUser(principal.userId))?.plan)) {
      const live = (await deps.notes.listTokens(principal.userId)).filter(
        (t) => t.revokedAt === null,
      );
      if (live.length >= TOKEN_LIMIT) return c.json({ error: "token_limit" }, 403);
    }
    const now = deps.now();
    const id = crypto.randomUUID();
    const trimmedName = name.trim();
    const created = newToken();
    const hash = await created.hash;

    await deps.notes.createToken({
      id,
      userId: principal.userId,
      name: trimmedName,
      hash,
      scope: scope as Scope,
      now,
    });

    return c.json({
      token: created.plain,
      info: {
        id,
        name: trimmedName,
        scope,
        createdAt: now,
        lastUsedAt: null,
        revokedAt: null,
      },
    });
  });

  app.delete("/:id", async (c) => {
    const principal = c.get("principal");
    const id = c.req.param("id");
    const ok = await deps.notes.revokeToken(principal.userId, id, deps.now());
    if (!ok) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.body(null, 204);
  });

  return app;
}
