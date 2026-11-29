import { describe, expect, it } from "vitest";
import { freshDb } from "./helpers.js";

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
    ]) {
      expect(names).toContain(t);
    }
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
});
