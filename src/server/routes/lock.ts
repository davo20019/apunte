import { Hono } from "hono";
import {
  base64ByteLength,
  isValidKid,
  type LockStateResponse,
  type LockWrap,
  MIN_PBKDF2_ITERATIONS,
  MIN_SALT_BYTES,
  parseWrappedPayload,
} from "../../shared/lock.js";
import { requireWritable } from "../account.js";
import { requireAuth, requireSession } from "../auth/principal.js";
import type { Deps, Principal } from "../types.js";

// Locked notes erased per statement by a reset; matches "Delete all" in Recently deleted.
export const LOCK_ERASE_BATCH = 500;
// Erase-then-delete-wraps rounds before a reset gives up and asks the client to retry.
const LOCK_RESET_ROUNDS = 5;

const MAX_LOCK_JSON_BYTES = 64 * 1024;
const MAX_SALT_BYTES = 256;
const MAX_PBKDF2_ITERATIONS = 100_000_000;
const MAX_PASSKEY_WRAPS = 32;
const WRAP_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{1,1024}$/;

type Body = Record<string, unknown>;

async function readJson(req: Request): Promise<Body | null> {
  const cl = Number(req.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(cl) && cl > MAX_LOCK_JSON_BYTES) return null;
  let text: string;
  try {
    text = await req.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(text).byteLength > MAX_LOCK_JSON_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Body;
  } catch {
    return null;
  }
}

function validSalt(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const n = base64ByteLength(raw);
  return n >= MIN_SALT_BYTES && n <= MAX_SALT_BYTES;
}

function validPasswordParams(raw: unknown): raw is Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const p = raw as Record<string, unknown>;
  return (
    Object.keys(p).length === 2 &&
    p.kdf === "pbkdf2-sha256" &&
    typeof p.iterations === "number" &&
    Number.isInteger(p.iterations) &&
    p.iterations >= MIN_PBKDF2_ITERATIONS &&
    p.iterations <= MAX_PBKDF2_ITERATIONS
  );
}

function optionalParams(raw: unknown): Record<string, unknown> | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (JSON.stringify(raw).length > 1024) return undefined;
  return raw as Record<string, unknown>;
}

/**
 * Validates one wrap from a request. `kind` and `kid` are what the route expects; the id,
 * salt, params and wrapped payload come from the body. Null when anything is off.
 */
function parseWrap(
  raw: unknown,
  userId: string,
  now: number,
  expect: { kind?: LockWrap["kind"]; kid?: string },
): LockWrap | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const w = raw as Body;
  const kind = expect.kind ?? w.kind;
  if (kind !== "passkey" && kind !== "password" && kind !== "recovery") return null;
  if (w.kind !== undefined && w.kind !== kind) return null;
  if (typeof w.id !== "string" || !WRAP_ID_RE.test(w.id)) return null;
  const wrapKid = w.kid === undefined ? expect.kid : w.kid;
  if (!isValidKid(wrapKid)) return null;
  if (expect.kid !== undefined && wrapKid !== expect.kid) return null;
  if (!validSalt(w.salt)) return null;
  if (typeof w.wrapped !== "string" || !parseWrappedPayload(w.wrapped)) return null;

  let params: Record<string, unknown> | null;
  if (kind === "password") {
    if (!validPasswordParams(w.params)) return null;
    params = { kdf: "pbkdf2-sha256", iterations: w.params.iterations };
  } else {
    const p = optionalParams(w.params);
    if (p === undefined) return null;
    params = p;
  }

  let credentialId: string | null = null;
  if (kind === "passkey") {
    if (typeof w.credentialId !== "string" || !CREDENTIAL_ID_RE.test(w.credentialId)) return null;
    credentialId = w.credentialId;
  } else if (w.credentialId !== undefined && w.credentialId !== null) {
    return null;
  }

  return {
    id: w.id,
    userId,
    kid: wrapKid,
    kind,
    credentialId,
    salt: w.salt,
    params,
    wrapped: w.wrapped,
    createdAt: now,
  };
}

async function lockState(deps: Deps, userId: string): Promise<LockStateResponse> {
  const [wraps, lockedCount] = await Promise.all([
    deps.notes.listLockWraps(userId),
    deps.notes.countLockedNotes(userId),
  ]);
  return {
    userId,
    kid: wraps[0]?.kid ?? null,
    wraps: wraps.map(({ userId: _owner, ...pub }) => pub),
    lockedCount,
  };
}

// Locked notes: the wrapped lock keys and a last-resort reset. Session only, same origin.
// Reading the state, managing passkey wraps and resetting stay open on an ended plan, like
// erasing Recently deleted; setting up and rotating the password or recovery code do not.
export function lockRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  app.use("*", requireAuth(deps), requireSession);

  app.get("/", async (c) => c.json(await lockState(deps, c.get("principal").userId)));

  app.post("/setup", requireWritable(deps), async (c) => {
    const userId = c.get("principal").userId;
    const body = await readJson(c.req.raw);
    if (!body || !isValidKid(body.kid) || !Array.isArray(body.wraps)) {
      return c.json({ error: "invalid_input" }, 400);
    }
    const kid = body.kid;
    const now = deps.now();
    const wraps: LockWrap[] = [];
    for (const raw of body.wraps) {
      const wrap = parseWrap(raw, userId, now, { kid });
      if (!wrap) return c.json({ error: "invalid_wrap" }, 400);
      wraps.push(wrap);
    }
    const count = (kind: LockWrap["kind"]) => wraps.filter((w) => w.kind === kind).length;
    if (count("password") !== 1 || count("recovery") !== 1) {
      return c.json({ error: "invalid_wraps" }, 400);
    }
    const passkeyWraps = wraps.filter((w) => w.kind === "passkey");
    if (passkeyWraps.length > MAX_PASSKEY_WRAPS) return c.json({ error: "invalid_wraps" }, 400);
    if (new Set(wraps.map((w) => w.id)).size !== wraps.length) {
      return c.json({ error: "invalid_wraps" }, 400);
    }
    if (new Set(passkeyWraps.map((w) => w.credentialId)).size !== passkeyWraps.length) {
      return c.json({ error: "invalid_wraps" }, 400);
    }
    if (passkeyWraps.length > 0) {
      const owned = new Set((await deps.notes.listPasskeys(userId)).map((p) => p.id));
      if (passkeyWraps.some((w) => !owned.has(w.credentialId ?? ""))) {
        return c.json({ error: "invalid_credential" }, 400);
      }
    }
    if (!(await deps.notes.setupLock(userId, wraps))) {
      return c.json({ error: "already_setup" }, 409);
    }
    return c.json(await lockState(deps, userId));
  });

  app.post("/wraps", async (c) => {
    const userId = c.get("principal").userId;
    const body = await readJson(c.req.raw);
    const wrap = body ? parseWrap(body, userId, deps.now(), { kind: "passkey" }) : null;
    if (!wrap || body?.kind !== "passkey") return c.json({ error: "invalid_wrap" }, 400);
    const result = await deps.notes.addPasskeyWrap(userId, wrap);
    if (!result.ok) {
      switch (result.reason) {
        case "not_setup":
          return c.json({ error: "not_setup" }, 404);
        case "kid_mismatch":
          return c.json({ error: "kid_mismatch" }, 409);
        case "invalid_credential":
          return c.json({ error: "invalid_credential" }, 400);
        case "exists":
          return c.json({ error: "wrap_exists" }, 409);
      }
    }
    return c.json(await lockState(deps, userId));
  });

  for (const kind of ["password", "recovery"] as const) {
    app.put(`/wraps/${kind}`, requireWritable(deps), async (c) => {
      const userId = c.get("principal").userId;
      const body = await readJson(c.req.raw);
      const wrap = body ? parseWrap(body, userId, deps.now(), { kind }) : null;
      if (!wrap) return c.json({ error: "invalid_wrap" }, 400);
      const result = await deps.notes.replaceWrap(userId, wrap);
      if (!result.ok) {
        return result.reason === "not_setup"
          ? c.json({ error: "not_setup" }, 404)
          : c.json({ error: "kid_mismatch" }, 409);
      }
      return c.json(await lockState(deps, userId));
    });
  }

  app.delete("/wraps/:id", async (c) => {
    const result = await deps.notes.deletePasskeyWrap(c.get("principal").userId, c.req.param("id"));
    if (result === "not_found") return c.json({ error: "not_found" }, 404);
    if (result === "forbidden") return c.json({ error: "last_wrap" }, 409);
    return c.body(null, 204);
  });

  // Last resort: erases every locked note (live and Recently deleted), then the wraps. In
  // that order, so a reset cut short leaves wraps for what remains and can simply run again.
  app.post("/reset", async (c) => {
    const userId = c.get("principal").userId;
    const body = await readJson(c.req.raw);
    if (body?.confirm !== "RESET") return c.json({ error: "confirm_required" }, 400);
    let deleted = 0;
    // A note locked mid-reset keeps the wraps; erase again, a few times at most.
    for (let round = 0; round < LOCK_RESET_ROUNDS; round++) {
      for (;;) {
        const n = await deps.notes.eraseLockedNotes(userId, LOCK_ERASE_BATCH);
        deleted += n;
        if (n < LOCK_ERASE_BATCH) break;
      }
      if (await deps.notes.deleteAllLockWraps(userId)) return c.json({ deleted });
    }
    return c.json({ error: "reset_busy" }, 409);
  });

  return app;
}
