import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import type { Verifier } from "../../src/server/auth/passkeys.js";
import { hashToken, newToken } from "../../src/server/auth/tokens.js";
import { D1NoteStore } from "../../src/server/store/d1-note-store.js";
import { R2FileStore } from "../../src/server/store/r2-file-store.js";
import type { Deps } from "../../src/server/types.js";
import { freshDb } from "./helpers.js";

const ORIGIN = "https://apunte.example";
const KEY = "a2V5";
let now: number;
let deps: Deps;
let app: ReturnType<typeof createApp>;
const registration = vi.fn<Verifier["verifyRegistration"]>();
const authentication = vi.fn<Verifier["verifyAuthentication"]>();

function request(
  path: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.request(`${ORIGIN}/api/auth${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function options(kind = "register", headers: Record<string, string> = {}, setup = true) {
  const res = await request(
    `/${kind}/options`,
    "POST",
    {
      name: " Laptop ",
      ...(setup ? { setupCode: "secret" } : {}),
    },
    headers,
  );
  expect(res.status).toBe(200);
  return res.json() as Promise<{ challengeId: string; options: Record<string, unknown> }>;
}
async function register(headers: Record<string, string> = {}, setup = true) {
  const { challengeId } = await options("register", headers, setup);
  const res = await request(
    "/register/verify",
    "POST",
    {
      challengeId,
      name: " Laptop ",
      response: {},
      ...(setup ? { setupCode: "secret" } : {}),
    },
    headers,
  );
  expect(res.status).toBe(200);
  return res;
}
function cookie(res: Response) {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}
function expectSession(res: Response) {
  expect(res.headers.get("set-cookie")).toContain("apunte_session=");
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=2592000"]) {
    expect(res.headers.get("set-cookie")).toContain(attribute);
  }
}

beforeEach(async () => {
  now = 1_000_000;
  deps = {
    notes: new D1NoteStore(await freshDb()),
    files: new R2FileStore(env.FILES),
    setupCode: "secret",
    now: () => now,
    hosted: null,
  };
  registration
    .mockReset()
    .mockResolvedValue({ id: KEY, publicKey: new Uint8Array([1, 2]), counter: 0 });
  authentication.mockReset().mockResolvedValue({ newCounter: 7 });
  app = createApp(deps, {
    verifier: { verifyRegistration: registration, verifyAuthentication: authentication },
  });
});

describe("passkey auth", () => {
  it("reports a fresh database and ignores bearer tokens on /me", async () => {
    const res = await request("/me", "GET", undefined, { Authorization: "Bearer anything" });
    expect(await res.json()).toEqual({ signedIn: false, hasOwner: false, hosted: false });
  });

  it("registers an owner, trims the name, creates a secure session and supplies RP context", async () => {
    const res = await register();
    expectSession(res);
    expect(await res.json()).toEqual({ ok: true, id: KEY });
    expect(await (await request("/me", "GET", undefined, { Cookie: cookie(res) })).json()).toEqual({
      signedIn: true,
      hosted: false,
      hasOwner: true,
    });
    expect(registration).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: ORIGIN,
        rpId: "apunte.example",
        challenge: expect.any(String),
      }),
    );
    expect((await deps.notes.getPasskey(KEY))?.name).toBe("Laptop");
    now += 30 * 24 * 60 * 60 * 1000;
    expect(await (await request("/me", "GET", undefined, { Cookie: cookie(res) })).json()).toEqual({
      signedIn: false,
      hosted: false,
      hasOwner: true,
    });
  });

  it.each(["wrong", "", undefined])(
    "rejects invalid setup code %s on both registration routes",
    async (setupCode) => {
      for (const path of ["/register/options", "/register/verify"]) {
        expect((await request(path, "POST", { name: "Key", setupCode })).status).toBe(403);
      }
    },
  );

  it.each([null, ""])(
    "disables setup registration when configured code is %s",
    async (configured) => {
      deps.setupCode = configured;
      for (const path of ["/register/options", "/register/verify"]) {
        expect((await request(path, "POST", { name: "Key", setupCode: "" })).status).toBe(403);
      }
    },
  );

  it.each(["", "   ", "x".repeat(101), 42])("validates registration names", async (name) => {
    for (const path of ["/register/options", "/register/verify"]) {
      expect((await request(path, "POST", { name, setupCode: "secret" })).status).toBe(400);
    }
  });

  it("consumes registration challenges once and expires them after five minutes", async () => {
    const { challengeId } = await options();
    const body = { challengeId, name: "Key", response: {}, setupCode: "secret" };
    expect((await request("/register/verify", "POST", body)).status).toBe(200);
    expect(await (await request("/register/verify", "POST", body)).json()).toEqual({
      error: "invalid_challenge",
    });
    const expired = await options();
    now += 5 * 60 * 1000 + 1;
    const res = await request("/register/verify", "POST", {
      ...body,
      challengeId: expired.challengeId,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_challenge" });
  });

  it("rejects failed registration without creating an owner or session", async () => {
    registration.mockResolvedValue(null);
    const { challengeId } = await options();
    const res = await request("/register/verify", "POST", {
      challengeId,
      name: "Key",
      response: {},
      setupCode: "secret",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "verification_failed" });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await deps.notes.getOwnerId()).toBeNull();
  });

  it("rejects failed login without a cookie and consumes the challenge", async () => {
    await register();
    authentication.mockResolvedValue(null);
    const { challengeId } = await options("login");
    const body = { challengeId, response: { id: KEY } };
    const res = await request("/login/verify", "POST", body);
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect((await request("/login/verify", "POST", body)).status).toBe(400);
  });

  it("logs in, updates the counter, and lists allowed credentials", async () => {
    await register();
    const login = await options("login");
    expect(login.options.allowCredentials).toEqual([{ id: KEY, type: "public-key" }]);
    const res = await request("/login/verify", "POST", {
      challengeId: login.challengeId,
      response: { id: KEY },
    });
    expect(res.status).toBe(200);
    expectSession(res);
    expect((await deps.notes.getPasskey(KEY))?.counter).toBe(7);
    expect(authentication).toHaveBeenCalledWith(
      expect.objectContaining({ origin: ORIGIN, rpId: "apunte.example" }),
    );
  });

  it("rejects expired login challenges and unknown credentials", async () => {
    const login = await options("login");
    now += 5 * 60 * 1000 + 1;
    expect(
      (
        await request("/login/verify", "POST", {
          challengeId: login.challengeId,
          response: { id: KEY },
        })
      ).status,
    ).toBe(400);
    const fresh = await options("login");
    expect(
      (await request("/login/verify", "POST", { challengeId: fresh.challengeId, response: null }))
        .status,
    ).toBe(401);
  });

  it("adds a second passkey using a session, lists safe fields, and protects the last passkey", async () => {
    const first = await register();
    const headers = { Cookie: cookie(first), Origin: ORIGIN };
    expect((await request(`/passkeys/${KEY}`, "DELETE", undefined, headers)).status).toBe(409);
    registration.mockResolvedValue({ id: "c2Vjb25k", publicKey: new Uint8Array([3]), counter: 0 });
    const second = await register(headers, false);
    expect(second.headers.get("set-cookie")).toBeNull();
    const list = await request("/passkeys", "GET", undefined, headers);
    expect(await list.json()).toEqual(
      expect.arrayContaining([
        { id: KEY, name: "Laptop", createdAt: now },
        { id: "c2Vjb25k", name: "Laptop", createdAt: now },
      ]),
    );
    expect((await request("/passkeys/missing", "DELETE", undefined, headers)).status).toBe(404);
    expect((await request(`/passkeys/${KEY}`, "DELETE", undefined, headers)).status).toBe(204);
    expect(await deps.notes.getPasskey(KEY)).toBeNull();
  });

  it("returns 404 for an unknown passkey even when only one exists", async () => {
    const first = await register();
    const headers = { Cookie: cookie(first), Origin: ORIGIN };
    const res = await request("/passkeys/missing", "DELETE", undefined, headers);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(await deps.notes.getPasskey(KEY)).not.toBeNull();
  });

  it("rejects re-registering an already registered credential with 409", async () => {
    const first = await register();
    const headers = { Cookie: cookie(first), Origin: ORIGIN };
    const { challengeId } = await options("register", headers, false);
    const res = await request(
      "/register/verify",
      "POST",
      { challengeId, name: "Again", response: {} },
      headers,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_registered" });
    expect(await deps.notes.listPasskeys((await deps.notes.getOwnerId()) ?? "")).toHaveLength(1);
  });

  it("requires a session to list or delete passkeys", async () => {
    expect((await request("/passkeys")).status).toBe(401);
    expect((await request(`/passkeys/${KEY}`, "DELETE")).status).toBe(401);
  });

  it("checks Origin for session mutations, then logs out and clears the session", async () => {
    const first = await register();
    const sessionCookie = cookie(first);
    for (const origin of [undefined, "https://evil.example"]) {
      const headers = { Cookie: sessionCookie, ...(origin ? { Origin: origin } : {}) };
      for (const [path, method] of [
        ["/logout", "POST"],
        [`/passkeys/${KEY}`, "DELETE"],
        ["/register/options", "POST"],
        ["/register/verify", "POST"],
      ] as const) {
        const res = await request(path, method, { name: "Key" }, headers);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "bad_origin" });
      }
    }
    const res = await request("/logout", "POST", undefined, {
      Cookie: sessionCookie,
      Origin: ORIGIN,
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(
      await deps.notes.getSession(sessionCookie.slice("apunte_session=".length), now),
    ).toBeNull();
    expect(
      await (await request("/me", "GET", undefined, { Cookie: sessionCookie })).json(),
    ).toEqual({ signedIn: false, hasOwner: true, hosted: false });
  });

  it("rejects every Authorization header on all auth routes except GET /me", async () => {
    const first = await register();
    const token = newToken();
    const passkey = await deps.notes.getPasskey(KEY);
    if (!passkey) throw new Error("Expected registered passkey");
    await deps.notes.createToken({
      id: "token",
      userId: passkey.userId,
      name: "Test",
      hash: await token.hash,
      scope: "write",
      now,
    });
    for (const authorization of [
      `Bearer ${token.plain}`,
      "Bearer apt_invalid",
      "Basic invalid",
      "",
    ]) {
      for (const [path, method] of [
        ["/register/options", "POST"],
        ["/register/verify", "POST"],
        ["/login/options", "POST"],
        ["/login/verify", "POST"],
        ["/logout", "POST"],
        ["/passkeys", "GET"],
        [`/passkeys/${KEY}`, "DELETE"],
        ["/unknown", "GET"],
        ["/me", "POST"],
      ] as const) {
        const res = await request(path, method, undefined, {
          Authorization: authorization,
          Cookie: cookie(first),
          Origin: ORIGIN,
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "session_required" });
      }
    }
  });

  it("hashes session tokens at rest, rejects foreign Origin on auth POSTs, caps body size, and enforces /me precedence", async () => {
    const first = await register();
    const rawCookie = cookie(first);
    const plainSessionId = rawCookie.replace(/^apunte_session=/, "");

    // Plaintext session cookie must not be stored as the session id in D1; its SHA-256 hash is stored
    expect(await deps.notes.getSession(plainSessionId, now)).toBeNull();
    expect(await deps.notes.getSession(await hashToken(plainSessionId), now)).not.toBeNull();

    // GET /me with Authorization header alongside a valid cookie must not report signedIn: true
    const meWithAuth = await request("/me", "GET", undefined, {
      Authorization: "Bearer garbage",
      Cookie: rawCookie,
    });
    expect(meWithAuth.status).toBe(200);
    expect(await meWithAuth.json()).toEqual({ signedIn: false, hasOwner: true, hosted: false });

    // Foreign Origin on public auth POST is rejected
    const foreignLogin = await request("/login/options", "POST", undefined, {
      Origin: "https://evil.example",
    });
    expect(foreignLogin.status).toBe(403);
    expect(await foreignLogin.json()).toEqual({ error: "bad_origin" });

    // Oversized auth body (>64 KiB) gets 413 before JSON parsing
    const hugeRes = await request("/register/options", "POST", {
      name: "a".repeat(70 * 1024),
      setupCode: "secret",
    });
    expect(hugeRes.status).toBe(413);
    expect(await hugeRes.json()).toEqual({ error: "too_large" });
  });
});
