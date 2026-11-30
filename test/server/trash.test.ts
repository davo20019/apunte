import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { NOTE_LIMIT } from "../../src/server/account.js";
import { PURGE_BATCH, purgeTrash } from "../../src/server/purge.js";
import { ERASE_BATCH } from "../../src/server/routes/trash.js";
import type { Note, TrashedNote } from "../../src/server/types.js";
import type { Env } from "../../src/server/worker.js";
import worker from "../../src/server/worker.js";
import { TRASH_MS } from "../../src/shared/trash.js";
import { addUser, testApp } from "./helpers.js";
import { hostedTestApp } from "./hosted-helpers.js";
import { envelope, newKid, storeWraps } from "./lock-fixtures.js";

const ORIGIN = "https://apunte.example";
const DAY = 24 * 60 * 60 * 1000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type App = Awaited<ReturnType<typeof testApp>>;

async function world() {
  const clock = { now: Date.UTC(2027, 0, 1) };
  const t = await testApp({ now: () => clock.now });
  const session = { Cookie: t.cookie, Origin: ORIGIN };
  return { ...t, clock, session };
}

async function make(t: App, n: number, opts?: { path?: string; deletedAt?: number }) {
  const now = t.deps.now();
  await t.deps.notes.saveNote(t.userId, {
    id: id(n),
    body: `# Note ${n}\nbody ${n}`,
    baseVersion: 0,
    actor: "owner",
    path: opts?.path ?? null,
    now,
  });
  if (opts?.deletedAt !== undefined) await t.deps.notes.deleteNote(t.userId, id(n), opts.deletedAt);
}

async function listTrash(t: App & { session: Record<string, string> }, cursor?: string) {
  const res = await t.app.request(
    `${ORIGIN}/api/trash${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    { headers: t.session },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { notes: TrashedNote[]; nextCursor: string | null };
}

function restore(t: App, headers: Record<string, string>, noteId: string) {
  return t.app.request(`${ORIGIN}/api/notes/${noteId}/restore`, { method: "POST", headers });
}

describe("Recently deleted: listing", () => {
  it("lists only notes deleted in the last 30 days, newest deleted first", async () => {
    const t = await world();
    const now = t.clock.now;
    await make(t, 1, { deletedAt: now - 2 * DAY, path: "Work" });
    await make(t, 2, { deletedAt: now - DAY });
    await make(t, 3, { deletedAt: now - TRASH_MS }); // exactly 30 days: gone
    await make(t, 4, { deletedAt: now - 40 * DAY });
    await make(t, 5); // live

    const { notes, nextCursor } = await listTrash(t);
    expect(nextCursor).toBeNull();
    expect(notes.map((n) => n.id)).toEqual([id(2), id(1)]);
    expect(notes[1]).toMatchObject({
      title: "Note 1",
      path: "Work",
      snippet: "body 1",
      deletedAt: now - 2 * DAY,
    });

    const count = await t.app.request(`${ORIGIN}/api/trash/count`, { headers: t.session });
    expect(await count.json()).toEqual({ count: 2 });
  });

  it("pages through with a cursor, ties broken by id", async () => {
    const t = await world();
    const now = t.clock.now;
    for (let n = 1; n <= 120; n++) {
      // Pairs share a deletion time, so the cursor has to break ties.
      await make(t, n, { deletedAt: now - Math.ceil(n / 2) * 1000 });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listTrash(t, cursor);
      seen.push(...page.notes.map((n) => n.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect(seen.slice(0, 4)).toEqual([id(2), id(1), id(4), id(3)]);
  });

  it("reads one deleted note, and nothing else, through /api/trash/:id", async () => {
    const t = await world();
    const now = t.clock.now;
    await make(t, 1, { deletedAt: now - DAY });
    await make(t, 2);
    await make(t, 3, { deletedAt: now - 31 * DAY });
    const res = await t.app.request(`${ORIGIN}/api/trash/${id(1)}`, { headers: t.session });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Note).body).toBe("# Note 1\nbody 1");
    for (const other of [id(2), id(3), id(99)]) {
      const r = await t.app.request(`${ORIGIN}/api/trash/${other}`, { headers: t.session });
      expect(r.status).toBe(404);
    }
    // The note itself stays out of reach as before.
    const get = await t.app.request(`${ORIGIN}/api/notes/${id(1)}`, { headers: t.session });
    expect(get.status).toBe(404);
  });

  it("is refused to tokens of either scope", async () => {
    const t = await world();
    await make(t, 1, { deletedAt: t.clock.now - DAY });
    for (const token of [t.readToken, t.writeToken]) {
      const headers = { Authorization: `Bearer ${token}` };
      for (const path of ["/api/trash", "/api/trash/count", `/api/trash/${id(1)}`]) {
        const res = await t.app.request(`${ORIGIN}${path}`, { headers });
        expect([path, res.status]).toEqual([path, 403]);
        expect(await res.json()).toEqual({ error: "session_required" });
      }
      const res = await restore(t, headers, id(1));
      expect(res.status).toBe(403);
    }
    expect((await t.deps.notes.getNoteAny(t.userId, id(1)))?.deletedAt).not.toBeNull();
  });
});

describe("Recently deleted: restore", () => {
  it("brings the note back to its folder with a new version", async () => {
    const t = await world();
    await make(t, 1, { path: "Projects/Ideas", deletedAt: t.clock.now - DAY });
    const before = await t.deps.notes.getNoteAny(t.userId, id(1));

    const res = await restore(t, t.session, id(1));
    expect(res.status).toBe(200);
    const note = (await res.json()) as Note;
    expect(note).toMatchObject({
      id: id(1),
      path: "Projects/Ideas",
      deletedAt: null,
      version: (before?.version ?? 0) + 1,
      body: "# Note 1\nbody 1",
    });
    const list = await t.app.request(`${ORIGIN}/api/notes`, { headers: t.session });
    expect(((await list.json()) as { notes: { id: string }[] }).notes.map((n) => n.id)).toEqual([
      id(1),
    ]);
    expect((await listTrash(t)).notes).toEqual([]);
    const search = await t.app.request(`${ORIGIN}/api/notes?q=body`, { headers: t.session });
    expect(((await search.json()) as { notes: unknown[] }).notes).toHaveLength(1);
    // Restoring again finds nothing to restore.
    expect((await restore(t, t.session, id(1))).status).toBe(404);
  });

  it("is 404 for a live note, an unknown id and a note past 30 days", async () => {
    const t = await world();
    await make(t, 1);
    await make(t, 2, { deletedAt: t.clock.now - 31 * DAY });
    for (const noteId of [id(1), id(2), id(99)]) {
      const res = await restore(t, t.session, noteId);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
    expect((await t.deps.notes.getNoteAny(t.userId, id(2)))?.deletedAt).not.toBeNull();
  });

  it("works for an imported note, keeping its source", async () => {
    const t = await world();
    const put = await t.app.request(`${ORIGIN}/api/notes/${id(1)}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${t.writeToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        body: "# Imported",
        version: 0,
        path: "Notion",
        source: "notion",
        sourceRef: "abc",
      }),
    });
    expect(put.status).toBe(200);
    await t.deps.notes.deleteNote(t.userId, id(1), t.clock.now);
    const res = await restore(t, t.session, id(1));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: "notion", sourceRef: "abc", path: "Notion" });
  });

  it("is refused once the plan has ended, and at the note limit", async () => {
    const t = await hostedTestApp();
    const user = await addUser(t.deps);
    const headers = { Cookie: user.cookie, Origin: ORIGIN };
    const now = t.deps.now();
    await t.deps.notes.saveNote(user.userId, {
      id: id(1),
      body: "# Mine",
      baseVersion: 0,
      actor: "owner",
      now,
    });
    await t.deps.notes.deleteNote(user.userId, id(1), now);

    // At the limit: the deleted note does not count, but bringing it back would pass it.
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < ?)
      INSERT INTO notes (id, user_id, title, body, version, updated_by, created_at, updated_at)
      SELECT ? || x, ?, 'filler', '', 1, 'owner', 1, 1 FROM n`)
      .bind(NOTE_LIMIT, user.userId, user.userId)
      .run();
    const full = await restore(t, headers, id(1));
    expect(full.status).toBe(403);
    expect(await full.json()).toEqual({ error: "note_limit" });
    await env.DB.prepare("DELETE FROM notes WHERE user_id = ? AND title = 'filler'")
      .bind(user.userId)
      .run();

    await t.accounts.lapseNow(user.userId, now);
    const lapsed = await restore(t, headers, id(1));
    expect(lapsed.status).toBe(402);
    expect(await lapsed.json()).toEqual({ error: "plan_ended" });
    // Reading what is in Recently deleted still works.
    const list = await t.app.request(`${ORIGIN}/api/trash`, { headers });
    expect(((await list.json()) as { notes: unknown[] }).notes).toHaveLength(1);
    expect((await t.deps.notes.getNoteAny(user.userId, id(1)))?.deletedAt).not.toBeNull();
  });
});

async function ftsHits(word: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM notes_fts WHERE notes_fts MATCH ?")
    .bind(word)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe("Recently deleted: purge", () => {
  it("erases notes deleted 30 days ago or more, with their search entries, and keeps the rest", async () => {
    const t = await world();
    const now = t.clock.now;
    const other = await addUser(t.deps);
    await make(t, 1, { deletedAt: now - TRASH_MS });
    await make(t, 2, { deletedAt: now - 45 * DAY });
    await make(t, 3, { deletedAt: now - TRASH_MS + 1 });
    await make(t, 4);
    await t.deps.notes.saveNote(other.userId, {
      id: id(5),
      body: "# Other\nbody 5",
      baseVersion: 0,
      actor: "owner",
      now,
    });
    await t.deps.notes.deleteNote(other.userId, id(5), now - 31 * DAY);
    expect(await ftsHits("1")).toBe(1);

    expect(await purgeTrash(t.deps.notes, now)).toBe(3);
    for (const n of [1, 2]) expect(await t.deps.notes.getNoteAny(t.userId, id(n))).toBeNull();
    expect(await t.deps.notes.getNoteAny(other.userId, id(5))).toBeNull();
    expect(await t.deps.notes.getNoteAny(t.userId, id(3))).not.toBeNull();
    expect(await t.deps.notes.getNote(t.userId, id(4))).not.toBeNull();
    for (const word of ["1", "2", "5"]) expect(await ftsHits(word)).toBe(0);
    expect(await ftsHits("3")).toBe(1);
    expect(await purgeTrash(t.deps.notes, now)).toBe(0);
  });

  it("takes at most one batch per run, so a backlog drains over runs", async () => {
    const t = await world();
    const now = t.clock.now;
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < ?)
      INSERT INTO notes (id, user_id, title, body, version, updated_by, created_at, updated_at, deleted_at)
      SELECT 'old' || x, ?, 'old', 'old', 1, 'owner', 1, 1, ? FROM n`)
      .bind(PURGE_BATCH + 20, t.userId, now - 40 * DAY)
      .run();
    expect(await purgeTrash(t.deps.notes, now)).toBe(PURGE_BATCH);
    expect(await purgeTrash(t.deps.notes, now)).toBe(20);
    expect(await purgeTrash(t.deps.notes, now)).toBe(0);
    expect(await ftsHits("old")).toBe(0);
  });

  it("runs from the cron trigger on a self-hosted install", async () => {
    const t = await testApp();
    const now = Date.now();
    await make(t, 1, { deletedAt: now - 31 * DAY });
    await make(t, 2, { deletedAt: now - DAY });
    await worker.scheduled(
      {} as ScheduledController,
      { DB: env.DB, FILES: env.FILES } as Env,
      {} as ExecutionContext,
    );
    expect(await t.deps.notes.getNoteAny(t.userId, id(1))).toBeNull();
    expect(await t.deps.notes.getNoteAny(t.userId, id(2))).not.toBeNull();
  });
});

function eraseOne(t: App, headers: Record<string, string>, noteId: string) {
  return t.app.request(`${ORIGIN}/api/trash/${noteId}`, { method: "DELETE", headers });
}

function eraseAll(t: App, headers: Record<string, string>) {
  return t.app.request(`${ORIGIN}/api/trash`, { method: "DELETE", headers });
}

describe("Recently deleted: delete now", () => {
  it("erases one deleted note, with its search entry, and only that one", async () => {
    const t = await world();
    const now = t.clock.now;
    await make(t, 1, { deletedAt: now - DAY });
    await make(t, 2, { deletedAt: now - DAY });
    await make(t, 3, { deletedAt: now - 40 * DAY }); // past 30 days, not yet purged
    expect(await ftsHits("1")).toBe(1);

    const res = await eraseOne(t, t.session, id(1));
    expect(res.status).toBe(204);
    expect(await t.deps.notes.getNoteAny(t.userId, id(1))).toBeNull();
    expect(await ftsHits("1")).toBe(0);
    expect((await listTrash(t)).notes.map((n) => n.id)).toEqual([id(2)]);
    expect((await eraseOne(t, t.session, id(3))).status).toBe(204);
    expect(await t.deps.notes.getNoteAny(t.userId, id(3))).toBeNull();
    // Once erased, it is gone: a second try and a restore both find nothing.
    expect((await eraseOne(t, t.session, id(1))).status).toBe(404);
    expect((await restore(t, t.session, id(1))).status).toBe(404);
  });

  it("is 404 for a live note, an unknown id and another user's deleted note", async () => {
    const t = await world();
    const other = await addUser(t.deps);
    await make(t, 1);
    await t.deps.notes.saveNote(other.userId, {
      id: id(2),
      body: "# Theirs",
      baseVersion: 0,
      actor: "owner",
      now: t.clock.now,
    });
    await t.deps.notes.deleteNote(other.userId, id(2), t.clock.now);
    for (const noteId of [id(1), id(2), id(99)]) {
      const res = await eraseOne(t, t.session, noteId);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
    expect((await t.deps.notes.getNote(t.userId, id(1)))?.body).toBe("# Note 1\nbody 1");
    expect((await t.deps.notes.getNoteAny(other.userId, id(2)))?.deletedAt).not.toBeNull();
  });

  it("is refused to tokens of either scope", async () => {
    const t = await world();
    await make(t, 1, { deletedAt: t.clock.now - DAY });
    for (const token of [t.readToken, t.writeToken]) {
      const headers = { Authorization: `Bearer ${token}` };
      for (const res of [await eraseOne(t, headers, id(1)), await eraseAll(t, headers)]) {
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "session_required" });
      }
    }
    expect((await t.deps.notes.getNoteAny(t.userId, id(1)))?.deletedAt).not.toBeNull();
  });

  it("works after the plan has ended", async () => {
    const t = await hostedTestApp();
    const user = await addUser(t.deps);
    const headers = { Cookie: user.cookie, Origin: ORIGIN };
    const now = t.deps.now();
    for (const n of [1, 2]) {
      await t.deps.notes.saveNote(user.userId, {
        id: id(n),
        body: `# Mine ${n}`,
        baseVersion: 0,
        actor: "owner",
        now,
      });
      await t.deps.notes.deleteNote(user.userId, id(n), now);
    }
    await t.accounts.lapseNow(user.userId, now);
    expect((await restore(t, headers, id(1))).status).toBe(402);
    expect((await eraseOne(t, headers, id(1))).status).toBe(204);
    const all = await eraseAll(t, headers);
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual({ deleted: 1 });
    for (const n of [1, 2]) expect(await t.deps.notes.getNoteAny(user.userId, id(n))).toBeNull();
  });
});

describe("Recently deleted: delete all", () => {
  it("erases only the user's own deleted notes, at any age, and leaves live notes", async () => {
    const t = await world();
    const now = t.clock.now;
    const other = await addUser(t.deps);
    await make(t, 1, { deletedAt: now - DAY });
    await make(t, 2, { deletedAt: now - 40 * DAY });
    await make(t, 3);
    await t.deps.notes.saveNote(other.userId, {
      id: id(4),
      body: "# Theirs\nbody 4",
      baseVersion: 0,
      actor: "owner",
      now,
    });
    await t.deps.notes.deleteNote(other.userId, id(4), now);

    const res = await eraseAll(t, t.session);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 2 });
    for (const n of [1, 2]) expect(await t.deps.notes.getNoteAny(t.userId, id(n))).toBeNull();
    expect((await t.deps.notes.getNote(t.userId, id(3)))?.body).toBe("# Note 3\nbody 3");
    expect((await t.deps.notes.getNoteAny(other.userId, id(4)))?.deletedAt).not.toBeNull();
    for (const word of ["1", "2"]) expect(await ftsHits(word)).toBe(0);
    expect(await ftsHits("3")).toBe(1);
    expect(await ftsHits("4")).toBe(1);
    const count = await t.app.request(`${ORIGIN}/api/trash/count`, { headers: t.session });
    expect(await count.json()).toEqual({ count: 0 });
    // Search still finds the live note and nothing erased.
    const search = await t.app.request(`${ORIGIN}/api/notes?q=body`, { headers: t.session });
    expect(((await search.json()) as { notes: { id: string }[] }).notes.map((n) => n.id)).toEqual([
      id(3),
    ]);
    expect(await (await eraseAll(t, t.session)).json()).toEqual({ deleted: 0 });
  });

  it("erases thousands in one request, in batches", async () => {
    const t = await world();
    const total = ERASE_BATCH * 6 + 37;
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < ?)
      INSERT INTO notes (id, user_id, title, body, version, updated_by, created_at, updated_at, deleted_at)
      SELECT 'gone' || x, ?, 'gone', 'gone', 1, 'owner', 1, 1, ? FROM n`)
      .bind(total, t.userId, t.clock.now - DAY)
      .run();
    await make(t, 1);
    expect(await ftsHits("gone")).toBe(total);
    const res = await eraseAll(t, t.session);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: total });
    expect(await ftsHits("gone")).toBe(0);
    expect(await t.deps.notes.getNote(t.userId, id(1))).not.toBeNull();
  });
});

describe("Recently deleted: locked notes", () => {
  it("lists them without a snippet, reads, restores and erases them with the envelope intact", async () => {
    const t = await world();
    const kid = newKid();
    await t.deps.notes.setupLock(t.userId, storeWraps(t.userId, kid, t.clock.now));
    const env = envelope(kid);
    for (const n of [1, 2]) {
      await t.deps.notes.saveNote(t.userId, {
        id: id(n),
        body: `Locked ${n}`,
        title: `Locked ${n}`,
        locked: env,
        baseVersion: 0,
        actor: "owner",
        now: t.clock.now,
      });
      // Deleting needs no unlock.
      const del = await t.app.request(`${ORIGIN}/api/notes/${id(n)}`, {
        method: "DELETE",
        headers: t.session,
      });
      expect(del.status).toBe(204);
    }
    const listed = await listTrash(t);
    expect(listed.notes.map((n) => [n.locked, n.snippet])).toEqual([
      [true, ""],
      [true, ""],
    ]);
    const read = await t.app.request(`${ORIGIN}/api/trash/${id(1)}`, { headers: t.session });
    expect(((await read.json()) as Note).locked).toBe(env);

    const res = await restore(t, t.session, id(1));
    expect(res.status).toBe(200);
    expect((await res.json()) as Note).toMatchObject({ locked: env, version: 2, body: "Locked 1" });

    const erase = await t.app.request(`${ORIGIN}/api/trash`, {
      method: "DELETE",
      headers: t.session,
    });
    expect(await erase.json()).toEqual({ deleted: 1 });
    expect(await t.deps.notes.countLockedNotes(t.userId)).toBe(1);
  });
});
