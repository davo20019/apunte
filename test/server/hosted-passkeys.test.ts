import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { type Verifier, verifyUserAssertion } from "../../src/server/auth/passkeys.js";
import type { Link } from "../../src/server/hosted/account-store.js";
import {
  CLAIM_COOKIE,
  hashSecret,
  newSecret,
  normalizeEmail,
} from "../../src/server/hosted/links.js";
import type { Deps } from "../../src/server/types.js";
import { addUser } from "./helpers.js";
import { hostedTestApp } from "./hosted-helpers.js";

const origin = "https://app.test";
let deps: Deps;
let app: ReturnType<typeof createApp>;
let base: Awaited<ReturnType<typeof hostedTestApp>>;
const registration = vi.fn<Verifier["verifyRegistration"]>();
const authentication = vi.fn<Verifier["verifyAuthentication"]>();
const verifier: Verifier = {
  verifyRegistration: registration,
  verifyAuthentication: authentication,
};

function request(path: string, body?: unknown, cookie?: string) {
  return app.request(`${origin}/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function options(cookie?: string, extra: Record<string, unknown> = {}) {
  const res = await request("/register/options", { name: "Laptop", ...extra }, cookie);
  expect(res.status).toBe(200);
  return res.json() as Promise<{
    challengeId: string;
    options: {
      user: { name: string };
      authenticatorSelection: Record<string, unknown>;
      excludeCredentials: { id: string }[];
    };
  }>;
}
async function register(cookie?: string, extra: Record<string, unknown> = {}) {
  const { challengeId } = await options(cookie, extra);
  return request(
    "/register/verify",
    { name: "Laptop", challengeId, response: {}, ...extra },
    cookie,
  );
}
async function claim(userId: string | null, extra: Partial<Omit<Link, "usedAt">> = {}) {
  const secret = newSecret();
  const hash = await hashSecret(secret);
  await base.accounts.putLink(hash, {
    userId,
    kind: "claim",
    ref: null,
    expiresAt: deps.now() + 60000,
    ...extra,
  });
  return { cookie: `${CLAIM_COOKIE}=${secret}`, hash };
}
async function addKey(userId: string, id = "a2V5") {
  await deps.notes.addPasskey({
    id,
    userId,
    name: "Key",
    publicKey: new Uint8Array([1, 2]),
    counter: 0,
    createdAt: deps.now(),
  });
}
function sessionCookie(res: Response) {
  return res.headers.get("set-cookie")?.match(/apunte_session=[^;,]+/)?.[0] ?? "";
}

beforeEach(async () => {
  base = await hostedTestApp();
  deps = base.deps;
  deps.setupCode = "secret";
  registration.mockReset().mockImplementation(async () => ({
    id: crypto.randomUUID(),
    publicKey: new Uint8Array([1, 2]),
    counter: 0,
  }));
  authentication.mockReset().mockResolvedValue({ newCounter: 7 });
  app = createApp(deps, { verifier });
});

describe("hosted passkeys", () => {
  it("normalizes valid emails and rejects malformed input", () => {
    expect(normalizeEmail(" A@B.com ")).toBe("a@b.com");
    for (const value of [
      null,
      123,
      "",
      "a@b",
      "@b.com",
      "a@@b.com",
      "a b@c.com",
      "a@b..com",
      "a@b.com.",
      `${"a".repeat(255)}@b.com`,
    ]) {
      expect(normalizeEmail(value)).toBeNull();
    }
  });

  it("offers discoverable login and authenticates the presented key's user", async () => {
    const user = await addUser(deps);
    await addKey(user.userId);
    const res = await request("/login/options", {});
    const login = (await res.json()) as { challengeId: string; options: Record<string, unknown> };
    expect(login.options).not.toHaveProperty("allowCredentials");
    expect(login.options.userVerification).toBe("required");
    const verified = await request("/login/verify", {
      challengeId: login.challengeId,
      response: { id: "a2V5" },
    });
    expect(verified.status).toBe(200);
    const cookie = sessionCookie(verified);
    expect(cookie).not.toBe("");
    expect(await (await request("/me", undefined, cookie)).json()).toMatchObject({
      signedIn: true,
      account: { email: (await deps.notes.getUser(user.userId))?.email, plan: "paid" },
    });
    expect((await deps.notes.getPasskey("a2V5"))?.counter).toBe(7);
  });

  it("rate limits verification per account across IPs, and not other accounts", async () => {
    const user = await addUser(deps);
    const other = await addUser(deps);
    await addKey(user.userId);
    await addKey(other.userId, "b3RoZXI");
    authentication.mockResolvedValue(null);
    const attempt = async (ip: string, id = "a2V5") => {
      const login = (await (await request("/login/options", {})).json()) as {
        challengeId: string;
      };
      return app.request(`${origin}/api/auth/login/verify`, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json", "X-Test-Ip": ip },
        body: JSON.stringify({ challengeId: login.challengeId, response: { id } }),
      });
    };
    for (let i = 0; i < 10; i++) expect((await attempt(`3.3.3.${i}`)).status).toBe(401);
    authentication.mockResolvedValue({ newCounter: 7 });
    // The eleventh is refused before the passkey is even checked, right or wrong.
    const limited = await attempt("3.3.3.99");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(sessionCookie(limited)).toBe("");
    expect(authentication).toHaveBeenCalledTimes(10);

    expect((await attempt("3.3.3.99", "b3RoZXI")).status).toBe(200);
    base.clock.now += 60_000;
    expect((await attempt("3.3.3.99")).status).toBe(200);
  });

  it("rate limits verification per IP and resets in the next window", async () => {
    for (let i = 0; i < 10; i++) expect((await request("/login/verify", {})).status).toBe(400);
    const limited = await request("/login/verify", {});
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(
      (
        await app.request(`${origin}/api/auth/login/verify`, {
          method: "POST",
          headers: { "X-Test-Ip": "2.2.2.2" },
          body: "{}",
        })
      ).status,
    ).toBe(400);
    base.clock.now += 60000;
    expect((await request("/login/verify", {})).status).toBe(400);
  });

  it("requires email for setup, creates normalized owner, and then refuses the setup code", async () => {
    await base.accounts.deleteUser(base.userId, deps.now());
    for (const path of ["/register/options", "/register/verify"]) {
      const invalid = await request(path, { name: "Laptop", setupCode: "secret" });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: "invalid_email" });
    }
    const setup = { setupCode: "secret", email: " New@Owner.dev " };
    const first = await options(undefined, setup);
    expect(first.options.user.name).toBe("new@owner.dev");
    const res = await request("/register/verify", {
      ...setup,
      name: "Laptop",
      challengeId: first.challengeId,
      response: {},
    });
    expect(res.status).toBe(200);
    expect(await (await request("/me", undefined, sessionCookie(res))).json()).toMatchObject({
      account: { email: "new@owner.dev", plan: "owner" },
    });
    for (const path of ["/register/options", "/register/verify"]) {
      const refused = await request(path, { ...setup, name: "Laptop" });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "forbidden" });
    }
  });

  it("rejects owner setup if the email belongs to a paid account", async () => {
    const user = await addUser(deps);
    const email = (await deps.notes.getUser(user.userId))?.email;
    await base.accounts.deleteUser(base.userId, deps.now());
    const res = await register(undefined, { setupCode: "secret", email });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "account_exists" });
    expect(await deps.notes.getOwnerId()).toBeNull();
  });

  it("rechecks owner setup after verification and atomically refuses simultaneous creation", async () => {
    await base.accounts.deleteUser(base.userId, deps.now());
    const setup = { setupCode: "secret", email: "new@owner.dev" };
    const a = await options(undefined, setup);
    const b = await options(undefined, setup);
    const results = await Promise.all(
      [a, b].map(({ challengeId }) =>
        request("/register/verify", { ...setup, name: "Laptop", challengeId, response: {} }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    const owner = await deps.notes.getOwnerId();
    expect(owner).not.toBeNull();
    expect(await deps.notes.listPasskeys(owner ?? "")).toHaveLength(1);
  });

  it("registers a claim for its user, clears the cookie, starts a secure session and refuses reuse", async () => {
    const user = await addUser(deps);
    await addKey(base.userId, "b3duZXI");
    const link = await claim(user.userId);
    const first = await options(link.cookie);
    expect(first.options.user.name).toBe((await deps.notes.getUser(user.userId))?.email);
    expect(first.options.authenticatorSelection).toEqual({
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    });
    expect(first.options.excludeCredentials).toEqual([]);
    const res = await request(
      "/register/verify",
      { name: "Laptop", challengeId: first.challengeId, response: {} },
      link.cookie,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("apunte_claim=;");
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax"])
      expect(res.headers.get("set-cookie")).toContain(attr);
    expect(await (await request("/me", undefined, sessionCookie(res))).json()).toMatchObject({
      signedIn: true,
      account: { plan: "paid" },
    });
    expect((await base.accounts.getLink(link.hash))?.usedAt).toBe(deps.now());
    expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(1);
    const reuse = await request("/register/options", { name: "Laptop" }, link.cookie);
    expect(reuse.status).toBe(400);
    expect(await reuse.json()).toEqual({ error: "invalid_link" });
    const other = await claim(user.userId);
    const claimed = await request("/register/options", { name: "Laptop" }, other.cookie);
    expect(claimed.status).toBe(409);
    expect(await claimed.json()).toEqual({ error: "already_claimed" });
  });

  it.each([false, true])(
    "allows exactly one concurrent first registration, distinct links=%s",
    async (distinct) => {
      const user = await addUser(deps);
      const a = await claim(user.userId);
      const b = distinct ? await claim(user.userId) : a;
      const optionsA = await options(a.cookie);
      const optionsB = await options(b.cookie);
      const responses = await Promise.all([
        request(
          "/register/verify",
          { name: "Laptop", challengeId: optionsA.challengeId, response: {} },
          a.cookie,
        ),
        request(
          "/register/verify",
          { name: "Laptop", challengeId: optionsB.challengeId, response: {} },
          b.cookie,
        ),
      ]);
      expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
      expect(responses.filter((r) => r.status >= 400 && r.status < 500)).toHaveLength(1);
      expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(1);
    },
  );

  it("accepts a recovery claim for a user with existing passkeys", async () => {
    const user = await addUser(deps);
    await addKey(user.userId);
    const link = await claim(user.userId, { kind: "claim", ref: "recover" });
    const res = await register(link.cookie);
    expect(res.status).toBe(200);
    expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(2);
  });

  it("an emailed recover link is not a claim cookie: it must go through /claim", async () => {
    const user = await addUser(deps);
    await addKey(user.userId);
    for (const ref of [null, "recover"]) {
      const link = await claim(user.userId, { kind: "recover", ref });
      for (const path of ["/register/options", "/register/verify"]) {
        const res = await request(path, { name: "Laptop" }, link.cookie);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_link" });
      }
      // Still unused, and the user's session was not touched.
      expect((await base.accounts.getLink(link.hash))?.usedAt).toBeNull();
    }
    expect(registration).not.toHaveBeenCalled();
    expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(1);
    expect(await (await request("/me", undefined, user.cookie)).json()).toMatchObject({
      signedIn: true,
    });
  });

  it("recovery works for a user who already has ten passkeys", async () => {
    const user = await addUser(deps);
    for (let i = 0; i < 10; i++) await addKey(user.userId, `key-${i}`);
    // The limit still holds for the signed-in user adding one more.
    const more = await request("/register/options", { name: "Laptop" }, user.cookie);
    expect(more.status).toBe(403);
    expect(await more.json()).toEqual({ error: "passkey_limit" });
    const link = await claim(user.userId, { kind: "claim", ref: "recover" });
    const res = await register(link.cookie);
    expect(res.status).toBe(200);
    expect(sessionCookie(res)).not.toBe("");
    expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(11);
  });

  it("rejects expired, used, missing, wrong-kind and orphan claim cookies", async () => {
    const user = await addUser(deps);
    const expired = await claim(user.userId, { expiresAt: deps.now() });
    const used = await claim(user.userId);
    await base.accounts.useLink(used.hash, deps.now());
    const wrong = await claim(user.userId, { kind: "finish" });
    const orphan = await claim(null);
    const missingUser = await claim("missing-user");
    for (const cookie of [
      expired.cookie,
      used.cookie,
      wrong.cookie,
      orphan.cookie,
      missingUser.cookie,
      `${CLAIM_COOKIE}=missing`,
    ]) {
      for (const path of ["/register/options", "/register/verify"]) {
        const res = await request(path, { name: "Laptop", setupCode: "secret" }, cookie);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_link" });
      }
    }
  });

  it("requires same-origin session and claim registration even with a setup code", async () => {
    const user = await addUser(deps);
    const link = await claim(user.userId);
    for (const cookie of [user.cookie, link.cookie]) {
      const res = await app.request(`${origin}/api/auth/register/options`, {
        method: "POST",
        headers: { Cookie: cookie },
        body: JSON.stringify({ name: "Laptop", setupCode: "secret" }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "bad_origin" });
    }
  });

  it("uses only the session user's credentials and enforces ten keys, with owner exempt", async () => {
    const user = await addUser(deps);
    await addKey(base.userId, "b3duZXI");
    await addKey(user.userId);
    const first = await options(user.cookie);
    expect(first.options.excludeCredentials).toEqual([{ id: "a2V5", type: "public-key" }]);
    for (let i = 1; i < 10; i++) await addKey(user.userId, `key-${i}`);
    for (const path of ["/register/options", "/register/verify"]) {
      const res = await request(path, { name: "Laptop" }, user.cookie);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "passkey_limit" });
    }
    for (let i = 1; i < 10; i++) await addKey(base.userId, `owner-${i}`);
    expect((await register(base.cookie)).status).toBe(200);
    expect(await deps.notes.listPasskeys(base.userId)).toHaveLength(11);
  });

  it("enforces the passkey limit atomically during concurrent session registration", async () => {
    const user = await addUser(deps);
    for (let i = 0; i < 9; i++) await addKey(user.userId, `key-${i}`);
    const a = await options(user.cookie);
    const b = await options(user.cookie);
    const responses = await Promise.all(
      [a, b].map(({ challengeId }) =>
        request("/register/verify", { name: "Laptop", challengeId, response: {} }, user.cookie),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(10);
  });

  it("rechecks expiry and first-claim state after verification", async () => {
    const user = await addUser(deps);
    const expired = await claim(user.userId);
    registration.mockImplementationOnce(async () => {
      base.clock.now += 60000;
      return { id: "expired-key", publicKey: new Uint8Array([1]), counter: 0 };
    });
    const res = await register(expired.cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_link" });
    expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(0);
    const link = await claim(user.userId);
    registration.mockImplementationOnce(async () => {
      await addKey(user.userId);
      return { id: "second-key", publicKey: new Uint8Array([1]), counter: 0 };
    });
    const claimed = await register(link.cookie);
    expect(claimed.status).toBe(409);
    expect(await claimed.json()).toEqual({ error: "already_claimed" });
    expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(1);
  });

  it("does not consume claim links when verification fails", async () => {
    const user = await addUser(deps);
    const link = await claim(user.userId);
    registration.mockResolvedValue(null);
    const res = await register(link.cookie);
    expect(res.status).toBe(400);
    expect((await base.accounts.getLink(link.hash))?.usedAt).toBeNull();
    expect(await deps.notes.listPasskeys(user.userId)).toHaveLength(0);
  });

  it("exports an assertion helper bound to the requested user and single-use challenge", async () => {
    const user = await addUser(deps);
    await addKey(user.userId);
    const helperApp = new Hono();
    helperApp.post("/", async (c) =>
      c.json({
        ok: await verifyUserAssertion(
          deps,
          verifier,
          c,
          c.req.query("user") ?? "",
          await c.req.json(),
        ),
      }),
    );
    async function assertFor(userId: string, challengeId: string) {
      const res = await helperApp.request(`${origin}/?user=${userId}`, {
        method: "POST",
        body: JSON.stringify({ challengeId, response: { id: "a2V5" } }),
      });
      return res.json();
    }
    await deps.notes.putChallenge("wrong", "challenge", deps.now() + 10000);
    expect(await assertFor(base.userId, "wrong")).toEqual({ ok: false });
    expect(authentication).not.toHaveBeenCalled();
    await deps.notes.putChallenge("right", "challenge", deps.now() + 10000);
    expect(await assertFor(user.userId, "right")).toEqual({ ok: true });
    expect(await assertFor(user.userId, "right")).toEqual({ ok: false });
    expect((await deps.notes.getPasskey("a2V5"))?.counter).toBe(7);
  });
});
