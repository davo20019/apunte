import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { hashToken, newToken } from "../../src/server/auth/tokens.js";
import { addUser, testApp } from "./helpers.js";

// Every route the app registers, and how this file covers it. The first test
// fails when a route exists that is not named here: add it, then add its checks.
//   notes     - reads and writes a user's notes
//   files     - reads and writes a user's files
//   settings  - tokens and passkeys, session only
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
  "GET /api/export": "notes",
  "GET /api/files": "files",
  "PUT /api/files/*": "files",
  "DELETE /api/files/*": "files",
  "GET /files/*": "files",
  "ALL /mcp": "notes",
  "ALL /api/*": "guard",
};

// Every MCP tool in mcp.ts.
const TOOLS = ["append_to_note", "create_note", "get_note", "search_notes", "update_note"];

const ORIGIN = "https://apunte.example";
const NOTE_A = "00000000-0000-4000-8000-00000000000a";
const UNKNOWN = "00000000-0000-4000-8000-0000000000ff";
const FILE_A = "private/a.txt";
const SECRET = "xylophone";
const BODY_A = `# Alpha plans\n${SECRET} zebra`;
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
    now,
  });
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
      count: await deps.notes.countNotes(a.userId),
      file: file ? await new Response(file.body).text() : null,
      fileType: file?.contentType,
      user: await deps.notes.getUser(a.userId),
      tokens: (await deps.notes.listTokens(a.userId)).map((t) => [t.id, t.revokedAt]),
      passkeys: (await deps.notes.listPasskeys(a.userId)).map((p) => p.id),
    };
  }
  const before = await snapshotA();
  expect(before.note?.body).toBe(BODY_A);
  expect(before.file).toBe(FILE_A_TEXT);

  return {
    app,
    deps,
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
      for (const path of ["/api/notes", `/api/notes?q=${SECRET}`, "/api/notes?q=Alpha"]) {
        const res = await clean(req(w, cred, "GET", path));
        expect(res.status).toBe(200);
        expect(JSON.parse(res.text)).toEqual({ notes: [], nextCursor: null });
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

      const del = await clean(req(w, cred, "DELETE", `/api/files/${FILE_A}`));
      expect(del.status).toBe(canWrite ? 204 : 403);
      // Once more, now that B has nothing under the key.
      const again = await clean(req(w, cred, "DELETE", `/api/files/${FILE_A}`));
      expect(again.status).toBe(canWrite ? 204 : 403);
      await w.expectAUnchanged();
      expect((await w.deps.notes.getUser(w.b.userId))?.bytesUsed).toBe(0);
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

      for (const query of [SECRET, "Alpha", "zebra"]) {
        const found = await tool(w, token, "search_notes", { query });
        expect(found.isError).toBeFalsy();
        expect(JSON.parse(found.content[0]?.text ?? "")).toEqual({ notes: [], nextCursor: null });
      }

      const got = await tool(w, token, "get_note", { id: NOTE_A });
      expect(got.isError).toBe(true);
      const gotUnknown = await tool(w, token, "get_note", { id: UNKNOWN });
      expect(got.content).toEqual(gotUnknown.content);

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
      NOTE_A,
    ]);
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
