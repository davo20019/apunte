import { Hono } from "hono";
import { FILE_CAP_BYTES, requireWritable } from "../account.js";
import { requireAuth, requireSession, requireWrite } from "../auth/principal.js";
import type { Deps, Principal } from "../types.js";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const KEY_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function isValidFileKey(key: string): boolean {
  if (key.length < 1 || key.length > 200) return false;
  if (!KEY_RE.test(key)) return false;
  for (const segment of key.split("/")) {
    if (segment === "." || segment === "..") return false;
  }
  return true;
}

function extractRawKey(urlStr: string, prefix: string): string | null {
  const url = new URL(urlStr);
  if (!url.pathname.startsWith(prefix)) return null;
  const raw = url.pathname.slice(prefix.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<ArrayBuffer | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

export function filesRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();

  app.get("/api/files", requireAuth(deps), async (c) => {
    const cursor = c.req.query("cursor") || null;
    const rawLimit = Number(c.req.query("limit"));
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 1000;
    const result = await deps.files.list(c.get("principal").userId, cursor, limit);
    return c.json(result);
  });

  app.put("/api/files/*", requireAuth(deps), requireWritable(deps), requireWrite, async (c) => {
    const key = extractRawKey(c.req.url, "/api/files/");
    if (!key || !isValidFileKey(key)) {
      return c.json({ error: "invalid_key" }, 400);
    }

    const { userId } = c.get("principal");
    const user = deps.hosted ? await deps.notes.getUser(userId) : null;
    let available = Infinity;
    if (user?.plan === "paid") {
      const previous = await deps.files.get(userId, key);
      if (previous) await previous.body.cancel();
      available = FILE_CAP_BYTES - user.bytesUsed + (previous?.size ?? 0);
    }
    const clHeader = c.req.header("Content-Length");
    if (clHeader !== undefined) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > available) return c.json({ error: "storage_full" }, 413);
      if (Number.isFinite(cl) && cl > MAX_FILE_BYTES) {
        return c.json({ error: "too_large" }, 413);
      }
    }

    const contentType =
      c.req.header("Content-Type")?.split(";")[0]?.trim() || "application/octet-stream";

    const bodyStream = c.req.raw.body;
    let payload: ArrayBuffer;
    if (!bodyStream) {
      payload = new ArrayBuffer(0);
    } else {
      const buf = await readStreamWithLimit(bodyStream, MAX_FILE_BYTES);
      if (buf === null) {
        return c.json({ error: "too_large" }, 413);
      }
      payload = buf;
    }

    if (payload.byteLength > available) return c.json({ error: "storage_full" }, 413);
    const { size, previousSize } = await deps.files.put(userId, key, payload, contentType);
    await deps.notes.addBytes(userId, size - previousSize);
    return c.body(null, 204);
  });

  // Agents may add files but, as with notes, only the person can delete them.
  app.delete(
    "/api/files/*",
    requireAuth(deps),
    requireWritable(deps),
    requireSession,
    async (c) => {
      const key = extractRawKey(c.req.url, "/api/files/");
      if (!key || !isValidFileKey(key)) {
        return c.json({ error: "invalid_key" }, 400);
      }
      const { userId } = c.get("principal");
      const freed = await deps.files.delete(userId, key);
      if (freed > 0) await deps.notes.addBytes(userId, -freed);
      return c.body(null, 204);
    },
  );

  app.get("/files/*", requireAuth(deps), async (c) => {
    const key = extractRawKey(c.req.url, "/files/");
    if (!key || !isValidFileKey(key)) {
      return c.json({ error: "invalid_key" }, 400);
    }
    const file = await deps.files.get(c.get("principal").userId, key);
    if (!file) {
      return c.json({ error: "not_found" }, 404);
    }

    const headers = new Headers();
    headers.set("Content-Type", file.contentType);
    headers.set("Content-Length", String(file.size));
    headers.set("Cache-Control", "private, max-age=31536000, immutable");
    // Two accounts in one browser can hold different files under the same path.
    headers.set("Vary", "Cookie");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
    const lowerType = file.contentType.toLowerCase();
    if (
      lowerType === "image/svg+xml" ||
      (!lowerType.startsWith("image/") && lowerType !== "application/pdf")
    ) {
      headers.set("Content-Disposition", "attachment");
    }
    return new Response(file.body, { status: 200, headers });
  });

  return app;
}
