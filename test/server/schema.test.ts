import { describe, expect, it } from "vitest";
import { D1NoteStore } from "../../src/server/store/d1-note-store.js";
import { freshDb } from "./helpers.js";
import { envelope, newKid, storeWraps } from "./lock-fixtures.js";

describe("schema", () => {
  it("creates every table", async () => {
    const db = await freshDb();
    const { results } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','trigger')")
      .all<{ name: string }>();
    const names = results.map((r) => r.name);
    for (const t of [
      "users",
      "passkeys",
      "sessions",
      "challenges",
      "tokens",
      "notes",
      "notes_fts",
      "links",
      "billing_events",
      "deleted_accounts",
      "rate_limits",
      "lock_wraps",
    ]) {
      expect(names).toContain(t);
    }
  });

  it("adds pinned_at to notes, null by default, with an index", async () => {
    const db = await freshDb();
    const { results } = await db.prepare("PRAGMA table_info(notes)").all<{
      name: string;
      notnull: number;
      dflt_value: unknown;
    }>();
    expect(results.find((c) => c.name === "pinned_at")).toMatchObject({
      notnull: 0,
      dflt_value: null,
    });
    const index = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .bind("idx_notes_user_pinned")
      .first();
    expect(index).not.toBeNull();
  });

  it("keeps notes_fts in step through triggers", async () => {
    const db = await freshDb();
    await db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").bind("u1", 1000).run();
    await db
      .prepare(
        `INSERT INTO notes (id, user_id, title, body, version, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 'owner', 1000, 1000)`,
      )
      .bind("n1", "u1", "First", "alpha bravo")
      .run();

    const hit1 = await db
      .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
      .bind("bravo")
      .all();
    expect(hit1.results).toHaveLength(1);

    await db
      .prepare("UPDATE notes SET body = ?, updated_at = 2000 WHERE id = ?")
      .bind("charlie", "n1")
      .run();

    const hit2 = await db
      .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
      .bind("bravo")
      .all();
    expect(hit2.results).toHaveLength(0);

    const hit3 = await db
      .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
      .bind("charlie")
      .all();
    expect(hit3.results).toHaveLength(1);

    await db.prepare("DELETE FROM notes WHERE id = ?").bind("n1").run();

    const hit4 = await db
      .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
      .bind("charlie")
      .all();
    expect(hit4.results).toHaveLength(0);
  });

  it("keeps emails unique but allows many users without one", async () => {
    const db = await freshDb();
    const insert = (id: string, email: string | null) =>
      db
        .prepare("INSERT INTO users (id, created_at, email) VALUES (?, 1000, ?)")
        .bind(id, email)
        .run();
    await insert("u1", null);
    await insert("u2", null);
    await insert("u3", "a@b.com");
    await expect(insert("u4", "a@b.com")).rejects.toThrow();
    const { results } = await db.prepare("SELECT id FROM users ORDER BY id").all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(["u1", "u2", "u3"]);
  });

  it("keeps billing customer ids unique where set and defaults new users to owner", async () => {
    const db = await freshDb();
    const insert = (id: string, customer: string | null) =>
      db
        .prepare("INSERT INTO users (id, created_at, billing_customer_id) VALUES (?, 1000, ?)")
        .bind(id, customer)
        .run();
    await insert("u1", null);
    await insert("u2", null);
    await insert("u3", "cus_1");
    await expect(insert("u4", "cus_1")).rejects.toThrow();
    const row = await db
      .prepare("SELECT plan, status, bytes_used, paid_until FROM users WHERE id = 'u1'")
      .first();
    expect(row).toEqual({ plan: "owner", status: "active", bytes_used: 0, paid_until: null });
  });

  it("adds a nullable locked column to notes", async () => {
    const db = await freshDb();
    const { results } = await db.prepare("PRAGMA table_info(notes)").all<{
      name: string;
      notnull: number;
    }>();
    expect(results.find((c) => c.name === "locked")).toMatchObject({ notnull: 0 });
  });

  it("allows one password and one recovery wrap per user, one wrap per passkey", async () => {
    const db = await freshDb();
    const insert = (id: string, user: string, kind: string, cred: string | null = null) =>
      db
        .prepare(
          `INSERT INTO lock_wraps (id, user_id, kid, kind, credential_id, salt, params, wrapped, created_at)
           VALUES (?, ?, 'kid-1234', ?, ?, 'salt', NULL, '{}', 1000)`,
        )
        .bind(id, user, kind, cred)
        .run();
    await insert("w1", "u1", "password");
    await insert("w2", "u1", "recovery");
    await expect(insert("w3", "u1", "password")).rejects.toThrow(/UNIQUE/);
    await expect(insert("w4", "u1", "recovery")).rejects.toThrow(/UNIQUE/);
    await insert("w5", "u2", "password");
    await insert("w6", "u1", "passkey", "c1");
    await insert("w7", "u1", "passkey", "c2");
    await expect(insert("w8", "u1", "passkey", "c1")).rejects.toThrow(/UNIQUE/);
    await insert("w9", "u2", "passkey", "c1");
    await expect(insert("w1", "u3", "password")).rejects.toThrow(/UNIQUE|PRIMARY/);
    const { results } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'lock_wraps'")
      .all<{ name: string }>();
    expect(results.map((r) => r.name).sort()).toEqual(
      expect.arrayContaining([
        "idx_lock_wraps_user",
        "idx_lock_wraps_user_cred",
        "idx_lock_wraps_user_singleton",
      ]),
    );
  });

  it("drops a note's plaintext from the search index once it is locked", async () => {
    const db = await freshDb();
    const store = new D1NoteStore(db);
    const userId = await store.ensureOwner(1000);
    const kid = newKid();
    await store.setupLock(userId, storeWraps(userId, kid, 1000));
    const id = "00000000-0000-4000-8000-0000000000e1";
    await store.saveNote(userId, {
      id,
      body: "# Keys\nzanzibar hunter2",
      baseVersion: 0,
      actor: "owner",
      now: 1000,
    });
    const match = (q: string) =>
      db.prepare("SELECT rowid, title, body FROM notes_fts WHERE notes_fts MATCH ?").bind(q).all();
    expect((await match("zanzibar")).results).toHaveLength(1);
    const env = envelope(kid);
    const res = await store.saveNote(userId, {
      id,
      body: "Keys",
      title: "Keys",
      locked: env,
      baseVersion: 1,
      actor: "owner",
      now: 2000,
    });
    expect(res.ok).toBe(true);
    expect((await match("zanzibar")).results).toHaveLength(0);
    expect((await match("hunter2")).results).toHaveLength(0);
    expect((await match("Keys")).results).toEqual([
      expect.objectContaining({ title: "Keys", body: "Keys" }),
    ]);
    // The ciphertext never reaches the index.
    const all = await db.prepare("SELECT title, body FROM notes_fts").all();
    expect(JSON.stringify(all.results)).not.toContain(JSON.parse(env).ct);
    const row = await db.prepare("SELECT body, locked FROM notes WHERE id = ?").bind(id).first();
    expect(row).toEqual({ body: "Keys", locked: env });
  });
});
