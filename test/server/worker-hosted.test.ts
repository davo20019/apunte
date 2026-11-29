import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { D1AccountStore } from "../../src/server/hosted/d1-account-store.js";
import worker, { type Env } from "../../src/server/worker.js";
import { freshDb } from "./helpers.js";

const LOCAL = "http://127.0.0.1:8787";
const YEAR = 365 * 24 * 60 * 60 * 1000;

const mail = { send: async () => ({ messageId: "m" }) } as unknown as SendEmail;
const REAL = {
  HOSTED: "1",
  APP_URL: "https://app.example.com/",
  PRICE_LABEL: "$12 a year",
  MAIL_FROM: "hello@example.com",
  MAIL: mail,
  STRIPE_SECRET_KEY: "sk_test_x",
  STRIPE_WEBHOOK_SECRET: "whsec_x",
  STRIPE_PRICE_ID: "price_x",
} satisfies Partial<Env>;
const FAKE = {
  HOSTED: "1",
  HOSTED_FAKE: "1",
  APP_URL: LOCAL,
  PRICE_LABEL: "$12 a year",
} satisfies Partial<Env>;

function envWith(extra: Partial<Env>): Env {
  return { DB: env.DB, FILES: env.FILES, ...extra };
}

function call(e: Env, path: string, init?: RequestInit, origin = LOCAL) {
  return worker.fetch(new Request(`${origin}${path}`, init), e);
}

function post(e: Env, path: string, body: unknown, cookie?: string) {
  return call(e, path, {
    method: "POST",
    redirect: "manual",
    headers: {
      Origin: LOCAL,
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function scheduled(e: Env) {
  return worker.scheduled({} as ScheduledController, e, {} as ExecutionContext);
}

beforeEach(async () => {
  await freshDb();
});

describe("worker", () => {
  it("without HOSTED it is plain self-host", async () => {
    for (const extra of [{}, { HOSTED: "0" }, { HOSTED: "true", HOSTED_FAKE: "1" }]) {
      const e = envWith(extra);
      const res = await call(e, "/api/auth/me");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ signedIn: false, hosted: false, hasOwner: false });
      expect((await post(e, "/api/hosted/checkout", { email: "a@b.com" })).status).toBe(404);
      await expect(scheduled(e)).resolves.toBeUndefined();
    }
  });

  it("HOSTED=1 with every setting runs hosted mode", async () => {
    const res = await call(envWith(REAL), "/api/auth/me", undefined, "https://app.example.com");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: false, hosted: true, priceLabel: "$12 a year" });
    // There is no fake checkout on a real install.
    const fake = await call(envWith(REAL), "/api/hosted/fake-checkout/cs_fake_1");
    expect(fake.status).toBe(404);
  });

  it.each([
    "APP_URL",
    "PRICE_LABEL",
    "MAIL_FROM",
    "MAIL",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_PRICE_ID",
  ] as const)("HOSTED=1 without %s answers hosted_misconfigured to everything", async (name) => {
    const e = envWith({ ...REAL, [name]: undefined });
    for (const path of ["/api/auth/me", "/api/notes", "/mcp", "/anything"]) {
      const res = await call(e, path);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "hosted_misconfigured" });
    }
    const empty = await call(envWith({ ...REAL, [name]: name === "MAIL" ? undefined : "" }), "/");
    expect(empty.status).toBe(500);
    await expect(scheduled(e)).resolves.toBeUndefined();
  });

  it.each([
    "https://app.example.com",
    "http://localhost.example.com",
    "http://127.0.0.1.example.com",
    "http://localhost:8787@example.com",
  ])("HOSTED_FAKE is ignored when APP_URL is %s", async (appUrl) => {
    const res = await call(envWith({ ...FAKE, APP_URL: appUrl }), "/api/auth/me");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "hosted_misconfigured" });
    // With the real settings present it runs, on the real adapters: no fake checkout.
    const real = envWith({ ...REAL, HOSTED_FAKE: "1", APP_URL: appUrl });
    expect((await call(real, "/api/auth/me")).status).toBe(200);
    expect((await call(real, "/api/hosted/fake-checkout/cs_fake_1")).status).toBe(404);
  });

  it.each(["https://app.example.com", "http://localhost.example.com", "http://10.0.0.5:8787"])(
    "HOSTED_FAKE is ignored for a request that arrives on %s, even with a local APP_URL",
    async (origin) => {
      const res = await call(envWith(FAKE), "/api/auth/me", undefined, origin);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "hosted_misconfigured" });
      const checkout = await call(
        envWith(FAKE),
        "/api/hosted/fake-checkout/cs_fake_1",
        { method: "POST" },
        origin,
      );
      expect(checkout.status).toBe(500);
      // The same request on the local address is served.
      for (const local of [LOCAL, "http://localhost:8787"]) {
        expect((await call(envWith(FAKE), "/api/auth/me", undefined, local)).status).toBe(200);
      }
    },
  );

  it("HOSTED_FAKE locally needs APP_URL and PRICE_LABEL only", async () => {
    const res = await call(envWith(FAKE), "/api/auth/me");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: false, hosted: true, priceLabel: "$12 a year" });
    const missing = await call(envWith({ ...FAKE, PRICE_LABEL: undefined }), "/api/auth/me");
    expect(missing.status).toBe(500);
    expect(await missing.json()).toEqual({ error: "hosted_misconfigured" });
    const localhost = await call(
      envWith({ ...FAKE, APP_URL: "http://localhost:5173" }),
      "/api/auth/me",
    );
    expect(localhost.status).toBe(200);
  });

  it("the fake checkout takes a sign-up from email to welcome", async () => {
    const e = envWith(FAKE);
    const started = await post(e, "/api/hosted/checkout", { email: "New@Test.dev" });
    expect(started.status).toBe(200);
    const { url } = (await started.json()) as { url: string };
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:8787\/api\/hosted\/fake-checkout\/[^/]+$/);
    const id = url.split("/").pop() ?? "";
    const cookie = started.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    const path = new URL(url).pathname;

    // Not paid yet.
    expect((await post(e, "/api/hosted/welcome", { session: id }, cookie)).status).toBe(402);

    const page = await call(e, path);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("new@test.dev");
    expect(html).toContain("$12 a year");
    expect(html).toContain('<form method="POST"><button type="submit">Pay</button></form>');

    const before = Date.now();
    const paid = await call(e, path, { method: "POST", redirect: "manual" });
    expect(paid.status).toBe(303);
    expect(paid.headers.get("Location")).toBe(`${LOCAL}/welcome?session=${id}`);

    const welcome = await post(e, "/api/hosted/welcome", { session: id }, cookie);
    expect(welcome.status).toBe(200);
    expect(await welcome.json()).toEqual({ email: "new@test.dev" });
    expect(welcome.headers.getSetCookie().join(";")).toContain("apunte_claim=");
    const user = await new D1AccountStore(env.DB).findUserByEmail("new@test.dev");
    expect(user).toMatchObject({
      plan: "paid",
      billingCustomerId: `cus_fake_${id}`,
      billingSubId: `sub_fake_${id}`,
    });
    expect(user?.paidUntil).toBeGreaterThanOrEqual(before + YEAR);
    expect(user?.paidUntil).toBeLessThanOrEqual(Date.now() + YEAR);
  });

  it("the fake checkout escapes what it shows and 404s on an unknown id", async () => {
    const e = envWith({ ...FAKE, PRICE_LABEL: "<b>$12</b> a year" });
    const started = await post(e, "/api/hosted/checkout", { email: "esc@test.dev" });
    const { url } = (await started.json()) as { url: string };
    const html = await (await call(e, new URL(url).pathname)).text();
    expect(html).toContain("&lt;b&gt;$12&lt;/b&gt; a year");
    expect(html).not.toContain("<b>");

    for (const method of ["GET", "POST"]) {
      const res = await call(e, "/api/hosted/fake-checkout/nope", { method });
      expect(res.status).toBe(404);
    }
    const put = await call(e, new URL(url).pathname, { method: "PUT" });
    expect(put.status).toBe(404);
  });

  it("scheduled runs the jobs in hosted mode", async () => {
    const e = envWith(FAKE);
    const accounts = new D1AccountStore(env.DB);
    const now = Date.now();
    // Lapsed 90 days ago: the run deletes the account.
    const old = await accounts.createPaidUser({
      id: "old-user",
      email: "old@test.dev",
      customerId: "cus_old",
      subscriptionId: "sub_old",
      paidUntil: now - 200 * 24 * 60 * 60 * 1000,
      now: now - YEAR,
    });
    await env.DB.prepare("UPDATE users SET finish_sent_at = 1 WHERE id = ?").bind(old?.id).run();
    await accounts.markLapsed("old-user", now - 91 * 24 * 60 * 60 * 1000);
    await env.DB.prepare("UPDATE users SET delete_warned_at = 1 WHERE id = ?").bind(old?.id).run();

    await expect(scheduled(e)).resolves.toBeUndefined();
    expect(await accounts.findUserByEmail("old@test.dev")).toBeNull();
    expect(await accounts.isDeletedCustomer("cus_old")).toBe(true);
  });
});
