import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { hashToken, newToken } from "../../src/server/auth/tokens.js";
import type { LockStateResponse } from "../../src/shared/lock.js";
import { addUser, testApp } from "./helpers.js";
import { cookieFrom, hostedWorld, YEAR } from "./hosted-flow.js";
import { HOSTED_APP_URL } from "./hosted-helpers.js";
import { envelope, newKid, setupBody, storeWraps, wrapBody } from "./lock-fixtures.js";

// Every route the app registers, and how this file covers it. The first test
// fails when a route exists that is not named here: add it, then add its checks.
//   notes     - reads and writes a user's notes
//   files     - reads and writes a user's files
//   settings  - tokens, passkeys and lock wraps, session only
//   public    - answers without knowing the caller; must carry no user data
//   guard     - middleware only, no data of its own
const ROUTES: Record<string, "notes" | "files" | "settings" | "public" | "guard"> = {
  "ALL /*": "guard",
  "ALL /api/auth/*": "guard",
  "GET /api/auth/me": "public",
  "ALL /api/auth/register/*": "guard",
  "POST /api/auth/register/options": "settings",
  "POST /api/auth/register/verify": "settings",
  "POST /api/auth/login/options": "public",
  "POST /api/auth/login/verify": "public",
  "POST /api/auth/logout": "public",
  "ALL /api/auth/passkeys": "guard",
  "ALL /api/auth/passkeys/*": "guard",
  "GET /api/auth/passkeys": "settings",
  "DELETE /api/auth/passkeys/:id": "settings",
  "ALL /api/tokens/*": "guard",
  "GET /api/tokens": "settings",
  "POST /api/tokens": "settings",
  "DELETE /api/tokens/:id": "settings",
  "ALL /api/notes/*": "guard",
  "GET /api/notes": "notes",
  "GET /api/notes/:id": "notes",
  "PUT /api/notes/:id": "notes",
  "DELETE /api/notes/:id": "notes",
  "PUT /api/notes/:id/pin": "notes",
  "POST /api/notes/:id/restore": "notes",
  "ALL /api/folders/*": "guard",
  "GET /api/folders": "notes",
  "ALL /api/trash/*": "guard",
  "GET /api/trash": "notes",
  "GET /api/trash/count": "notes",
  "GET /api/trash/:id": "notes",
  "DELETE /api/trash": "notes",
  "DELETE /api/trash/:id": "notes",
  "GET /api/export": "notes",
  "ALL /api/lock/*": "guard",
  "GET /api/lock": "settings",
  "POST /api/lock/setup": "settings",
  "POST /api/lock/wraps": "settings",
  "PUT /api/lock/wraps/password": "settings",
  "PUT /api/lock/wraps/recovery": "settings",
  "DELETE /api/lock/wraps/:id": "settings",
  "POST /api/lock/reset": "notes",
  "GET /api/files": "files",
  "PUT /api/files/*": "files",
  "DELETE /api/files/*": "files",
  "GET /files/*": "files",
  "ALL /mcp": "notes",
  "ALL /api/*": "guard",
};

// What hosted mode adds on top. Same rule: a route missing here fails the inventory.
//   account   - acts on the signed-in user's own account and billing, session only
//   public    - no session; works from a secret in a cookie, a link or a signature
//   owner     - the owner's session only (free accounts by invitation)
const HOSTED_ROUTES: Record<string, "account" | "public" | "guard" | "owner"> = {
  "POST /api/hosted/checkout": "public",
  "POST /api/hosted/welcome": "public",
  "POST /api/hosted/claim": "public",
  "POST /api/hosted/claim/continue": "public",
  "POST /api/hosted/webhook": "public",
  "POST /api/hosted/recover": "public",
  "POST /api/hosted/signin-link": "public",
  "POST /api/hosted/signin": "public",
  "ALL /api/hosted/renew": "guard",
  "POST /api/hosted/renew": "account",
  "ALL /api/hosted/portal": "guard",
  "POST /api/hosted/portal": "account",
  "ALL /api/hosted/delete-account": "guard",
  "POST /api/hosted/delete-account": "account",
  "ALL /api/hosted/invites": "guard",
  "ALL /api/hosted/invites/*": "guard",
  "GET /api/hosted/invites": "owner",
  "POST /api/hosted/invites": "owner",
  "DELETE /api/hosted/invites/:id": "owner",
};

// Every MCP tool in mcp.ts.
const TOOLS = ["append_to_note", "create_note", "get_note", "search_notes", "update_note"];

const ORIGIN = "https://apunte.example";
const NOTE_A = "00000000-0000-4000-8000-00000000000a";
// A's note in Recently deleted.
const TRASHED_A = "00000000-0000-4000-8000-0000000000da";
const UNKNOWN = "00000000-0000-4000-8000-0000000000ff";
// A's locked note, live, and one in Recently deleted.
const LOCKED_A = "00000000-0000-4000-8000-00000000001c";
const LOCKED_TRASHED_A = "00000000-0000-4000-8000-00000000001d";
const FILE_A = "private/a.txt";
const SECRET = "xylophone";
const BODY_A = `# Alpha plans\n${SECRET} zebra`;
const LOCKED_TITLE_A = `Alpha plans locked ${SECRET}`;
const FOLDER_A = `Shared/${SECRET}`;
const FILE_A_TEXT = `${SECRET} file of A`;

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
}

async function world() {
  const a = await testApp();
  const { app, deps } = a;
  const now = deps.now();

  await deps.notes.saveNote(a.userId, {
    id: NOTE_A,
    body: BODY_A,
    baseVersion: 0,
    actor: "owner",
    source: "notion",
    sourceRef: "ref-a",
    path: FOLDER_A,
    now,
  });
  await deps.notes.saveNote(a.userId, {
    id: TRASHED_A,
    body: `# Alpha plans, deleted\n${SECRET}`,
    baseVersion: 0,
    actor: "owner",
    path: FOLDER_A,
    now,
  });
  // Pinned, so B's pinned list would show it if it leaked; the deleted one keeps its pin too.
  await deps.notes.setPinned(a.userId, NOTE_A, now);
  await deps.notes.setPinned(a.userId, TRASHED_A, now);
  await deps.notes.deleteNote(a.userId, TRASHED_A, now);
  const fileBytes = new TextEncoder().encode(FILE_A_TEXT);
  const stored = await deps.files.put(a.userId, FILE_A, fileBytes.buffer, "text/plain");
  await deps.notes.addBytes(a.userId, stored.size);

  const extra = newToken();
  await deps.notes.createToken({
    id: "token-a-extra",
    userId: a.userId,
    name: "A extra",
    hash: await extra.hash,
    scope: "write",
    now,
  });
  await deps.notes.addPasskey({
    id: "passkey-a",
    userId: a.userId,
    publicKey: new Uint8Array([1, 2, 3]),
    counter: 0,
    name: "A key",
    createdAt: now,
  });

  // A's lock: password, recovery and a wrap for A's passkey; one locked note live, one deleted.
  const kidA = newKid();
  const wrapsA = storeWraps(a.userId, kidA, now, ["passkey-a"]);
  expect(await deps.notes.setupLock(a.userId, wrapsA)).toBe(true);
  for (const id of [LOCKED_A, LOCKED_TRASHED_A]) {
    const res = await deps.notes.saveNote(a.userId, {
      id,
      body: LOCKED_TITLE_A,
      title: LOCKED_TITLE_A,
      locked: envelope(kidA),
      baseVersion: 0,
      actor: "owner",
      path: FOLDER_A,
      now,
    });
    expect(res.ok).toBe(true);
  }
  await deps.notes.deleteNote(a.userId, LOCKED_TRASHED_A, now);

  const b = await addUser(deps);
  // Two, so deleting one of B's own would be allowed: a refusal is about A's id.
  for (const id of ["passkey-b1", "passkey-b2"]) {
    await deps.notes.addPasskey({
      id,
      userId: b.userId,
      publicKey: new Uint8Array([9]),
      counter: 0,
      name: id,
      createdAt: now,
    });
  }

  async function snapshotA() {
    const file = await deps.files.get(a.userId, FILE_A);
    return {
      note: await deps.notes.getNoteAny(a.userId, NOTE_A),
      trashed: await deps.notes.getNoteAny(a.userId, TRASHED_A),
      count: await deps.notes.countNotes(a.userId),
      file: file ? await new Response(file.body).text() : null,
      fileType: file?.contentType,
      user: await deps.notes.getUser(a.userId),
      tokens: (await deps.notes.listTokens(a.userId)).map((t) => [t.id, t.revokedAt]),
      passkeys: (await deps.notes.listPasskeys(a.userId)).map((p) => p.id),
      wraps: await deps.notes.listLockWraps(a.userId),
      locked: await deps.notes.getNoteAny(a.userId, LOCKED_A),
      lockedTrashed: await deps.notes.getNoteAny(a.userId, LOCKED_TRASHED_A),
      lockedCount: await deps.notes.countLockedNotes(a.userId),
    };
  }
  const before = await snapshotA();
  expect(before.note?.body).toBe(BODY_A);
  expect(before.wraps).toHaveLength(3);
  expect(before.lockedCount).toBe(2);
  expect(before.file).toBe(FILE_A_TEXT);

  return {
    app,
    deps,
    kidA,
    wrapsA,
    a: { ...a, extraToken: extra.plain },
    b,
    async expectAUnchanged() {
      expect(await snapshotA()).toEqual(before);
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;
type Cred = "cookie" | "readToken" | "writeToken";

function auth(w: World, cred: Cred): Record<string, string> {
  return cred === "cookie"
    ? { Cookie: w.b.cookie, Origin: ORIGIN }
    : { Authorization: `Bearer ${w.b[cred]}` };
}

function req(
  w: World,
  cred: Cred,
  method: string,
  path: string,
  body?: Record<string, unknown> | Uint8Array<ArrayBuffer>,
): Promise<Response> | Response {
  const headers = auth(w, cred);
  if (body !== undefined && !(body instanceof Uint8Array)) {
    headers["Content-Type"] = "application/json";
  }
  return w.app.request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
  });
}

let rpcId = 1;
async function tool(
  w: World,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const res = await w.app.request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId++,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain("Alpha plans");
  const parsed = JSON.parse(text) as { result?: ToolResult; error?: { message: string } };
  // A tool the token may not use comes back as a protocol error.
  return (
    parsed.result ?? {
      isError: true,
      content: [{ type: "text", text: parsed.error?.message ?? "" }],
    }
  );
}

async function clean(res: Response | Promise<Response>): Promise<{ status: number; text: string }> {
  const r = await res;
  const text = await r.text();
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain("Alpha plans");
  return { status: r.status, text };
}

describe("inventory", () => {
  it("names every route the app registers", async () => {
    const { app } = await testApp();
    const actual = [...new Set(app.routes.map((r) => `${r.method} ${r.path}`))].sort();
    expect(actual).toEqual(Object.keys(ROUTES).sort());
  });

  it("names every route hosted mode adds", async () => {
    const { app } = await hostedWorld();
    const actual = [...new Set(app.routes.map((r) => `${r.method} ${r.path}`))].sort();
    expect(actual).toEqual([...Object.keys(ROUTES), ...Object.keys(HOSTED_ROUTES)].sort());
    // Self-host has none of them.
    const selfHost = await testApp();
    expect(selfHost.app.routes.some((r) => r.path.startsWith("/api/hosted"))).toBe(false);
    const res = await selfHost.app.request(`${ORIGIN}/api/hosted/checkout`, { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("names every MCP tool", async () => {
    const { app, writeToken } = await testApp();
    const res = await app.request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${writeToken}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(TOOLS);
  });
});

describe.each<Cred>(["cookie", "readToken", "writeToken"])(
  "user B with %s cannot reach user A's data",
  (cred) => {
    const canWrite = cred !== "readToken";
    const isSession = cred === "cookie";

    it("notes: list and search never show A's note", async () => {
      const w = await world();
      for (const path of [
        "/api/notes",
        "/api/notes?pinned=1",
        "/api/notes?pinned=0",
        `/api/notes?q=${SECRET}`,
        "/api/notes?q=Alpha",
      ]) {
        const res = await clean(req(w, cred, "GET", path));
        expect(res.status).toBe(200);
        expect(JSON.parse(res.text)).toEqual({ notes: [], nextCursor: null });
      }
      await w.expectAUnchanged();
    });

    it("folders: A's folders are never listed, and filtering by one finds nothing", async () => {
      const w = await world();
      const folders = await clean(req(w, cred, "GET", "/api/folders"));
      expect(folders.status).toBe(200);
      expect(JSON.parse(folders.text)).toEqual({ folders: [] });
      for (const folder of ["Shared", FOLDER_A]) {
        const q = encodeURIComponent(folder);
        for (const path of [
          `/api/notes?folder=${q}`,
          `/api/notes?folder=${q}&pinned=1`,
          `/api/notes?folder=${q}&q=${SECRET}`,
        ]) {
          const res = await clean(req(w, cred, "GET", path));
          expect(JSON.parse(res.text)).toEqual({ notes: [], nextCursor: null });
        }
      }
      // B's own folder of the same name holds only B's note.
      if (canWrite) {
        const put = await clean(
          req(w, cred, "PUT", `/api/notes/${UNKNOWN}`, {
            body: "# Mine",
            version: 0,
            path: "Shared",
          }),
        );
        expect(put.status).toBe(200);
        const mine = await clean(req(w, cred, "GET", "/api/folders"));
        expect(JSON.parse(mine.text)).toEqual({ folders: [{ path: "Shared", count: 1 }] });
        const list = await clean(req(w, cred, "GET", "/api/notes?folder=Shared"));
        expect(
          (JSON.parse(list.text) as { notes: { id: string }[] }).notes.map((n) => n.id),
        ).toEqual([UNKNOWN]);
      }
      await w.expectAUnchanged();
    });

    it("notes: GET on A's note id is 404, same as an unknown id", async () => {
      const w = await world();
      const mine = await clean(req(w, cred, "GET", `/api/notes/${NOTE_A}`));
      const unknown = await clean(req(w, cred, "GET", `/api/notes/${UNKNOWN}`));
      expect(mine).toEqual({ status: 404, text: JSON.stringify({ error: "not_found" }) });
      expect(mine).toEqual(unknown);
    });

    it("notes: PUT on A's note id, any version, with or without force, changes nothing", async () => {
      const w = await world();
      for (const version of [0, 1, 2, 99]) {
        for (const force of ["", "?force=1"]) {
          const res = await clean(
            req(w, cred, "PUT", `/api/notes/${NOTE_A}${force}`, {
              body: "# Taken over\nby B",
              version,
              path: "stolen",
              source: "notion",
              sourceRef: "ref-a",
            }),
          );
          const label = `version ${version} ${force}`;
          if (!canWrite) {
            expect(res.status, label).toBe(403);
          } else {
            // Refused the way a note that is not there is refused, with no trace of A's.
            expect(res.status, label).toBe(409);
            const body = JSON.parse(res.text) as { note: Record<string, unknown> };
            expect(body.note.userId, label).toBe(w.b.userId);
            expect(body.note.body, label).toBe("");
            expect(body.note.version, label).toBe(0);
          }
          await w.expectAUnchanged();
        }
      }
      // B did not end up owning anything under A's id either.
      expect(await w.deps.notes.getNoteAny(w.b.userId, NOTE_A)).toBeNull();
      expect(await w.deps.notes.countNotes(w.b.userId)).toBe(0);
    });

    it("notes: a stale PUT on A's id looks exactly like one on an unknown id", async () => {
      const w = await world();
      const put = (id: string) =>
        clean(req(w, cred, "PUT", `/api/notes/${id}`, { body: "# x", version: 1 }));
      const mine = await put(NOTE_A);
      const unknown = await put(UNKNOWN);
      expect(mine.status).toBe(unknown.status);
      const strip = (text: string, id: string) =>
        text.replaceAll(id, "ID").replace(/"(createdAt|updatedAt)":\d+/g, '"$1":0');
      expect(strip(mine.text, NOTE_A)).toBe(strip(unknown.text, UNKNOWN));
    });

    it("notes: pinning or unpinning A's note id is 404, like an unknown id", async () => {
      const w = await world();
      for (const id of [NOTE_A, TRASHED_A]) {
        for (const pinned of [true, false]) {
          const mine = await clean(req(w, cred, "PUT", `/api/notes/${id}/pin`, { pinned }));
          const unknown = await clean(req(w, cred, "PUT", `/api/notes/${UNKNOWN}/pin`, { pinned }));
          expect(mine.status).toBe(canWrite ? 404 : 403);
          expect(mine).toEqual(unknown);
          await w.expectAUnchanged();
        }
      }
      const pins = await clean(req(w, cred, "GET", "/api/notes?pinned=1"));
      expect(JSON.parse(pins.text)).toEqual({ notes: [], nextCursor: null });
    });

    it("notes: DELETE on A's note id leaves A's note alone", async () => {
      const w = await world();
      const mine = await clean(req(w, cred, "DELETE", `/api/notes/${NOTE_A}`));
      const unknown = await clean(req(w, cred, "DELETE", `/api/notes/${UNKNOWN}`));
      // Deleting is idempotent for sessions and closed to tokens; either way no difference.
      expect(mine.status).toBe(isSession ? 204 : 403);
      expect(mine).toEqual(unknown);
      await w.expectAUnchanged();
      expect((await w.deps.notes.getNote(w.a.userId, NOTE_A))?.body).toBe(BODY_A);
    });

    it("trash: A's deleted note is never listed, read, counted, restored or erased", async () => {
      const w = await world();
      const list = await clean(req(w, cred, "GET", "/api/trash"));
      const count = await clean(req(w, cred, "GET", "/api/trash/count"));
      const read = await clean(req(w, cred, "GET", `/api/trash/${TRASHED_A}`));
      const unknown = await clean(req(w, cred, "GET", `/api/trash/${UNKNOWN}`));
      const restore = await clean(req(w, cred, "POST", `/api/notes/${TRASHED_A}/restore`));
      const restoreUnknown = await clean(req(w, cred, "POST", `/api/notes/${UNKNOWN}/restore`));
      const erase = await clean(req(w, cred, "DELETE", `/api/trash/${TRASHED_A}`));
      const eraseUnknown = await clean(req(w, cred, "DELETE", `/api/trash/${UNKNOWN}`));
      const eraseLive = await clean(req(w, cred, "DELETE", `/api/trash/${NOTE_A}`));
      const eraseAll = await clean(req(w, cred, "DELETE", "/api/trash"));
      if (isSession) {
        expect(JSON.parse(list.text)).toEqual({ notes: [], nextCursor: null });
        expect(JSON.parse(count.text)).toEqual({ count: 0 });
        expect(read).toEqual({ status: 404, text: JSON.stringify({ error: "not_found" }) });
        expect(restore).toEqual({ status: 404, text: JSON.stringify({ error: "not_found" }) });
        expect(erase).toEqual({ status: 404, text: JSON.stringify({ error: "not_found" }) });
        expect(JSON.parse(eraseAll.text)).toEqual({ deleted: 0 });
      } else {
        // Agents never reach Recently deleted at all.
        for (const res of [list, count, read, restore, erase, eraseAll]) {
          expect(res.status).toBe(403);
        }
      }
      expect(read).toEqual(unknown);
      expect(restore).toEqual(restoreUnknown);
      expect(erase).toEqual(eraseUnknown);
      expect(erase).toEqual(eraseLive);
      await w.expectAUnchanged();
    });

    it("files: A's key is not there for B, and B's own file under that key is separate", async () => {
      const w = await world();
      expect((await clean(req(w, cred, "GET", `/files/${FILE_A}`))).status).toBe(404);

      const list = await clean(req(w, cred, "GET", "/api/files"));
      expect(JSON.parse(list.text)).toEqual({ keys: [], nextCursor: null });

      const mineBytes = new TextEncoder().encode("B's own bytes");
      const put = await clean(req(w, cred, "PUT", `/api/files/${FILE_A}`, mineBytes));
      expect(put.status).toBe(canWrite ? 204 : 403);
      await w.expectAUnchanged();

      const get = await clean(req(w, cred, "GET", `/files/${FILE_A}`));
      if (canWrite) {
        expect(get).toEqual({ status: 200, text: "B's own bytes" });
        expect((await w.deps.notes.getUser(w.b.userId))?.bytesUsed).toBe(mineBytes.byteLength);
      } else {
        expect(get.status).toBe(404);
      }

      // Only a session may delete files, as with notes.
      const del = await clean(req(w, cred, "DELETE", `/api/files/${FILE_A}`));
      expect(del.status).toBe(isSession ? 204 : 403);
      // Once more, now that B has nothing under the key.
      const again = await clean(req(w, cred, "DELETE", `/api/files/${FILE_A}`));
      expect(again.status).toBe(isSession ? 204 : 403);
      await w.expectAUnchanged();
      const left = isSession || !canWrite ? 0 : mineBytes.byteLength;
      expect((await w.deps.notes.getUser(w.b.userId))?.bytesUsed).toBe(left);
    });

    it("export: the zip holds none of A's notes", async () => {
      const w = await world();
      await w.deps.notes.saveNote(w.b.userId, {
        id: UNKNOWN,
        body: "# Mine\nB's note",
        baseVersion: 0,
        actor: "owner",
        now: w.deps.now(),
      });
      const res = await req(w, cred, "GET", "/api/export");
      expect(res.status).toBe(200);
      const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
      expect(Object.keys(entries)).toHaveLength(1);
      expect(Object.values(entries).map((v) => strFromU8(v))).toEqual(["# Mine\nB's note"]);
    });

    it("tokens: A's are not listed and cannot be revoked", async () => {
      const w = await world();
      const list = await clean(req(w, cred, "GET", "/api/tokens"));
      if (isSession) {
        expect(list.status).toBe(200);
        const ids = (JSON.parse(list.text) as { id: string; name: string }[]).map((t) => t.id);
        expect(ids).toHaveLength(2);
        for (const id of ["token-a-extra", w.a.readTokenId, w.a.writeTokenId]) {
          expect(ids).not.toContain(id);
        }
      } else {
        expect(list.status).toBe(403);
      }

      for (const id of ["token-a-extra", w.a.readTokenId, w.a.writeTokenId]) {
        const del = await clean(req(w, cred, "DELETE", `/api/tokens/${id}`));
        expect(del.status).toBe(isSession ? 404 : 403);
      }
      await w.expectAUnchanged();
      const stillWorks = await w.app.request(`${ORIGIN}/api/notes`, {
        headers: { Authorization: `Bearer ${w.a.extraToken}` },
      });
      expect(stillWorks.status).toBe(200);

      // A new token of B's belongs to B.
      const made = await clean(req(w, cred, "POST", "/api/tokens", { name: "new", scope: "read" }));
      expect(made.status).toBe(isSession ? 200 : 403);
      await w.expectAUnchanged();
    });

    it("passkeys: A's are not listed, not offered and cannot be removed", async () => {
      const w = await world();
      const list = await clean(req(w, cred, "GET", "/api/auth/passkeys"));
      if (isSession) {
        expect(list.status).toBe(200);
        expect((JSON.parse(list.text) as { id: string }[]).map((p) => p.id)).toEqual([
          "passkey-b1",
          "passkey-b2",
        ]);
      } else {
        expect(list.status).toBe(403);
      }

      const del = await clean(req(w, cred, "DELETE", "/api/auth/passkeys/passkey-a"));
      expect(del.status).toBe(isSession ? 404 : 403);

      // Adding a passkey must not tell B which passkeys A holds.
      const options = await clean(
        req(w, cred, "POST", "/api/auth/register/options", { name: "B's new key" }),
      );
      expect(options.status).toBe(isSession ? 200 : 403);
      expect(options.text).not.toContain("passkey-a");
      if (isSession) {
        const parsed = JSON.parse(options.text) as {
          options: { excludeCredentials: { id: string }[] };
        };
        expect(parsed.options.excludeCredentials.map((c) => c.id)).toEqual([
          "passkey-b1",
          "passkey-b2",
        ]);
      }
      await w.expectAUnchanged();
    });

    it("lock: A's wraps, kid and locked notes are out of reach", async () => {
      const w = await world();
      const state = await clean(req(w, cred, "GET", "/api/lock"));
      if (isSession) {
        expect(JSON.parse(state.text)).toEqual({
          userId: w.b.userId,
          kid: null,
          wraps: [],
          lockedCount: 0,
        });
      } else {
        expect(state.status).toBe(403);
      }
      expect(state.text).not.toContain(w.kidA);

      // A's locked note is not there for B, by id, list or search.
      for (const id of [LOCKED_A, LOCKED_TRASHED_A]) {
        const got = await clean(req(w, cred, "GET", `/api/notes/${id}`));
        expect(got.status).toBe(404);
      }
      const search = await clean(req(w, cred, "GET", "/api/notes?q=locked"));
      expect(JSON.parse(search.text)).toEqual({ notes: [], nextCursor: null });

      // Nothing B sends under A's kid, wrap ids or passkey touches A.
      const tries: [string, string, Record<string, unknown>?][] = [
        ["POST", "/api/lock/wraps", wrapBody("passkey", w.kidA, { credentialId: "passkey-a" })],
        ["PUT", "/api/lock/wraps/password", wrapBody("password", w.kidA)],
        ["PUT", "/api/lock/wraps/recovery", wrapBody("recovery", w.kidA)],
        ...w.wrapsA.map((wrap): [string, string] => ["DELETE", `/api/lock/wraps/${wrap.id}`]),
        ["POST", "/api/lock/reset", { confirm: "RESET" }],
        ["PUT", `/api/notes/${LOCKED_A}`, { title: "t", locked: envelope(w.kidA), version: 1 }],
        ["PUT", `/api/notes/${LOCKED_A}`, { body: "# x", version: 1, unlock: true }],
        ["PUT", `/api/notes/${LOCKED_A}?force=1`, { body: "# x", version: 1 }],
      ];
      for (const [method, path, body] of tries) {
        const res = await clean(req(w, cred, method, path, body));
        if (path.includes("force")) {
          // A plain write: refused like a note that is not there, never as "locked".
          expect(res.status).toBe(canWrite ? 409 : 403);
          if (canWrite) expect(JSON.parse(res.text).note.userId).toBe(w.b.userId);
        } else if (!isSession) {
          expect([method, path, res.status]).toEqual([method, path, 403]);
        } else if (path === "/api/lock/reset") {
          expect(JSON.parse(res.text)).toEqual({ deleted: 0 });
        } else if (path.startsWith("/api/lock/wraps/") && method === "DELETE") {
          expect(res.status).toBe(404);
        } else if (path.endsWith(LOCKED_A)) {
          // B has no lock: a locked save needs one; a plain save is an absent-note conflict.
          expect([404, 409]).toContain(res.status);
          expect(res.text).not.toContain(w.kidA);
        } else {
          expect([method, path, res.status]).toEqual([method, path, 404]);
          expect(JSON.parse(res.text)).toEqual({ error: "not_setup" });
        }
        await w.expectAUnchanged();
      }
      if (!isSession) return;

      // Set up B's own lock: A's passkey still cannot carry one of B's wraps.
      const kidB = newKid();
      const foreign = await clean(
        req(w, cred, "POST", "/api/lock/setup", setupBody(kidB, ["passkey-a"])),
      );
      expect(JSON.parse(foreign.text)).toEqual({ error: "invalid_credential" });
      const setup = await clean(req(w, cred, "POST", "/api/lock/setup", setupBody(kidB)));
      expect(setup.status).toBe(200);
      const attach = await clean(
        req(
          w,
          cred,
          "POST",
          "/api/lock/wraps",
          wrapBody("passkey", kidB, { credentialId: "passkey-a" }),
        ),
      );
      expect(JSON.parse(attach.text)).toEqual({ error: "invalid_credential" });
      const own = await clean(
        req(
          w,
          cred,
          "POST",
          "/api/lock/wraps",
          wrapBody("passkey", kidB, { credentialId: "passkey-b1" }),
        ),
      );
      expect(own.status).toBe(200);
      for (const wrap of w.wrapsA) {
        const del = await clean(req(w, cred, "DELETE", `/api/lock/wraps/${wrap.id}`));
        expect(del.status).toBe(404);
      }
      // B locking a note under A's locked id is refused like any taken id.
      const takeover = await clean(
        req(w, cred, "PUT", `/api/notes/${LOCKED_A}`, {
          title: "mine",
          locked: envelope(kidB),
          version: 0,
        }),
      );
      expect(takeover.status).toBe(409);
      const reset = await clean(req(w, cred, "POST", "/api/lock/reset", { confirm: "RESET" }));
      expect(JSON.parse(reset.text)).toEqual({ deleted: 0 });
      const mine = JSON.parse(
        (await clean(req(w, cred, "GET", "/api/lock"))).text,
      ) as LockStateResponse;
      expect(mine).toEqual({ userId: w.b.userId, kid: null, wraps: [], lockedCount: 0 });
      await w.expectAUnchanged();
    });

    it("mcp: no tool sees or changes A's note", async () => {
      const w = await world();
      if (isSession) {
        // A session never opens the MCP endpoint.
        const res = await w.app.request(`${ORIGIN}/mcp`, {
          method: "POST",
          headers: { Cookie: w.b.cookie, Origin: ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        expect(res.status).toBe(401);
        return;
      }
      const token = w.b[cred];

      for (const query of [SECRET, "Alpha", "zebra", ""]) {
        for (const folder of [undefined, "Shared", FOLDER_A]) {
          const found = await tool(w, token, "search_notes", {
            query,
            ...(folder ? { folder } : {}),
          });
          expect(found.isError).toBeFalsy();
          expect(JSON.parse(found.content[0]?.text ?? "")).toEqual({ notes: [], nextCursor: null });
        }
      }

      const got = await tool(w, token, "get_note", { id: NOTE_A });
      expect(got.isError).toBe(true);
      const gotUnknown = await tool(w, token, "get_note", { id: UNKNOWN });
      expect(got.content).toEqual(gotUnknown.content);
      const gotLocked = await tool(w, token, "get_note", { id: LOCKED_A });
      expect(gotLocked.content).toEqual(gotUnknown.content);
      if (canWrite) {
        const lockedUpdate = await tool(w, token, "update_note", {
          id: LOCKED_A,
          body: "# x",
          version: 1,
        });
        expect(lockedUpdate.content[0]?.text).toBe("Note not found");
        const lockedAppend = await tool(w, token, "append_to_note", { id: LOCKED_A, text: "x" });
        expect(lockedAppend.content[0]?.text).toBe("Note not found");
      }

      for (const version of [1, 2, 99]) {
        const updated = await tool(w, token, "update_note", {
          id: NOTE_A,
          body: "# Taken over",
          version,
        });
        expect(updated.isError, `update version ${version}`).toBe(true);
        if (canWrite) expect(updated.content[0]?.text).toBe("Note not found");
        await w.expectAUnchanged();
      }

      const appended = await tool(w, token, "append_to_note", { id: NOTE_A, text: "from B" });
      expect(appended.isError).toBe(true);
      if (canWrite) expect(appended.content[0]?.text).toBe("Note not found");
      await w.expectAUnchanged();

      const created = await tool(w, token, "create_note", { body: "# B's own" });
      expect(created.isError ?? false).toBe(!canWrite);
      await w.expectAUnchanged();
      expect(await w.deps.notes.countNotes(w.b.userId)).toBe(canWrite ? 1 : 0);
    });
  },
);

describe("the other way round", () => {
  it("A cannot reach B's note or file either, and each sees only their own", async () => {
    const w = await world();
    const noteB = "00000000-0000-4000-8000-00000000000b";
    const put = await req(w, "writeToken", "PUT", `/api/notes/${noteB}`, {
      body: "# Beta\nmarimba",
      version: 0,
    });
    expect(put.status).toBe(200);
    await req(w, "writeToken", "PUT", "/api/files/b.txt", new TextEncoder().encode("b"));

    const asA = { Cookie: w.a.cookie, Origin: ORIGIN };
    expect((await w.app.request(`${ORIGIN}/api/notes/${noteB}`, { headers: asA })).status).toBe(
      404,
    );
    expect((await w.app.request(`${ORIGIN}/files/b.txt`, { headers: asA })).status).toBe(404);
    const search = await w.app.request(`${ORIGIN}/api/notes?q=marimba`, { headers: asA });
    expect(((await search.json()) as { notes: unknown[] }).notes).toEqual([]);
    const listA = await w.app.request(`${ORIGIN}/api/notes`, { headers: asA });
    expect(((await listA.json()) as { notes: { id: string }[] }).notes.map((n) => n.id)).toEqual([
      LOCKED_A,
      NOTE_A,
    ]);
    // B's deleted note stays in B's Recently deleted.
    await w.app.request(`${ORIGIN}/api/notes/${noteB}`, {
      method: "DELETE",
      headers: { Cookie: w.b.cookie, Origin: ORIGIN },
    });
    const trashA = await w.app.request(`${ORIGIN}/api/trash`, { headers: asA });
    expect(
      ((await trashA.json()) as { notes: { id: string }[] }).notes.map((n) => n.id).sort(),
    ).toEqual([TRASHED_A, LOCKED_TRASHED_A].sort());
    const restoreB = await w.app.request(`${ORIGIN}/api/notes/${noteB}/restore`, {
      method: "POST",
      headers: asA,
    });
    expect(restoreB.status).toBe(404);
    expect((await w.deps.notes.getNoteAny(w.b.userId, noteB))?.deletedAt).not.toBeNull();
    const filesA = await w.app.request(`${ORIGIN}/api/files`, { headers: asA });
    expect(((await filesA.json()) as { keys: string[] }).keys).toEqual([FILE_A]);
  });

  it("a session cookie of one user never resolves to another", async () => {
    const w = await world();
    const hashA = await hashToken(w.a.cookie.split("=")[1] ?? "");
    const hashB = await hashToken(w.b.cookie.split("=")[1] ?? "");
    expect(await w.deps.notes.getSession(hashA, w.deps.now())).toEqual({ userId: w.a.userId });
    expect(await w.deps.notes.getSession(hashB, w.deps.now())).toEqual({ userId: w.b.userId });
  });
});

describe("hosted: user B cannot reach user A's account or billing", () => {
  const H = HOSTED_APP_URL;

  async function hostedPair() {
    const w = await hostedWorld();
    const a = await w.paidUser("a");
    const b = await w.paidUser("b");
    const keyA = await w.addKey(a.user.id);
    const keyB = await w.addKey(b.user.id);
    const now = w.deps.now();
    await w.deps.notes.saveNote(a.user.id, {
      id: NOTE_A,
      body: BODY_A,
      baseVersion: 0,
      actor: "owner",
      now,
    });
    const stored = await w.deps.files.put(
      a.user.id,
      FILE_A,
      new TextEncoder().encode(FILE_A_TEXT).buffer,
      "text/plain",
    );
    await w.deps.notes.addBytes(a.user.id, stored.size);
    const token = newToken();
    await w.deps.notes.createToken({
      id: "token-a",
      userId: a.user.id,
      name: "A",
      hash: await token.hash,
      scope: "write",
      now,
    });

    async function snapshotA() {
      const file = await w.deps.files.get(a.user.id, FILE_A);
      return {
        user: await w.deps.notes.getUser(a.user.id),
        note: await w.deps.notes.getNoteAny(a.user.id, NOTE_A),
        file: file ? await new Response(file.body).text() : null,
        tokens: (await w.deps.notes.listTokens(a.user.id)).map((t) => [t.id, t.revokedAt]),
        passkeys: (await w.deps.notes.listPasskeys(a.user.id)).map((p) => p.id),
        session: await w.deps.notes.getSession(
          await hashToken(a.cookie.split("=")[1] ?? ""),
          w.deps.now(),
        ),
        tombstone: await w.accounts.isDeletedCustomer("cus_a"),
      };
    }
    const before = await snapshotA();
    expect(before.note?.body).toBe(BODY_A);
    expect(before.session).toEqual({ userId: a.user.id });
    // What B would send to point a request at A.
    const aim = { userId: a.user.id, customerId: "cus_a", email: "a@test.dev" };
    return {
      w,
      a: { ...a, key: keyA },
      b: { ...b, key: keyB },
      aim,
      async expectAUnchanged() {
        expect(await snapshotA()).toEqual(before);
      },
    };
  }

  it("renew: B's checkout is for B, whatever the body names", async () => {
    const { w, a, b, aim, expectAUnchanged } = await hostedPair();
    const res = await w.post("/api/hosted/renew", aim, { cookie: b.cookie });
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(url).not.toContain("cus_a");
    const checkouts = [...w.billing.checkouts.values()];
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]).toMatchObject({ userId: b.user.id, customerId: "cus_b" });

    // Paid and brought back by B, it extends B and only B.
    const id = url.split("/").pop() ?? "";
    w.billing.pay(id, {
      customerId: "cus_b",
      subscriptionId: "sub_b2",
      paidUntil: w.deps.now() + 3 * YEAR,
    });
    const back = await w.post(
      "/api/hosted/welcome",
      { session: id, ...aim },
      { cookie: `${b.cookie}; ${cookieFrom(res, "apunte_checkout")}` },
    );
    expect(await back.json()).toEqual({ renewed: true });
    expect((await w.deps.notes.getUser(b.user.id))?.paidUntil).toBe(w.deps.now() + 3 * YEAR);
    expect(a.user.paidUntil).toBe(w.deps.now() + YEAR);
    await expectAUnchanged();
  });

  it("renew: B cannot finish a renewal that A started", async () => {
    const { w, a, b, expectAUnchanged } = await hostedPair();
    const mine = await w.post("/api/hosted/renew", {}, { cookie: b.cookie });
    const theirs = await w.post("/api/hosted/renew", {}, { cookie: a.cookie });
    const idA = ((await theirs.json()) as { url: string }).url.split("/").pop() ?? "";
    w.billing.pay(idA, {
      customerId: "cus_a",
      subscriptionId: "sub_a2",
      paidUntil: w.deps.now() + 3 * YEAR,
    });
    for (const cookie of [b.cookie, `${b.cookie}; ${cookieFrom(mine, "apunte_checkout")}`]) {
      const res = await w.post("/api/hosted/welcome", { session: idA }, { cookie });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_link" });
    }
    await expectAUnchanged();
  });

  it("portal: B gets B's portal, never A's", async () => {
    const { w, b, aim, expectAUnchanged } = await hostedPair();
    const res = await w.post("/api/hosted/portal", aim, { cookie: b.cookie });
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(url).toContain("/portal/cus_b?");
    expect(url).not.toContain("cus_a");
    await expectAUnchanged();
  });

  it("delete-account: A's passkey does not let B's session delete anything", async () => {
    const { w, a, b, aim, expectAUnchanged } = await hostedPair();
    const res = await w.post(
      "/api/hosted/delete-account",
      { challengeId: await w.challenge(), response: { id: a.key }, ...aim },
      { cookie: b.cookie },
    );
    expect(res.status).toBe(401);
    expect(w.verifyAuthentication).not.toHaveBeenCalled();
    expect(await w.deps.notes.getUser(b.user.id)).not.toBeNull();
    expect(w.billing.cancelled).toEqual([]);
    await expectAUnchanged();
  });

  it("delete-account: B deleting B leaves A's account, data and subscription alone", async () => {
    const { w, a, b, aim, expectAUnchanged } = await hostedPair();
    const res = await w.post(
      "/api/hosted/delete-account",
      { challengeId: await w.challenge(), response: { id: b.key }, ...aim },
      { cookie: b.cookie },
    );
    expect(res.status).toBe(204);
    expect(await w.deps.notes.getUser(b.user.id)).toBeNull();
    expect(w.billing.cancelled).toEqual(["sub_b"]);
    expect(await w.accounts.isDeletedCustomer("cus_b")).toBe(true);
    await expectAUnchanged();
    const note = await w.app.request(`${H}/api/notes/${NOTE_A}`, {
      headers: { Cookie: a.cookie },
    });
    expect(note.status).toBe(200);
  });

  it("no hosted answer to B carries A's data", async () => {
    const { w, b, aim } = await hostedPair();
    for (const path of [
      "renew",
      "portal",
      "delete-account",
      "welcome",
      "claim",
      "recover",
      "signin-link",
      "signin",
    ]) {
      const res = await w.post(`/api/hosted/${path}`, aim, { cookie: b.cookie });
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("a@test.dev");
      expect(text).not.toContain("cus_a");
      expect(res.headers.getSetCookie().join(";")).not.toContain("apunte_claim");
      expect(cookieFrom(res, "apunte_session")).toBe("");
    }
  });
});
