import { applyD1Migrations, env, reset } from "cloudflare:test";
import type { Hono } from "hono";
import { createApp } from "../../src/server/app.js";
import { hashToken, newToken } from "../../src/server/auth/tokens.js";
import { D1NoteStore } from "../../src/server/store/d1-note-store.js";
import { R2FileStore } from "../../src/server/store/r2-file-store.js";
import type { Deps, Principal } from "../../src/server/types.js";

export async function freshDb(): Promise<D1Database> {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  return env.DB;
}

export async function testApp(opts?: { setupCode?: string | null; now?: () => number }): Promise<{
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
  const userId = await notes.ensureOwner(now);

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
    hosted: null,
  };

  const app = createApp(deps);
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
