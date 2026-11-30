import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Note, NoteSummary } from "../../src/server/types.js";
import type { LockStateResponse } from "../../src/shared/lock.js";
import { addUser, testApp } from "./helpers.js";
import { hostedTestApp } from "./hosted-helpers.js";
import { b64, envelope, newKid, setupBody, wrapBody, wrapped } from "./lock-fixtures.js";

const ORIGIN = "https://apunte.example";
const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const ID3 = "33333333-3333-4333-8333-333333333333";

type App = Awaited<ReturnType<typeof testApp>>["app"];
type Auth = { cookie: string } | { token: string };

function call(
  app: App,
  auth: Auth,
  method: string,
  path: string,
  body?: unknown,
  origin = ORIGIN,
): Promise<Response> | Response {
  const headers: Record<string, string> =
    "cookie" in auth
      ? { Cookie: auth.cookie, Origin: origin }
      : { Authorization: `Bearer ${auth.token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return app.request(`${origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json<T>(res: Response | Promise<Response>): Promise<{ status: number; body: T }> {
  const r = await res;
  const text = await r.text();
  return { status: r.status, body: (text ? JSON.parse(text) : null) as T };
}

async function world() {
  const t = await testApp();
  const s = { cookie: t.cookie };
  for (const id of ["cred-1", "cred-2"]) {
    await t.deps.notes.addPasskey({
      id,
      userId: t.userId,
      publicKey: new Uint8Array([1]),
      counter: 0,
      name: id,
      createdAt: t.deps.now(),
    });
  }
  return { ...t, s };
}

async function setUp(app: App, s: Auth, passkeys: string[] = []) {
  const kid = newKid();
  const res = await json<LockStateResponse>(
    call(app, s, "POST", "/api/lock/setup", setupBody(kid, passkeys)),
  );
  expect(res.status).toBe(200);
  return { kid, state: res.body };
}

function putLocked(
  app: App,
  s: Auth,
  id: string,
  kid: string,
  version: number,
  extra: Record<string, unknown> = {},
) {
  return call(app, s, "PUT", `/api/notes/${id}`, {
    title: "Bank login",
    locked: envelope(kid),
    version,
    ...extra,
  });
}

describe("lock state", () => {
  it("starts empty, and only a same-origin session reaches it", async () => {
    const { app, s, userId, readToken, writeToken } = await world();
    expect(await json(call(app, s, "GET", "/api/lock"))).toEqual({
      status: 200,
      body: { userId, kid: null, wraps: [], lockedCount: 0 },
    });
    for (const token of [readToken, writeToken]) {
      for (const [method, path] of [
        ["GET", "/api/lock"],
        ["POST", "/api/lock/setup"],
        ["POST", "/api/lock/wraps"],
        ["PUT", "/api/lock/wraps/password"],
        ["PUT", "/api/lock/wraps/recovery"],
        ["DELETE", "/api/lock/wraps/x"],
        ["POST", "/api/lock/reset"],
      ] as const) {
        const res = await call(app, { token }, method, path, method === "GET" ? undefined : {});
        expect([method, path, res.status]).toEqual([method, path, 403]);
      }
    }
    const foreign = await app.request(`${ORIGIN}/api/lock/reset`, {
      method: "POST",
      headers: { Cookie: s.cookie, Origin: "https://evil.example" },
      body: JSON.stringify({ confirm: "RESET" }),
    });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: "bad_origin" });
  });
});

describe("POST /api/lock/setup", () => {
  it("stores password, recovery and passkey wraps under one kid, once", async () => {
    const { app, s, userId } = await world();
    const kid = newKid();
    const body = setupBody(kid, ["cred-1"]);
    const res = await json<LockStateResponse>(call(app, s, "POST", "/api/lock/setup", body));
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(userId);
    expect(res.body.kid).toBe(kid);
    expect(res.body.lockedCount).toBe(0);
    expect(res.body.wraps.map((w) => w.kind).sort()).toEqual(["passkey", "password", "recovery"]);
    for (const w of res.body.wraps) {
      expect(w).not.toHaveProperty("userId");
      const sent = body.wraps.find((b) => b.id === w.id);
      expect(w).toMatchObject({
        kid,
        salt: sent?.salt,
        wrapped: sent?.wrapped,
        params: sent?.params,
        credentialId: sent?.credentialId ?? null,
      });
    }
    expect(await json(call(app, s, "GET", "/api/lock"))).toEqual(res);

    // A second setup, under any kid, is refused and changes nothing.
    for (const again of [setupBody(newKid()), setupBody(kid)]) {
      expect(await json(call(app, s, "POST", "/api/lock/setup", again))).toEqual({
        status: 409,
        body: { error: "already_setup" },
      });
    }
    expect(await json(call(app, s, "GET", "/api/lock"))).toEqual(res);
  });

  it("lets exactly one of two racing setups win", async () => {
    const { app, s, deps, userId } = await world();
    const bodies = [setupBody(newKid(), ["cred-1"]), setupBody(newKid(), ["cred-2"])];
    const results = await Promise.all(
      bodies.map((b) => json(call(app, s, "POST", "/api/lock/setup", b))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const wraps = await deps.notes.listLockWraps(userId);
    expect(wraps).toHaveLength(3);
    expect(new Set(wraps.map((w) => w.kid)).size).toBe(1);
    const winner = bodies[results.findIndex((r) => r.status === 200)];
    expect(wraps.map((w) => w.id).sort()).toEqual(winner?.wraps.map((w) => w.id).sort());
  });

  it("refuses incomplete, weak, malformed or foreign wraps", async () => {
    const { app, s, deps, userId } = await world();
    const other = await addUser(deps);
    await deps.notes.addPasskey({
      id: "cred-other",
      userId: other.userId,
      publicKey: new Uint8Array([2]),
      counter: 0,
      name: "theirs",
      createdAt: deps.now(),
    });
    const kid = newKid();
    const pw = () => wrapBody("password", kid);
    const rc = () => wrapBody("recovery", kid);
    const cases: [string, unknown, string][] = [
      ["no recovery", { kid, wraps: [pw()] }, "invalid_wraps"],
      ["no password", { kid, wraps: [rc()] }, "invalid_wraps"],
      ["two passwords", { kid, wraps: [pw(), pw(), rc()] }, "invalid_wraps"],
      ["no wraps", { kid, wraps: [] }, "invalid_wraps"],
      ["bad kid", { kid: "short", wraps: [pw(), rc()] }, "invalid_input"],
      ["kid with bar", { kid: "aaaaaaaa|b", wraps: [pw(), rc()] }, "invalid_input"],
      ["wraps not an array", { kid, wraps: {} }, "invalid_input"],
      [
        "wrap under another kid",
        { kid, wraps: [pw(), wrapBody("recovery", newKid())] },
        "invalid_wrap",
      ],
      [
        "weak iterations",
        {
          kid,
          wraps: [
            wrapBody("password", kid, { params: { kdf: "pbkdf2-sha256", iterations: 599_999 } }),
            rc(),
          ],
        },
        "invalid_wrap",
      ],
      [
        "other kdf",
        {
          kid,
          wraps: [wrapBody("password", kid, { params: { kdf: "md5", iterations: 600_000 } }), rc()],
        },
        "invalid_wrap",
      ],
      [
        "no params",
        { kid, wraps: [wrapBody("password", kid, { params: null }), rc()] },
        "invalid_wrap",
      ],
      [
        "short salt",
        { kid, wraps: [wrapBody("password", kid, { salt: b64(15) }), rc()] },
        "invalid_wrap",
      ],
      [
        "bad salt",
        { kid, wraps: [pw(), wrapBody("recovery", kid, { salt: "!!!" })] },
        "invalid_wrap",
      ],
      [
        "bad wrapped",
        {
          kid,
          wraps: [
            pw(),
            wrapBody("recovery", kid, { wrapped: JSON.stringify({ iv: b64(8), ct: b64(48) }) }),
          ],
        },
        "invalid_wrap",
      ],
      [
        "unknown kind",
        { kid, wraps: [pw(), rc(), wrapBody("password", kid, { kind: "pin" })] },
        "invalid_wrap",
      ],
      [
        "recovery with a credential",
        { kid, wraps: [pw(), wrapBody("recovery", kid, { credentialId: "cred-1" })] },
        "invalid_wrap",
      ],
      [
        "passkey without a credential",
        { kid, wraps: [pw(), rc(), wrapBody("passkey", kid, { credentialId: "" })] },
        "invalid_wrap",
      ],
      [
        "unknown passkey",
        { kid, wraps: [pw(), rc(), wrapBody("passkey", kid, { credentialId: "nope" })] },
        "invalid_credential",
      ],
      [
        "another user's passkey",
        { kid, wraps: [pw(), rc(), wrapBody("passkey", kid, { credentialId: "cred-other" })] },
        "invalid_credential",
      ],
      [
        "same passkey twice",
        {
          kid,
          wraps: [
            pw(),
            rc(),
            wrapBody("passkey", kid, { credentialId: "cred-1" }),
            wrapBody("passkey", kid, { credentialId: "cred-1" }),
          ],
        },
        "invalid_wraps",
      ],
    ];
    for (const [label, body, error] of cases) {
      const res = await json(call(app, s, "POST", "/api/lock/setup", body));
      expect([label, res.status, res.body]).toEqual([label, 400, { error }]);
    }
    const bad = await app.request(`${ORIGIN}/api/lock/setup`, {
      method: "POST",
      headers: { Cookie: s.cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(bad.status).toBe(400);
    expect(await deps.notes.listLockWraps(userId)).toEqual([]);
  });
});

describe("passkey wraps", () => {
  it("adds one per owned passkey under the active kid, and deletes only passkey wraps", async () => {
    const { app, s, deps } = await world();
    const other = await addUser(deps);
    await deps.notes.addPasskey({
      id: "cred-other",
      userId: other.userId,
      publicKey: new Uint8Array([2]),
      counter: 0,
      name: "theirs",
      createdAt: deps.now(),
    });
    const early = await json(
      call(
        app,
        s,
        "POST",
        "/api/lock/wraps",
        wrapBody("passkey", newKid(), { credentialId: "cred-1" }),
      ),
    );
    expect(early).toEqual({ status: 404, body: { error: "not_setup" } });

    const { kid, state } = await setUp(app, s);
    const add = (extra: Record<string, unknown>, k = kid) =>
      json<LockStateResponse>(
        call(app, s, "POST", "/api/lock/wraps", wrapBody("passkey", k, extra)),
      );

    const added = await add({ credentialId: "cred-1" });
    expect(added.status).toBe(200);
    expect(added.body.wraps).toHaveLength(3);
    const passkeyWrap = added.body.wraps.find((w) => w.kind === "passkey");
    expect(passkeyWrap?.credentialId).toBe("cred-1");

    expect(await add({ credentialId: "cred-1" })).toEqual({
      status: 409,
      body: { error: "wrap_exists" },
    });
    expect(await add({ credentialId: "cred-2" }, newKid())).toEqual({
      status: 409,
      body: { error: "kid_mismatch" },
    });
    expect(await add({ credentialId: "cred-other" })).toEqual({
      status: 400,
      body: { error: "invalid_credential" },
    });
    expect(await add({ credentialId: "unknown" })).toEqual({
      status: 400,
      body: { error: "invalid_credential" },
    });
    const notPasskey = await json(
      call(app, s, "POST", "/api/lock/wraps", wrapBody("password", kid)),
    );
    expect(notPasskey).toEqual({ status: 400, body: { error: "invalid_wrap" } });

    // Password and recovery wraps stay; only PUT replaces them and reset clears them.
    for (const w of state.wraps) {
      expect(await json(call(app, s, "DELETE", `/api/lock/wraps/${w.id}`))).toEqual({
        status: 409,
        body: { error: "last_wrap" },
      });
    }
    const del = await call(app, s, "DELETE", `/api/lock/wraps/${passkeyWrap?.id}`);
    expect(del.status).toBe(204);
    expect((await call(app, s, "DELETE", `/api/lock/wraps/${passkeyWrap?.id}`)).status).toBe(404);
    const after = await json<LockStateResponse>(call(app, s, "GET", "/api/lock"));
    expect(after.body.wraps.map((w) => w.kind).sort()).toEqual(["password", "recovery"]);
  });

  it("removing a passkey removes its wrap in the same step", async () => {
    const { app, s, deps, userId } = await world();
    await setUp(app, s, ["cred-1", "cred-2"]);
    const res = await call(app, s, "DELETE", "/api/auth/passkeys/cred-1");
    expect(res.status).toBe(204);
    const wraps = await deps.notes.listLockWraps(userId);
    expect(wraps.map((w) => w.credentialId).sort()).toEqual([null, null, "cred-2"].sort());
    expect((await deps.notes.listPasskeys(userId)).map((p) => p.id)).toEqual(["cred-2"]);
  });
});

describe("replacing the password and recovery wraps", () => {
  it("swaps the one wrap atomically and checks the kid and params", async () => {
    const { app, s } = await world();
    const kid = newKid();
    expect(
      await json(call(app, s, "PUT", "/api/lock/wraps/password", wrapBody("password", kid))),
    ).toEqual({ status: 404, body: { error: "not_setup" } });

    const { state } = await setUp(app, s, ["cred-1"]);
    const active = state.kid ?? "";
    for (const kind of ["password", "recovery"] as const) {
      const before = state.wraps.find((w) => w.kind === kind);
      const next = wrapBody(kind, active);
      const res = await json<LockStateResponse>(
        call(app, s, "PUT", `/api/lock/wraps/${kind}`, next),
      );
      expect(res.status).toBe(200);
      const mine = res.body.wraps.filter((w) => w.kind === kind);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ id: next.id, salt: next.salt, wrapped: next.wrapped });
      expect(res.body.wraps.some((w) => w.id === before?.id)).toBe(false);
      expect(res.body.wraps).toHaveLength(3);
      // Same request again is harmless.
      expect((await call(app, s, "PUT", `/api/lock/wraps/${kind}`, next)).status).toBe(200);

      expect(
        await json(call(app, s, "PUT", `/api/lock/wraps/${kind}`, wrapBody(kind, newKid()))),
      ).toEqual({ status: 409, body: { error: "kid_mismatch" } });
    }
    const weak = wrapBody("password", active, {
      params: { kdf: "pbkdf2-sha256", iterations: 1000 },
    });
    expect(await json(call(app, s, "PUT", "/api/lock/wraps/password", weak))).toEqual({
      status: 400,
      body: { error: "invalid_wrap" },
    });
    const short = wrapBody("recovery", active, { salt: b64(8) });
    expect((await call(app, s, "PUT", "/api/lock/wraps/recovery", short)).status).toBe(400);
    // The body's kind must match the route.
    const swapped = wrapBody("recovery", active);
    expect((await call(app, s, "PUT", "/api/lock/wraps/password", swapped)).status).toBe(400);
    const final = await json<LockStateResponse>(call(app, s, "GET", "/api/lock"));
    expect(final.body.wraps).toHaveLength(3);
  });
});

describe("locked notes through PUT /api/notes/:id", () => {
  it("stores only the title in body and search, and never echoes a snippet", async () => {
    const { app, s, deps, userId, readToken } = await world();
    expect(await json(putLocked(app, s, ID1, newKid(), 0))).toEqual({
      status: 409,
      body: { error: "lock_not_setup" },
    });
    const { kid } = await setUp(app, s);

    // A plain note with a secret, then locked.
    const plain = await json<Note>(
      call(app, s, "PUT", `/api/notes/${ID1}`, {
        body: "# Bank login\nzanzibar hunter2",
        version: 0,
      }),
    );
    expect(plain.status).toBe(200);
    const env1 = envelope(kid);
    const locked = await json<Note>(
      call(app, s, "PUT", `/api/notes/${ID1}`, {
        title: "  Bank login  ",
        locked: env1,
        version: 1,
        path: "Money",
      }),
    );
    expect(locked.status).toBe(200);
    expect(locked.body).toMatchObject({
      id: ID1,
      title: "Bank login",
      body: "Bank login",
      locked: env1,
      version: 2,
      path: "Money",
    });

    const row = await env.DB.prepare("SELECT title, body, locked FROM notes WHERE id = ?")
      .bind(ID1)
      .first<{ title: string; body: string; locked: string }>();
    expect(row).toEqual({ title: "Bank login", body: "Bank login", locked: env1 });

    const search = async (q: string) =>
      (await json<{ notes: NoteSummary[] }>(call(app, s, "GET", `/api/notes?q=${q}`))).body.notes;
    expect(await search("zanzibar")).toEqual([]);
    expect(await search("hunter2")).toEqual([]);
    const hits = await search("Bank");
    expect(hits.map((n) => [n.id, n.locked, n.snippet])).toEqual([[ID1, true, ""]]);
    const list = (await json<{ notes: NoteSummary[] }>(call(app, s, "GET", "/api/notes"))).body;
    expect(list.notes[0]).toMatchObject({ id: ID1, locked: true, snippet: "" });

    // Readers, the CLI exporter among them, get the envelope as stored.
    const asToken = await json<Note>(call(app, { token: readToken }, "GET", `/api/notes/${ID1}`));
    expect(asToken.body.locked).toBe(env1);
    expect(asToken.body.body).toBe("Bank login");

    // Moving while locked re-sends the same envelope.
    const moved = await json<Note>(
      call(app, s, "PUT", `/api/notes/${ID1}`, {
        title: "Bank login",
        locked: env1,
        version: 2,
        path: null,
      }),
    );
    expect(moved.body).toMatchObject({ path: null, locked: env1, version: 3 });

    // A new note may be locked from its first save.
    const fresh = await json<Note>(putLocked(app, s, ID2, kid, 0));
    expect(fresh.body).toMatchObject({ version: 1, title: "Bank login", body: "Bank login" });
    expect(await deps.notes.countLockedNotes(userId)).toBe(2);
  });

  it("validates the title, the envelope and its kid", async () => {
    const { app, s } = await world();
    const { kid } = await setUp(app, s);
    const cases: [Record<string, unknown>, number, string][] = [
      [{ title: "a\nb", locked: envelope(kid), version: 0 }, 400, "invalid_title"],
      [{ title: "x".repeat(201), locked: envelope(kid), version: 0 }, 400, "invalid_title"],
      [{ locked: envelope(kid), version: 0 }, 400, "invalid_title"],
      [{ title: "t", locked: "not json", version: 0 }, 400, "invalid_envelope"],
      [
        { title: "t", locked: JSON.stringify({ v: 2, kid, iv: b64(12), ct: b64(32) }), version: 0 },
        400,
        "invalid_envelope",
      ],
      [
        { title: "t", locked: JSON.stringify({ v: 1, kid, iv: b64(12), ct: b64(8) }), version: 0 },
        400,
        "invalid_envelope",
      ],
      [{ title: "t", locked: { v: 1 }, version: 0 }, 400, "invalid_envelope"],
      [{ title: "t", locked: envelope(newKid()), version: 0 }, 409, "stale_kid"],
      [{ title: "t", locked: envelope(kid), body: "# t", version: 0 }, 400, "invalid_input"],
      [{ title: "t", locked: envelope(kid), unlock: true, version: 0 }, 400, "invalid_input"],
      [{ body: "# t", unlock: "yes", version: 0 }, 400, "invalid_input"],
    ];
    for (const [body, status, error] of cases) {
      const res = await json(call(app, s, "PUT", `/api/notes/${ID1}`, body));
      expect([res.status, res.body]).toEqual([status, { error }]);
    }
    // An empty title is "Untitled".
    const untitled = await json<Note>(
      call(app, s, "PUT", `/api/notes/${ID1}`, { title: "  ", locked: envelope(kid), version: 0 }),
    );
    expect(untitled.body.title).toBe("Untitled");
  });

  it("refuses a plain body over a locked note unless the session unlocks it", async () => {
    const { app, s, deps, userId, readToken, writeToken } = await world();
    const { kid } = await setUp(app, s);
    await putLocked(app, s, ID1, kid, 0);
    const before = await deps.notes.getNoteAny(userId, ID1);

    // Tokens may never lock, unlock or write a locked note, force or not.
    const write = { token: writeToken };
    expect(await json(putLocked(app, write, ID2, kid, 0))).toEqual({
      status: 403,
      body: { error: "session_required" },
    });
    expect(
      await json(
        call(app, write, "PUT", `/api/notes/${ID1}`, { body: "# x", version: 1, unlock: true }),
      ),
    ).toEqual({ status: 403, body: { error: "session_required" } });
    for (const [auth, path, version] of [
      [write, `/api/notes/${ID1}`, 1],
      [write, `/api/notes/${ID1}`, 0],
      [write, `/api/notes/${ID1}`, 7],
      [write, `/api/notes/${ID1}?force=1`, 1],
      [write, `/api/notes/${ID1}?force=1`, 0],
      [s, `/api/notes/${ID1}`, 1],
      [s, `/api/notes/${ID1}`, 0],
    ] as const) {
      const res = await json(call(app, auth, "PUT", path, { body: "# Leaked\nplain", version }));
      expect([path, version, res.status, res.body]).toEqual([
        path,
        version,
        409,
        { error: "locked" },
      ]);
    }
    expect(
      (
        await call(app, { token: readToken }, "PUT", `/api/notes/${ID1}`, {
          body: "# x",
          version: 1,
        })
      ).status,
    ).toBe(403);
    expect(await deps.notes.getNoteAny(userId, ID1)).toEqual(before);

    // A stale unlock is a normal conflict carrying the locked note.
    const stale = await json<{ error: string; note: Note }>(
      call(app, s, "PUT", `/api/notes/${ID1}`, { body: "# Plain again", version: 9, unlock: true }),
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("conflict");
    expect(stale.body.note.locked).toBe(before?.locked);

    const unlocked = await json<Note>(
      call(app, s, "PUT", `/api/notes/${ID1}`, {
        body: "# Plain again\nvisible",
        version: 1,
        unlock: true,
      }),
    );
    expect(unlocked.status).toBe(200);
    expect(unlocked.body).toMatchObject({
      locked: null,
      body: "# Plain again\nvisible",
      version: 2,
    });
    const hits = await json<{ notes: NoteSummary[] }>(call(app, s, "GET", "/api/notes?q=visible"));
    expect(hits.body.notes.map((n) => [n.id, n.locked])).toEqual([[ID1, false]]);
    // Now plain, tokens may write it again.
    expect(
      (await call(app, write, "PUT", `/api/notes/${ID1}`, { body: "# Agent", version: 2 })).status,
    ).toBe(200);
  });

  it("force never overwrites or undeletes a locked note in Recently deleted", async () => {
    const { app, s, deps, userId, writeToken } = await world();
    const { kid } = await setUp(app, s);
    await putLocked(app, s, ID1, kid, 0);
    await call(app, s, "DELETE", `/api/notes/${ID1}`);
    const before = await deps.notes.getNoteAny(userId, ID1);
    expect(before?.deletedAt).not.toBeNull();
    const res = await json(
      call(app, { token: writeToken }, "PUT", `/api/notes/${ID1}?force=1`, {
        body: "# x",
        version: 0,
      }),
    );
    expect(res).toEqual({ status: 409, body: { error: "locked" } });
    expect(await deps.notes.getNoteAny(userId, ID1)).toEqual(before);
    // Restoring keeps the envelope and bumps the version.
    const restored = await json<Note>(call(app, s, "POST", `/api/notes/${ID1}/restore`));
    expect(restored.body).toMatchObject({ locked: before?.locked, version: 2, deletedAt: null });
  });
});

describe("POST /api/lock/reset", () => {
  it("needs RESET, erases live and deleted locked notes, then the wraps", async () => {
    const { app, s, deps, userId } = await world();
    const { kid } = await setUp(app, s, ["cred-1"]);
    await putLocked(app, s, ID1, kid, 0);
    await putLocked(app, s, ID2, kid, 0);
    await call(app, s, "DELETE", `/api/notes/${ID2}`);
    await call(app, s, "PUT", `/api/notes/${ID3}`, { body: "# Plain\nstays", version: 0 });
    const state = await json<LockStateResponse>(call(app, s, "GET", "/api/lock"));
    expect(state.body.lockedCount).toBe(2);

    for (const body of [undefined, {}, { confirm: "reset" }, { confirm: true }]) {
      const res = await json(call(app, s, "POST", "/api/lock/reset", body));
      expect(res).toEqual({ status: 400, body: { error: "confirm_required" } });
    }
    expect(await deps.notes.countLockedNotes(userId)).toBe(2);

    const res = await json(call(app, s, "POST", "/api/lock/reset", { confirm: "RESET" }));
    expect(res).toEqual({ status: 200, body: { deleted: 2 } });
    expect(await json(call(app, s, "GET", "/api/lock"))).toEqual({
      status: 200,
      body: { userId, kid: null, wraps: [], lockedCount: 0 },
    });
    expect(await deps.notes.getNoteAny(userId, ID1)).toBeNull();
    expect(await deps.notes.getNoteAny(userId, ID2)).toBeNull();
    expect((await deps.notes.getNote(userId, ID3))?.body).toBe("# Plain\nstays");
    // Running again is harmless, and setup works afresh.
    expect(await json(call(app, s, "POST", "/api/lock/reset", { confirm: "RESET" }))).toEqual({
      status: 200,
      body: { deleted: 0 },
    });
    await setUp(app, s);
  });

  it("erases in batches of 500 until none are left", async () => {
    const { app, s, deps, userId } = await world();
    const { kid } = await setUp(app, s);
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 1001)
      INSERT INTO notes (id, user_id, title, body, locked, version, updated_by, created_at, updated_at, deleted_at)
      SELECT 'locked-' || x, ?, 't', 't', ?, 1, 'owner', 1, 1, CASE WHEN x % 2 = 0 THEN 5 ELSE NULL END FROM n`)
      .bind(userId, envelope(kid))
      .run();
    const res = await json(call(app, s, "POST", "/api/lock/reset", { confirm: "RESET" }));
    expect(res).toEqual({ status: 200, body: { deleted: 1001 } });
    expect(await deps.notes.countLockedNotes(userId)).toBe(0);
    expect(await deps.notes.listLockWraps(userId)).toEqual([]);
  });
});

describe("POST /api/lock/reset races", () => {
  it("keeps erasing while a note gets locked mid-reset, then removes the wraps", async () => {
    const { app, s, deps, userId } = await world();
    const { kid } = await setUp(app, s);
    await putLocked(app, s, ID1, kid, 0);
    const erase = deps.notes.eraseLockedNotes.bind(deps.notes);
    let raced = false;
    deps.notes.eraseLockedNotes = async (u, limit) => {
      const n = await erase(u, limit);
      if (!raced) {
        raced = true;
        // Another tab locks a note between the erase and the wrap delete.
        await putLocked(app, s, ID2, kid, 0);
      }
      return n;
    };
    const res = await json(call(app, s, "POST", "/api/lock/reset", { confirm: "RESET" }));
    expect(res).toEqual({ status: 200, body: { deleted: 2 } });
    expect(await deps.notes.getNoteAny(userId, ID2)).toBeNull();
    expect(await deps.notes.listLockWraps(userId)).toEqual([]);
  });

  it("gives up with 409 and keeps the wraps when locked notes keep appearing", async () => {
    const { app, s, deps, userId } = await world();
    const { kid } = await setUp(app, s);
    const erase = deps.notes.eraseLockedNotes.bind(deps.notes);
    deps.notes.eraseLockedNotes = async (u, limit) => {
      const n = await erase(u, limit);
      await deps.notes.saveNote(userId, {
        id: crypto.randomUUID(),
        body: "t",
        title: "t",
        locked: envelope(kid),
        baseVersion: 0,
        actor: "owner",
        now: 1,
      });
      return n;
    };
    const res = await json(call(app, s, "POST", "/api/lock/reset", { confirm: "RESET" }));
    expect(res).toEqual({ status: 409, body: { error: "reset_busy" } });
    expect((await deps.notes.listLockWraps(userId)).length).toBeGreaterThan(0);
    expect(await deps.notes.countLockedNotes(userId)).toBeGreaterThan(0);
  });
});

describe("unlocking with an empty body", () => {
  it("refuses to replace a locked note with nothing", async () => {
    const { app, s, deps, userId } = await world();
    const { kid } = await setUp(app, s);
    await putLocked(app, s, ID1, kid, 0);
    const before = await deps.notes.getNoteAny(userId, ID1);
    for (const body of ["", "  \n "]) {
      const res = await json(
        call(app, s, "PUT", `/api/notes/${ID1}`, { body, version: 1, unlock: true }),
      );
      expect(res).toEqual({ status: 400, body: { error: "empty_unlock" } });
    }
    expect(await deps.notes.getNoteAny(userId, ID1)).toEqual(before);
    // A plain note may still be emptied, unlock flag or not.
    await call(app, s, "PUT", `/api/notes/${ID2}`, { body: "# Plain", version: 0 });
    const plain = await json<Note>(
      call(app, s, "PUT", `/api/notes/${ID2}`, { body: "", version: 1, unlock: true }),
    );
    expect(plain.status).toBe(200);
  });
});

describe("an ended plan", () => {
  it("still reads, manages passkey wraps and resets; setup, rotation and locking are 402", async () => {
    const { app, deps, accounts } = await hostedTestApp();
    const origin = "https://app.test";
    const user = await addUser(deps);
    for (const id of ["cred-a", "cred-b"]) {
      await deps.notes.addPasskey({
        id,
        userId: user.userId,
        publicKey: new Uint8Array([1]),
        counter: 0,
        name: id,
        createdAt: deps.now(),
      });
    }
    const s = { cookie: user.cookie };
    const go = (method: string, path: string, body?: unknown) =>
      json(call(app, s, method, path, body, origin));
    const kid = newKid();
    expect((await go("POST", "/api/lock/setup", setupBody(kid))).status).toBe(200);
    expect(
      (await go("PUT", `/api/notes/${ID1}`, { title: "t", locked: envelope(kid), version: 0 }))
        .status,
    ).toBe(200);
    await accounts.lapseNow(user.userId, deps.now());

    for (const [method, path, body] of [
      ["POST", "/api/lock/setup", setupBody(newKid())],
      ["PUT", "/api/lock/wraps/password", wrapBody("password", kid)],
      ["PUT", "/api/lock/wraps/recovery", wrapBody("recovery", kid)],
      ["PUT", `/api/notes/${ID1}`, { title: "t", locked: envelope(kid), version: 1 }],
      ["PUT", `/api/notes/${ID1}`, { body: "# plain", version: 1, unlock: true }],
    ] as const) {
      expect([method, path, await go(method, path, body)]).toEqual([
        method,
        path,
        { status: 402, body: { error: "plan_ended" } },
      ]);
    }
    const state = await go("GET", "/api/lock");
    expect(state.status).toBe(200);
    expect((await go("GET", `/api/notes/${ID1}`)).status).toBe(200);
    const added = await json<LockStateResponse>(
      call(
        app,
        s,
        "POST",
        "/api/lock/wraps",
        wrapBody("passkey", kid, { credentialId: "cred-a" }),
        origin,
      ),
    );
    expect(added.status).toBe(200);
    const wrapId = added.body.wraps.find((w) => w.kind === "passkey")?.id;
    expect(
      (await call(app, s, "DELETE", `/api/lock/wraps/${wrapId}`, undefined, origin)).status,
    ).toBe(204);
    expect(await go("POST", "/api/lock/reset", { confirm: "RESET" })).toEqual({
      status: 200,
      body: { deleted: 1 },
    });
  });
});

describe("wrapped payloads", () => {
  it("accepts URL-safe base64 and rejects oversized ones", async () => {
    const { app, s } = await world();
    const kid = newKid();
    const body = setupBody(kid);
    const urlSafe = (v: string) => v.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const first = body.wraps[0] as Record<string, unknown>;
    first.salt = urlSafe(first.salt as string);
    const huge = {
      ...body,
      wraps: [...body.wraps, wrapBody("recovery", kid, { wrapped: wrapped().padEnd(70_000) })],
    };
    expect((await call(app, s, "POST", "/api/lock/setup", huge)).status).toBe(400);
    expect((await call(app, s, "POST", "/api/lock/setup", body)).status).toBe(200);
  });
});
