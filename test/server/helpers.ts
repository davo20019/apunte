import { applyD1Migrations, env, reset } from "cloudflare:test";
import type { Hono } from "hono";
import { createApp } from "../../src/server/app.js";
import type { Verifier } from "../../src/server/auth/passkeys.js";
import { hashToken, newToken } from "../../src/server/auth/tokens.js";
import { D1NoteStore } from "../../src/server/store/d1-note-store.js";
import { R2FileStore } from "../../src/server/store/r2-file-store.js";
import type { Deps, HostedDeps, Principal } from "../../src/server/types.js";

export async function freshDb(): Promise<D1Database> {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  return env.DB;
}

export async function testApp(opts?: {
  setupCode?: string | null;
  verifier?: Verifier;
  now?: () => number;
  ownerEmail?: string;
  hosted?: (db: D1Database) => HostedDeps;
}): Promise<{
  app: Hono<{ Variables: { principal: Principal } }>;
  deps: Deps;
  userId: string;
  cookie: string;
  readToken: string;
  readTokenId: string;
  writeToken: string;
  writeTokenId: string;
}> {
  const db = await freshDb();
  const notes = new D1NoteStore(db);
  const nowFn = opts?.now ?? (() => Date.now());
  const now = nowFn();
  const userId = await notes.ensureOwner(now, opts?.ownerEmail);

  const sessionId = crypto.randomUUID();
  await notes.createSession(await hashToken(sessionId), userId, now + 30 * 24 * 60 * 60 * 1000);

  const read = newToken();
  const readTokenId = crypto.randomUUID();
  await notes.createToken({
    id: readTokenId,
    userId,
    name: "Test Read",
    hash: await read.hash,
    scope: "read",
    now,
  });

  const write = newToken();
  const writeTokenId = crypto.randomUUID();
  await notes.createToken({
    id: writeTokenId,
    userId,
    name: "Test Write",
    hash: await write.hash,
    scope: "write",
    now,
  });

  const deps: Deps = {
    notes,
    files: new R2FileStore(env.FILES),
    setupCode: opts?.setupCode ?? null,
    now: nowFn,
    hosted: opts?.hosted ? opts.hosted(db) : null,
  };

  const app = createApp(deps, { verifier: opts?.verifier });
  return {
    app,
    deps,
    userId,
    cookie: `apunte_session=${sessionId}`,
    readToken: read.plain,
    readTokenId,
    writeToken: write.plain,
    writeTokenId,
  };
}

// A second, paying account next to the owner, with its own session and tokens.
export async function addUser(
  deps: Deps,
): Promise<{ userId: string; cookie: string; readToken: string; writeToken: string }> {
  const now = deps.now();
  const userId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO users (id, created_at, email, plan, status, paid_until)
     VALUES (?, ?, ?, 'paid', 'active', ?)`,
  )
    .bind(userId, now, `${userId}@test.dev`, now + 100 * 365 * 24 * 60 * 60 * 1000)
    .run();

  const sessionId = crypto.randomUUID();
  await deps.notes.createSession(
    await hashToken(sessionId),
    userId,
    now + 30 * 24 * 60 * 60 * 1000,
  );

  const read = newToken();
  await deps.notes.createToken({
    id: crypto.randomUUID(),
    userId,
    name: "Second Read",
    hash: await read.hash,
    scope: "read",
    now,
  });
  const write = newToken();
  await deps.notes.createToken({
    id: crypto.randomUUID(),
    userId,
    name: "Second Write",
    hash: await write.hash,
    scope: "write",
    now,
  });

  return {
    userId,
    cookie: `apunte_session=${sessionId}`,
    readToken: read.plain,
    writeToken: write.plain,
  };
}
