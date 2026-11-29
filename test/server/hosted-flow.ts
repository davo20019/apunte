import { env } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { Verifier } from "../../src/server/auth/passkeys.js";
import { hashToken } from "../../src/server/auth/tokens.js";
import type { User } from "../../src/server/types.js";
import { HOSTED_APP_URL, hostedTestApp } from "./hosted-helpers.js";

export const ORIGIN = HOSTED_APP_URL;
export const DAY = 24 * 60 * 60 * 1000;
export const YEAR = 365 * DAY;

export type HostedWorld = Awaited<ReturnType<typeof hostedWorld>>;

// The hosted app with a stand-in passkey verifier, and the calls a browser would make.
export async function hostedWorld() {
  const verifyRegistration = vi.fn<Verifier["verifyRegistration"]>(async () => ({
    id: crypto.randomUUID(),
    publicKey: new Uint8Array([1, 2]),
    counter: 0,
  }));
  const verifyAuthentication = vi.fn<Verifier["verifyAuthentication"]>(async () => ({
    newCounter: 1,
  }));
  const base = await hostedTestApp({ verifier: { verifyRegistration, verifyAuthentication } });
  const { app, deps, accounts, billing } = base;

  function post(
    path: string,
    body?: unknown,
    o: { cookie?: string; ip?: string; headers?: Record<string, string>; raw?: string } = {},
  ): Promise<Response> | Response {
    return app.request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Content-Type": "application/json",
        ...(o.cookie ? { Cookie: o.cookie } : {}),
        ...(o.ip ? { "X-Test-Ip": o.ip } : {}),
        ...o.headers,
      },
      body: o.raw ?? JSON.stringify(body ?? {}),
    });
  }

  function get(path: string, cookie?: string): Promise<Response> | Response {
    return app.request(`${ORIGIN}${path}`, { headers: cookie ? { Cookie: cookie } : {} });
  }

  // Starts a checkout as a new visitor; returns the provider's id and the browser's cookie.
  async function checkout(email: string, ip?: string) {
    const res = await post("/api/hosted/checkout", { email }, { ip });
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    return { id: url.split("/").pop() ?? "", url, cookie: cookieFrom(res, "apunte_checkout") };
  }

  function pay(checkoutId: string, n: string, paidUntil = deps.now() + YEAR): void {
    billing.pay(checkoutId, { customerId: `cus_${n}`, subscriptionId: `sub_${n}`, paidUntil });
  }

  // Registers a passkey with whatever cookie the browser holds (claim or session).
  async function register(cookie: string): Promise<Response> {
    const options = await post("/api/auth/register/options", { name: "Laptop" }, { cookie });
    if (options.status !== 200) return options;
    const { challengeId } = (await options.json()) as { challengeId: string };
    return post(
      "/api/auth/register/verify",
      { name: "Laptop", challengeId, response: {} },
      { cookie },
    );
  }

  // A paying account that never went through checkout, with a session.
  async function paidUser(n: string, paidUntil = deps.now() + YEAR) {
    const user = await accounts.createPaidUser({
      id: crypto.randomUUID(),
      email: `${n}@test.dev`,
      customerId: `cus_${n}`,
      subscriptionId: `sub_${n}`,
      paidUntil,
      now: deps.now(),
    });
    if (!user) throw new Error("user not created");
    return { user, cookie: await sessionFor(user.id) };
  }

  async function sessionFor(userId: string): Promise<string> {
    const id = crypto.randomUUID();
    await deps.notes.createSession(await hashToken(id), userId, deps.now() + 30 * DAY);
    return `apunte_session=${id}`;
  }

  async function addKey(userId: string, id: string = crypto.randomUUID()): Promise<string> {
    await deps.notes.addPasskey({
      id,
      userId,
      name: "Key",
      publicKey: new Uint8Array([1, 2]),
      counter: 0,
      createdAt: deps.now(),
    });
    return id;
  }

  // A login challenge, as the browser fetches before asking the passkey to sign.
  async function challenge(): Promise<string> {
    const res = await post("/api/auth/login/options", {});
    return ((await res.json()) as { challengeId: string }).challengeId;
  }

  async function userCount(): Promise<number> {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>();
    return row?.n ?? 0;
  }

  async function mustUser(userId: string): Promise<User> {
    const user = await deps.notes.getUser(userId);
    if (!user) throw new Error("no such user");
    return user;
  }

  return {
    ...base,
    verifyRegistration,
    verifyAuthentication,
    post,
    get,
    checkout,
    pay,
    register,
    paidUser,
    sessionFor,
    addKey,
    challenge,
    userCount,
    mustUser,
  };
}

// "name=value" for the cookie a response sets, "" if it does not set it.
export function cookieFrom(res: Response, name: string): string {
  for (const line of res.headers.getSetCookie()) {
    if (line.startsWith(`${name}=`)) return line.split(";")[0] ?? "";
  }
  return "";
}

export function setCookieLine(res: Response, name: string): string {
  return res.headers.getSetCookie().find((line) => line.startsWith(`${name}=`)) ?? "";
}
