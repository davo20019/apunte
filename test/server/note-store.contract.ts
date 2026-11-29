import { describe, expect, it } from "vitest";
import type { NoteStore } from "../../src/server/store/note-store.js";

export function runNoteStoreContract(name: string, make: () => Promise<NoteStore>) {
  describe(`${name} NoteStore contract`, () => {
    it("create returns version 1 and derived title", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const res = await store.saveNote(userId, {
        id: "00000000-0000-4000-8000-000000000001",
        body: "# Groceries\nmilk, eggs",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.note.version).toBe(1);
        expect(res.note.title).toBe("Groceries");
        expect(res.note.body).toBe("# Groceries\nmilk, eggs");
        expect(res.note.updatedBy).toBe("owner");
        expect(res.note.createdAt).toBe(1000);
        expect(res.note.updatedAt).toBe(1000);
        expect(res.note.deletedAt).toBeNull();
      }
    });

    it("update with the right base version returns version 2", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const id = "00000000-0000-4000-8000-000000000002";
      await store.saveNote(userId, {
        id,
        body: "# V1\none",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });
      const res = await store.saveNote(userId, {
        id,
        body: "# V2\ntwo",
        baseVersion: 1,
        actor: "tok-1",
        now: 2000,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.note.version).toBe(2);
        expect(res.note.title).toBe("V2");
        expect(res.note.updatedBy).toBe("tok-1");
        expect(res.note.createdAt).toBe(1000);
        expect(res.note.updatedAt).toBe(2000);
      }
    });

    it("update with a stale base version returns ok:false with current note and changes nothing", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const id = "00000000-0000-4000-8000-000000000003";
      await store.saveNote(userId, {
        id,
        body: "# V1\none",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });
      await store.saveNote(userId, {
        id,
        body: "# V2\ntwo",
        baseVersion: 1,
        actor: "owner",
        now: 2000,
      });

      const stale = await store.saveNote(userId, {
        id,
        body: "# Stale",
        baseVersion: 1,
        actor: "owner",
        now: 3000,
      });
      expect(stale.ok).toBe(false);
      if (!stale.ok) {
        expect(stale.conflict.version).toBe(2);
        expect(stale.conflict.body).toBe("# V2\ntwo");
      }
      const current = await store.getNote(userId, id);
      expect(current?.body).toBe("# V2\ntwo");
      expect(current?.version).toBe(2);
    });

    it("create over an existing id returns conflict", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const id = "00000000-0000-4000-8000-000000000004";
      await store.saveNote(userId, {
        id,
        body: "# First",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });
      const dup = await store.saveNote(userId, {
        id,
        body: "# Second",
        baseVersion: 0,
        actor: "owner",
        now: 2000,
      });
      expect(dup.ok).toBe(false);
      if (!dup.ok) {
        expect(dup.conflict.title).toBe("First");
      }
    });

    it("create over a soft-deleted id returns conflict", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const id = "00000000-0000-4000-8000-000000000005";
      await store.saveNote(userId, {
        id,
        body: "# Deleted",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });
      await store.deleteNote(userId, id, 1500);

      const res = await store.saveNote(userId, {
        id,
        body: "# Resurrect",
        baseVersion: 0,
        actor: "owner",
        now: 2000,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.conflict.deletedAt).toBe(1500);
      }
    });

    it("force overwrites and undeletes", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const id = "00000000-0000-4000-8000-000000000006";
      await store.saveNote(userId, {
        id,
        body: "# Old",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });
      await store.deleteNote(userId, id, 1500);

      const res = await store.saveNote(userId, {
        id,
        body: "# Forced",
        baseVersion: 0,
        actor: "tok-1",
        now: 2000,
        force: true,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.note.version).toBe(2);
        expect(res.note.deletedAt).toBeNull();
        expect(res.note.title).toBe("Forced");
      }
      expect(await store.getNote(userId, id)).not.toBeNull();
    });

    it("two concurrent updates from the same base version: exactly one ok:true", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const id = "00000000-0000-4000-8000-000000000007";
      await store.saveNote(userId, {
        id,
        body: "# Base",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });

      const [a, b] = await Promise.all([
        store.saveNote(userId, { id, body: "# Edit A", baseVersion: 1, actor: "owner", now: 2000 }),
        store.saveNote(userId, { id, body: "# Edit B", baseVersion: 1, actor: "tok-1", now: 2001 }),
      ]);
      const wins = [a, b].filter((r) => r.ok);
      const losses = [a, b].filter((r) => !r.ok);
      expect(wins).toHaveLength(1);
      expect(losses).toHaveLength(1);
    });

    it("getNote returns null after deleteNote, getNoteAny still returns it", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const id = "00000000-0000-4000-8000-000000000008";
      await store.saveNote(userId, {
        id,
        body: "# Gone",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });

      expect(await store.deleteNote(userId, id, 2000)).toBe(true);
      expect(await store.deleteNote(userId, id, 2001)).toBe(false);
      expect(await store.getNote(userId, id)).toBeNull();
      const any = await store.getNoteAny(userId, id);
      expect(any).not.toBeNull();
      expect(any?.deletedAt).toBe(2000);
    });

    it("listNotes is newest first, excludes deleted, pages 50 over 120 notes with no repeats or gaps", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const deletedId = "00000000-0000-4000-8000-999999999999";
      await store.saveNote(userId, {
        id: deletedId,
        body: "# Del",
        baseVersion: 0,
        actor: "owner",
        now: 999999,
      });
      await store.deleteNote(userId, deletedId, 1000000);

      for (let i = 0; i < 120; i++) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        await store.saveNote(userId, {
          id,
          body: `# Note ${i}\nbody ${i}`,
          baseVersion: 0,
          actor: "owner",
          now: 1000 + Math.floor(i / 2), // intentionally create ties on updated_at
        });
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await store.listNotes(userId, { limit: 50, cursor });
        pages++;
        for (const n of page.notes) {
          seen.push(n.id);
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);

      expect(pages).toBe(3);
      expect(seen).toHaveLength(120);
      expect(new Set(seen).size).toBe(120);
      expect(seen).not.toContain(deletedId);
      // Verify newest first
      const firstPage = await store.listNotes(userId, { limit: 5 });
      for (let i = 1; i < firstPage.notes.length; i++) {
        const prev = firstPage.notes[i - 1];
        const curr = firstPage.notes[i];
        expect(prev).toBeDefined();
        expect(curr).toBeDefined();
        if (prev && curr) {
          expect(prev.updatedAt).toBeGreaterThanOrEqual(curr.updatedAt);
        }
      }
    });

    it("search finds by title word, body word, prefix of last word, and ignores diacritics", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      await store.saveNote(userId, {
        id: "00000000-0000-4000-8000-000000000010",
        body: "# Groceries\nmilk and eggs",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });
      await store.saveNote(userId, {
        id: "00000000-0000-4000-8000-000000000011",
        body: "# Travel\nVisit the café in Madrid",
        baseVersion: 0,
        actor: "owner",
        now: 2000,
      });

      const byTitle = await store.listNotes(userId, { q: "Groceries", limit: 50 });
      expect(byTitle.notes.map((n) => n.title)).toEqual(["Groceries"]);

      const byBody = await store.listNotes(userId, { q: "eggs", limit: 50 });
      expect(byBody.notes.map((n) => n.title)).toEqual(["Groceries"]);

      const byPrefix = await store.listNotes(userId, { q: "groc", limit: 50 });
      expect(byPrefix.notes.map((n) => n.title)).toEqual(["Groceries"]);

      const byDiacritic = await store.listNotes(userId, { q: "cafe", limit: 50 });
      expect(byDiacritic.notes.map((n) => n.title)).toEqual(["Travel"]);
    });

    it("Review Focus 1: FTS special characters never throw", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      await store.saveNote(userId, {
        id: "00000000-0000-4000-8000-000000000012",
        body: "# Milk\nmilk and cookies",
        baseVersion: 0,
        actor: "owner",
        now: 1000,
      });

      const queries = ['"', "*", "-milk", "title:x", "(", "NEAR", "🙂", 'a"b'];
      for (const q of queries) {
        const res = await store.listNotes(userId, { q, limit: 50 });
        expect(Array.isArray(res.notes)).toBe(true);
      }
    });

    it("findBySourceRef matches on source + ref only", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      await store.saveNote(userId, {
        id: "00000000-0000-4000-8000-000000000013",
        body: "# Kindle Notebook",
        baseVersion: 0,
        actor: "kindle",
        source: "kindle",
        sourceRef: "notebook-1",
        now: 1000,
      });

      const found = await store.findBySourceRef(userId, "kindle", "notebook-1");
      expect(found?.title).toBe("Kindle Notebook");
      expect(await store.findBySourceRef(userId, "notion", "notebook-1")).toBeNull();
      expect(await store.findBySourceRef(userId, "kindle", "notebook-2")).toBeNull();
    });

    it("notes of another userId are never returned by any method", async () => {
      const store = await make();
      const u1 = await store.ensureOwner(1000);
      const u2 = "other-user-id";
      const id = "00000000-0000-4000-8000-000000000014";
      await store.saveNote(u1, {
        id,
        body: "# Secret\nprivate note",
        baseVersion: 0,
        actor: "owner",
        source: "notion",
        sourceRef: "ref-1",
        now: 1000,
      });

      expect(await store.getNote(u2, id)).toBeNull();
      expect(await store.getNoteAny(u2, id)).toBeNull();
      expect((await store.listNotes(u2, { limit: 50 })).notes).toHaveLength(0);
      expect((await store.listNotes(u2, { q: "Secret", limit: 50 })).notes).toHaveLength(0);
      expect(await store.findBySourceRef(u2, "notion", "ref-1")).toBeNull();
      expect((await store.allNotes(u2, null, 50)).notes).toHaveLength(0);
      expect(await store.deleteNote(u2, id, 2000)).toBe(false);
    });

    it("saving under another user's note id is refused and leaves their note alone", async () => {
      const store = await make();
      const u1 = await store.ensureOwner(1000);
      const u2 = "other-user-id";
      const id = "00000000-0000-4000-8000-000000000015";
      await store.saveNote(u1, { id, body: "# Secret", baseVersion: 0, actor: "owner", now: 1000 });
      const before = await store.getNote(u1, id);

      for (const baseVersion of [0, 1, 7]) {
        for (const force of [false, true]) {
          const res = await store.saveNote(u2, {
            id,
            body: "# Taken",
            baseVersion,
            actor: "owner",
            now: 2000,
            force,
          });
          expect(res.ok).toBe(false);
          if (!res.ok) {
            expect(res.conflict).toMatchObject({ id, userId: u2, body: "", version: 0 });
          }
          expect(await store.getNote(u1, id)).toEqual(before);
          expect(await store.getNoteAny(u2, id)).toBeNull();
        }
      }
    });

    it("ensureOwner twice returns the same id and leaves one row", async () => {
      const store = await make();
      expect(await store.getOwnerId()).toBeNull();
      const id1 = await store.ensureOwner(1000);
      const id2 = await store.ensureOwner(2000);
      expect(id1).toBe(id2);
      expect(await store.getOwnerId()).toBe(id1);
    });

    it("a new owner is an active owner with no email and no bytes used", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      expect(await store.getUser(userId)).toEqual({
        id: userId,
        email: null,
        plan: "owner",
        status: "active",
        paidUntil: null,
        billingCustomerId: null,
        billingSubId: null,
        bytesUsed: 0,
        lapsedAt: null,
        createdAt: 1000,
      });
      expect(await store.getUser("no-such-user")).toBeNull();
    });

    it("ensureOwner stores a given email trimmed and lowercased", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000, " Me@Example.com ");
      expect((await store.getUser(userId))?.email).toBe("me@example.com");
      // A later call never rewrites the owner.
      expect(await store.ensureOwner(2000, "other@example.com")).toBe(userId);
      expect((await store.getUser(userId))?.email).toBe("me@example.com");
    });

    it("concurrent ensureOwner calls leave exactly one owner", async () => {
      const store = await make();
      const ids = await Promise.all(Array.from({ length: 8 }, () => store.ensureOwner(1000)));
      expect(new Set(ids).size).toBe(1);
    });

    it("addBytes adds, never goes below zero, and returns the new total", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      expect(await store.addBytes(userId, 100)).toBe(100);
      expect((await store.getUser(userId))?.bytesUsed).toBe(100);
      expect(await store.addBytes(userId, -250)).toBe(0);
      expect((await store.getUser(userId))?.bytesUsed).toBe(0);
    });

    it("20 concurrent addBytes(u, 1) total 20", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      await Promise.all(Array.from({ length: 20 }, () => store.addBytes(userId, 1)));
      expect((await store.getUser(userId))?.bytesUsed).toBe(20);
    });

    it("countNotes ignores deleted notes and other users' notes", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const save = (uid: string, id: string) =>
        store.saveNote(uid, { id, body: "# n", baseVersion: 0, actor: "owner", now: 1000 });
      expect(await store.countNotes(userId)).toBe(0);
      await save(userId, "00000000-0000-4000-8000-0000000000a1");
      await save(userId, "00000000-0000-4000-8000-0000000000a2");
      await save(userId, "00000000-0000-4000-8000-0000000000a3");
      await save("other-user-id", "00000000-0000-4000-8000-0000000000b1");
      await store.deleteNote(userId, "00000000-0000-4000-8000-0000000000a3", 2000);
      expect(await store.countNotes(userId)).toBe(2);
      expect(await store.countNotes("other-user-id")).toBe(1);
    });

    it("deleteSessions removes only that user's sessions", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      await store.createSession("s1", userId, 10000);
      await store.createSession("s2", userId, 10000);
      await store.createSession("s3", "other-user-id", 10000);
      await store.deleteSessions(userId);
      expect(await store.getSession("s1", 5000)).toBeNull();
      expect(await store.getSession("s2", 5000)).toBeNull();
      expect(await store.getSession("s3", 5000)).toEqual({ userId: "other-user-id" });
    });

    it("passkey add/get/list/setCounter/delete round-trips publicKey bytes exactly", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      const keyBytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 42]);
      await store.addPasskey({
        id: "pk-1",
        userId,
        publicKey: keyBytes,
        counter: 3,
        name: "MacBook Touch ID",
        createdAt: 1000,
      });

      const fetched = await store.getPasskey("pk-1");
      expect(fetched).not.toBeNull();
      expect(fetched?.name).toBe("MacBook Touch ID");
      expect(fetched?.counter).toBe(3);
      expect(Array.from(fetched?.publicKey ?? [])).toEqual(Array.from(keyBytes));

      await store.setPasskeyCounter("pk-1", 4);
      expect((await store.getPasskey("pk-1"))?.counter).toBe(4);

      const list = await store.listPasskeys(userId);
      expect(list).toHaveLength(1);
      expect(list[0]?.id).toBe("pk-1");

      expect(await store.deletePasskey("other-user", "pk-1")).toBe(false);
      expect(await store.deletePasskey(userId, "pk-1")).toBe(true);
      expect(await store.getPasskey("pk-1")).toBeNull();
    });

    it("takeChallenge returns value once then null, and returns null when expired", async () => {
      const store = await make();
      await store.putChallenge("c1", "secret-challenge", 5000);
      expect(await store.takeChallenge("c1", 4999)).toBe("secret-challenge");
      expect(await store.takeChallenge("c1", 4999)).toBeNull();

      await store.putChallenge("c2", "expired-challenge", 5000);
      expect(await store.takeChallenge("c2", 5000)).toBeNull();
      expect(await store.takeChallenge("c2", 4000)).toBeNull();
    });

    it("getSession returns null at expiresAt and after, and after deleteSession", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      await store.createSession("s1", userId, 10000);

      expect(await store.getSession("s1", 9999)).toEqual({ userId });
      expect(await store.getSession("s1", 10000)).toBeNull();
      expect(await store.getSession("s1", 10001)).toBeNull();

      await store.deleteSession("s1");
      expect(await store.getSession("s1", 5000)).toBeNull();
    });

    it("tokens: create, list, findByHash (including revoked), touch, revoke with ownership check", async () => {
      const store = await make();
      const userId = await store.ensureOwner(1000);
      await store.createToken({
        id: "t1",
        userId,
        name: "Claude on laptop",
        hash: "hash-abc",
        scope: "write",
        now: 1000,
      });

      const found = await store.findTokenByHash("hash-abc");
      expect(found).toEqual({
        id: "t1",
        userId,
        name: "Claude on laptop",
        scope: "write",
        createdAt: 1000,
        lastUsedAt: null,
        revokedAt: null,
      });

      await store.touchToken("t1", 2000);
      const list = await store.listTokens(userId);
      expect(list).toHaveLength(1);
      expect(list[0]?.lastUsedAt).toBe(2000);

      expect(await store.revokeToken("other-user", "t1", 3000)).toBe(false);
      expect(await store.revokeToken(userId, "t1", 3000)).toBe(true);
      expect(await store.revokeToken(userId, "t1", 3001)).toBe(false);

      const revoked = await store.findTokenByHash("hash-abc");
      expect(revoked).not.toBeNull();
      expect(revoked?.revokedAt).toBe(3000);
    });
  });
}
