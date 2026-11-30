import { describe, expect, it } from "vitest";
import type { Note, NoteSummary } from "../../src/server/types.js";
import { testApp } from "./helpers.js";
import { envelope, newKid, storeWraps } from "./lock-fixtures.js";

const ORIGIN = "https://apunte.example";
const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const ID3 = "33333333-3333-4333-8333-333333333333";

describe("notes API", () => {
  it("creates, gets, updates, and detects version conflict", async () => {
    const { app, cookie } = await testApp();

    const createRes = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Hello\nworld", version: 0 }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as Note;
    expect(created.id).toBe(ID1);
    expect(created.title).toBe("Hello");
    expect(created.body).toBe("# Hello\nworld");
    expect(created.version).toBe(1);
    expect(created.updatedBy).toBe("owner");

    const getRes = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      headers: { Cookie: cookie },
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual(created);

    // Update bumps version
    const updateRes = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Hello v2\nupdated", version: 1 }),
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as Note;
    expect(updated.version).toBe(2);
    expect(updated.title).toBe("Hello v2");

    // Stale version -> 409 carrying server note
    const conflictRes = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Stale", version: 1 }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: string; note: Note };
    expect(conflictBody.error).toBe("conflict");
    expect(conflictBody.note.version).toBe(2);
    expect(conflictBody.note.body).toBe("# Hello v2\nupdated");
  });

  it("enforces read/write token scopes and session-only delete", async () => {
    const { app, cookie, readToken, writeToken, writeTokenId } = await testApp();

    // Read token PUT -> 403
    const readPut = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Nope", version: 0 }),
    });
    expect(readPut.status).toBe(403);
    expect(await readPut.json()).toEqual({ error: "read_only_token" });

    // Write token PUT sets updatedBy to token id and list shows it
    const writePut = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Agent note\ncontent", version: 0 }),
    });
    expect(writePut.status).toBe(200);
    const written = (await writePut.json()) as Note;
    expect(written.updatedBy).toBe(writeTokenId);

    const listRes = await app.request(`${ORIGIN}/api/notes`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as { notes: NoteSummary[]; nextCursor: string | null };
    expect(listData.notes[0]?.updatedBy).toBe(writeTokenId);

    // Write token DELETE -> 403
    const tokDel = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${writeToken}` },
    });
    expect(tokDel.status).toBe(403);
    expect(await tokDel.json()).toEqual({ error: "session_required" });

    // Session DELETE -> 204 then GET -> 404
    const sessDel = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    expect(sessDel.status).toBe(204);

    const afterDel = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      headers: { Cookie: cookie },
    });
    expect(afterDel.status).toBe(404);
  });

  it("honours import metadata for sessions and write tokens, ?force=1 for write tokens only", async () => {
    const { app, cookie, writeToken } = await testApp();

    // A session (the in-app importer) keeps path, source and dates
    const sessPut = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({
        body: "# Session note",
        version: 0,
        path: "Work/Ideas",
        source: "notion",
        sourceRef: "ref-1",
        createdAt: 12345,
        updatedAt: 12346,
      }),
    });
    expect(sessPut.status).toBe(200);
    const sessNote = (await sessPut.json()) as Note;
    expect(sessNote.path).toBe("Work/Ideas");
    expect(sessNote.source).toBe("notion");
    expect(sessNote.sourceRef).toBe("ref-1");
    expect(sessNote.createdAt).toBe(12345);
    expect(sessNote.updatedAt).toBe(12346);
    expect(sessNote.updatedBy).toBe("owner");

    // A plain editor save leaves the metadata alone
    const editPut = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Session note\nmore", version: 1 }),
    });
    expect(editPut.status).toBe(200);
    const edited = (await editPut.json()) as Note;
    expect(edited.path).toBe("Work/Ideas");
    expect(edited.source).toBe("notion");
    expect(edited.createdAt).toBe(12345);

    // A session cannot force: re-importing an existing note is still a conflict
    const sessForce = await app.request(`${ORIGIN}/api/notes/${ID1}?force=1`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Overwrite", version: 0 }),
    });
    expect(sessForce.status).toBe(409);

    // Bad metadata types are ignored
    const badPut = await app.request(`${ORIGIN}/api/notes/${ID3}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Bad", version: 0, path: 5, createdAt: "x" }),
    });
    expect(badPut.status).toBe(200);
    const bad = (await badPut.json()) as Note;
    expect(bad.path).toBeNull();
    expect(typeof bad.createdAt).toBe("number");

    // Write token stores them
    const tokPut = await app.request(`${ORIGIN}/api/notes/${ID2}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        body: "# Imported",
        version: 0,
        path: "Work/Ideas",
        source: "notion",
        sourceRef: "ref-2",
        createdAt: 12345,
        updatedAt: 12346,
      }),
    });
    expect(tokPut.status).toBe(200);
    const tokNote = (await tokPut.json()) as Note;
    expect(tokNote.path).toBe("Work/Ideas");
    expect(tokNote.source).toBe("notion");
    expect(tokNote.sourceRef).toBe("ref-2");
    expect(tokNote.createdAt).toBe(12345);
    expect(tokNote.updatedAt).toBe(12346);

    // Delete ID2 then ?force=1 with write token overwrites and undeletes it
    await app.request(`${ORIGIN}/api/notes/${ID2}`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    const forcePut = await app.request(`${ORIGIN}/api/notes/${ID2}?force=1`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Re-imported", version: 0 }),
    });
    expect(forcePut.status).toBe(200);
    const forced = (await forcePut.json()) as Note;
    expect(forced.deletedAt).toBeNull();
    expect(forced.title).toBe("Re-imported");
  });

  it("supports ?q= search", async () => {
    const { app, cookie } = await testApp();
    await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Groceries\nmilk and bread", version: 0 }),
    });
    await app.request(`${ORIGIN}/api/notes/${ID2}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Travel\nflights to Lima", version: 0 }),
    });

    const res = await app.request(`${ORIGIN}/api/notes?q=bread`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { notes: NoteSummary[] };
    expect(data.notes.map((n) => n.id)).toEqual([ID1]);
  });

  it("Review Focus 4: rejects >2MB body with 413, saves empty body as Untitled, rejects bad UUID with 400", async () => {
    const { app, cookie } = await testApp();

    const oversized = "a".repeat(2 * 1024 * 1024 + 1);
    const bigRes = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: oversized, version: 0 }),
    });
    expect(bigRes.status).toBe(413);
    expect(await bigRes.json()).toEqual({ error: "too_large" });

    const emptyRes = await app.request(`${ORIGIN}/api/notes/${ID1}`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "", version: 0 }),
    });
    expect(emptyRes.status).toBe(200);
    const emptyNote = (await emptyRes.json()) as Note;
    expect(emptyNote.title).toBe("Untitled");

    const badIdRes = await app.request(`${ORIGIN}/api/notes/not-a-uuid`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Bad", version: 0 }),
    });
    expect(badIdRes.status).toBe(400);
    expect(await badIdRes.json()).toEqual({ error: "invalid_id" });
  });

  it("marks summaries and notes locked or not, and keeps locking to sessions", async () => {
    const { app, deps, userId, cookie, writeToken } = await testApp();
    const session = { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" };
    const put = (id: string, body: unknown, headers: Record<string, string> = session) =>
      app.request(`${ORIGIN}/api/notes/${id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(body),
      });
    expect((await put(ID1, { body: "# Plain", version: 0 })).status).toBe(200);
    const kid = newKid();
    await deps.notes.setupLock(userId, storeWraps(userId, kid, deps.now()));
    const env = envelope(kid);
    expect((await put(ID2, { title: "Locked", locked: env, version: 0 })).status).toBe(200);

    const list = await app.request(`${ORIGIN}/api/notes`, { headers: { Cookie: cookie } });
    const { notes } = (await list.json()) as { notes: NoteSummary[] };
    expect(Object.fromEntries(notes.map((n) => [n.id, [n.locked, n.snippet]]))).toEqual({
      [ID1]: [false, ""],
      [ID2]: [true, ""],
    });
    const plain = (await (
      await app.request(`${ORIGIN}/api/notes/${ID1}`, { headers: { Cookie: cookie } })
    ).json()) as Note;
    expect(plain.locked).toBeNull();

    const bearer = { Authorization: `Bearer ${writeToken}`, "Content-Type": "application/json" };
    const tokenLock = await put(ID3, { title: "x", locked: env, version: 0 }, bearer);
    expect(tokenLock.status).toBe(403);
    expect(await tokenLock.json()).toEqual({ error: "session_required" });
    const tokenWrite = await put(ID2, { body: "# Agent", version: 1 }, bearer);
    expect(tokenWrite.status).toBe(409);
    expect(await tokenWrite.json()).toEqual({ error: "locked" });
  });

  it("gives list and search summaries a card preview, empty when locked, and keeps it off trash", async () => {
    const { app, deps, userId, cookie } = await testApp();
    const session = { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" };
    const put = (id: string, body: unknown) =>
      app.request(`${ORIGIN}/api/notes/${id}`, {
        method: "PUT",
        headers: session,
        body: JSON.stringify(body),
      });
    const long = "word ".repeat(200);
    await put(ID1, {
      body: "# Groceries\n\n- [ ] milk\n- [x] **bread**\n\nfor sunday",
      version: 0,
    });
    await put(ID2, { body: `Long\n${long}`, version: 0 });
    const kid = newKid();
    await deps.notes.setupLock(userId, storeWraps(userId, kid, deps.now()));
    await put(ID3, { title: "Secret milk", locked: envelope(kid), version: 0 });

    const get = async (q = "") =>
      (
        (await (
          await app.request(`${ORIGIN}/api/notes${q}`, { headers: { Cookie: cookie } })
        ).json()) as { notes: NoteSummary[] }
      ).notes;
    const byId = Object.fromEntries((await get()).map((n) => [n.id, n]));
    expect(byId[ID1]?.preview).toBe("- [ ] milk\n- [x] **bread**\n\nfor sunday");
    expect(byId[ID1]?.snippet).toBe("milk bread for sunday");
    expect(byId[ID2]?.preview).toBe(long.trimEnd().slice(0, 600));
    expect(byId[ID2]?.preview?.length).toBe(600);
    expect(byId[ID3]).toMatchObject({ locked: true, snippet: "", preview: "" });

    // Search uses the note's body, not the search snippet, so cards look the same.
    const found = await get("?q=milk");
    expect(Object.fromEntries(found.map((n) => [n.id, n.preview]))).toEqual({
      [ID1]: "- [ ] milk\n- [x] **bread**\n\nfor sunday",
      [ID3]: "",
    });
    expect(found.find((n) => n.id === ID1)?.preview).toBe(byId[ID1]?.preview);

    // Recently deleted and the store's own default leave it out.
    await app.request(`${ORIGIN}/api/notes/${ID1}`, { method: "DELETE", headers: session });
    const trash = (await (
      await app.request(`${ORIGIN}/api/trash`, { headers: { Cookie: cookie } })
    ).json()) as { notes: NoteSummary[] };
    expect(trash.notes[0]?.id).toBe(ID1);
    expect(trash.notes[0]).not.toHaveProperty("preview");
    const plain = await deps.notes.listNotes(userId, { limit: 50 });
    expect(plain.notes.every((n) => !("preview" in n))).toBe(true);
  });
});
