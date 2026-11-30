import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyEvent } from "../../src/server/hosted/billing-routes.js";
import { longDate } from "../../src/server/hosted/emails.js";
import { hashSecret, newSecret } from "../../src/server/hosted/links.js";
import { claimFor, normalizeEmail } from "../../src/server/hosted/signup.js";
import {
  cookieFrom,
  DAY,
  type HostedWorld,
  hostedWorld,
  ORIGIN,
  setCookieLine,
  YEAR,
} from "./hosted-flow.js";

let w: HostedWorld;
beforeEach(async () => {
  w = await hostedWorld();
});

async function welcome(session: string, cookie?: string) {
  return w.post("/api/hosted/welcome", { session }, { cookie });
}

async function link(kind: "finish" | "recover", userId: string, ttlMs = 60_000) {
  const token = newSecret();
  await w.accounts.putLink(await hashSecret(token), {
    userId,
    kind,
    ref: null,
    expiresAt: w.deps.now() + ttlMs,
  });
  return token;
}

describe("sign-up", () => {
  it("checkout, payment, welcome and the first passkey make a signed-in paid account", async () => {
    const co = await w.checkout("new@test.dev");
    expect(co.url).toBe(`https://billing.test/checkout/${co.id}`);
    const stored = w.billing.checkouts.get(co.id);
    expect(stored).toMatchObject({
      email: "new@test.dev",
      userId: null,
      successUrl: `${ORIGIN}/welcome?session=${co.id}`,
      cancelUrl: `${ORIGIN}/login`,
    });
    const checkoutLink = await w.accounts.getLink(await hashSecret(co.cookie.split("=")[1] ?? ""));
    expect(checkoutLink).toEqual({
      userId: null,
      kind: "checkout",
      ref: co.id,
      expiresAt: w.deps.now() + 2 * 60 * 60 * 1000,
      usedAt: null,
    });

    w.pay(co.id, "new");
    const res = await welcome(co.id, co.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "new@test.dev" });
    const line = setCookieLine(res, "apunte_claim");
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/Secure/i);
    expect(line).toMatch(/SameSite=Lax/i);
    expect(line).toMatch(/Path=\//i);
    expect(line).toMatch(/Max-Age=1800/i);
    const claim = cookieFrom(res, "apunte_claim");
    expect(await w.accounts.getLink(await hashSecret(claim.split("=")[1] ?? ""))).toMatchObject({
      kind: "claim",
      expiresAt: w.deps.now() + 30 * 60 * 1000,
    });

    const registered = await w.register(claim);
    expect(registered.status).toBe(200);
    const session = cookieFrom(registered, "apunte_session");
    expect(session).not.toBe("");
    const me = (await (await w.get("/api/auth/me", session)).json()) as {
      signedIn: boolean;
      account: { email: string; plan: string; state: string; paidUntil: number };
    };
    expect(me.signedIn).toBe(true);
    expect(me.account).toMatchObject({
      email: "new@test.dev",
      plan: "paid",
      state: "active",
      paidUntil: w.deps.now() + YEAR,
    });
    const user = await w.accounts.findUserByEmail("new@test.dev");
    expect(user).toMatchObject({ billingCustomerId: "cus_new", billingSubId: "sub_new" });

    const welcomes = w.mailer.sent.filter((m) => m.subject === "Welcome to Apunte");
    expect(welcomes).toHaveLength(1);
    expect(welcomes[0]?.to).toBe("new@test.dev");
    expect(welcomes[0]?.text).toContain(`Open Apunte: ${ORIGIN}`);
    expect(welcomes[0]?.html).toContain(`href="${ORIGIN}"`);
    expect(welcomes[0]?.text).toContain(`renews on ${longDate(w.deps.now() + YEAR)}`);
  });

  it("a welcome email that fails to send does not undo the sign-up", async () => {
    const co = await w.checkout("fails@test.dev");
    w.pay(co.id, "fails");
    const claim = cookieFrom(await welcome(co.id, co.cookie), "apunte_claim");
    const send = vi.spyOn(w.mailer, "send").mockRejectedValueOnce(new Error("mail down"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const registered = await w.register(claim);
    expect(registered.status).toBe(200);
    expect(cookieFrom(registered, "apunte_session")).not.toBe("");
    expect(send).toHaveBeenCalledOnce();
    send.mockRestore();
    quiet.mockRestore();
  });

  it("the checkout cookie is locked down and lasts two hours", async () => {
    const res = await w.post("/api/hosted/checkout", { email: "c@test.dev" });
    const line = setCookieLine(res, "apunte_checkout");
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/Secure/i);
    expect(line).toMatch(/SameSite=Lax/i);
    expect(line).toMatch(/Max-Age=7200/i);
  });

  it("welcome before payment is 402", async () => {
    const co = await w.checkout("new@test.dev");
    const res = await welcome(co.id, co.cookie);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "not_paid" });
    expect(cookieFrom(res, "apunte_claim")).toBe("");
    expect(await w.userCount()).toBe(1);
  });

  it("welcome without the cookie, or with another checkout's cookie, is refused and creates nobody", async () => {
    const mine = await w.checkout("mine@test.dev");
    const other = await w.checkout("other@test.dev");
    w.pay(mine.id, "mine");
    for (const cookie of [undefined, other.cookie, "apunte_checkout=made-up"]) {
      const res = await welcome(mine.id, cookie);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_link" });
      expect(cookieFrom(res, "apunte_claim")).toBe("");
    }
    expect(await w.userCount()).toBe(1);
    expect(await w.accounts.findUserByEmail("mine@test.dev")).toBeNull();
  });

  it("welcome with an expired checkout cookie or a missing session is refused", async () => {
    const co = await w.checkout("new@test.dev");
    w.pay(co.id, "new");
    expect((await w.post("/api/hosted/welcome", {}, { cookie: co.cookie })).status).toBe(400);
    expect(
      (await w.post("/api/hosted/welcome", { session: 5 }, { cookie: co.cookie })).status,
    ).toBe(400);
    w.clock.now += 2 * 60 * 60 * 1000;
    const res = await welcome(co.id, co.cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_link" });
    expect(await w.userCount()).toBe(1);
  });

  it("welcome twice before registering lands on the same user, one row", async () => {
    const co = await w.checkout("new@test.dev");
    w.pay(co.id, "new");
    const first = await welcome(co.id, co.cookie);
    const second = await welcome(co.id, co.cookie);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ email: "new@test.dev" });
    expect(await w.userCount()).toBe(2);

    // Two claims are out, but exactly one registration ever succeeds.
    const a = await w.register(cookieFrom(first, "apunte_claim"));
    const b = await w.register(cookieFrom(second, "apunte_claim"));
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const user = await w.accounts.findUserByEmail("new@test.dev");
    expect(await w.deps.notes.listPasskeys(user?.id ?? "")).toHaveLength(1);
  });

  it("two welcomes racing create one user", async () => {
    const co = await w.checkout("new@test.dev");
    w.pay(co.id, "new");
    const results = await Promise.all([welcome(co.id, co.cookie), welcome(co.id, co.cookie)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await w.userCount()).toBe(2);
  });

  it("welcome after the passkey exists is already_claimed", async () => {
    const co = await w.checkout("new@test.dev");
    w.pay(co.id, "new");
    const first = await welcome(co.id, co.cookie);
    expect((await w.register(cookieFrom(first, "apunte_claim"))).status).toBe(200);
    const again = await welcome(co.id, co.cookie);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "already_claimed" });
    expect(cookieFrom(again, "apunte_claim")).toBe("");
  });

  it("a payment for an email that another customer's account now holds opens nothing", async () => {
    const co = await w.checkout("dup@test.dev");
    await w.accounts.createPaidUser({
      id: "someone-else",
      email: "dup@test.dev",
      customerId: "cus_first",
      subscriptionId: "sub_first",
      paidUntil: w.deps.now() + YEAR,
      now: w.deps.now(),
    });
    w.pay(co.id, "second");
    const res = await welcome(co.id, co.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "account_exists" });
    expect(cookieFrom(res, "apunte_claim")).toBe("");
  });

  it("treats ' A@B.com ' and a@b.com as one account", async () => {
    expect(normalizeEmail(" A@B.com ")).toBe("a@b.com");
    const co = await w.checkout(" A@B.com ");
    expect(w.billing.checkouts.get(co.id)?.email).toBe("a@b.com");
    w.pay(co.id, "ab");
    expect((await welcome(co.id, co.cookie)).status).toBe(200);
    const res = await w.post("/api/hosted/checkout", { email: "a@b.com" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "account_exists" });
    expect(w.billing.checkouts.size).toBe(1);
  });

  it.each([["nope"], ["a@b"], [""], [`${"a".repeat(300)}@b.com`], [42], [null], [["a@b.com"]]])(
    "rejects the malformed email %j",
    async (email) => {
      const res = await w.post("/api/hosted/checkout", { email });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_email" });
      expect(w.billing.checkouts.size).toBe(0);
    },
  );

  it("rejects a body that is not JSON", async () => {
    const res = await w.post("/api/hosted/checkout", undefined, { raw: "not json" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_email" });
  });

  it("allows five checkouts an hour per IP", async () => {
    for (let i = 0; i < 5; i++) await w.checkout(`u${i}@test.dev`, "9.9.9.9");
    const sixth = await w.post("/api/hosted/checkout", { email: "u6@test.dev" }, { ip: "9.9.9.9" });
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toEqual({ error: "rate_limited" });
    expect(w.billing.checkouts.size).toBe(5);
    // Another address is not held back, and the hour passes.
    await w.checkout("other@test.dev", "8.8.8.8");
    w.clock.now += 60 * 60 * 1000;
    await w.checkout("later@test.dev", "9.9.9.9");
  });

  it("allows five checkouts an hour per email, counted under a hash of it", async () => {
    for (let i = 0; i < 5; i++)
      await w.checkout(i % 2 ? "Same@Test.dev " : "same@test.dev", `4.4.4.${i}`);
    const sixth = await w.post(
      "/api/hosted/checkout",
      { email: "same@test.dev" },
      { ip: "4.4.4.9" },
    );
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toEqual({ error: "rate_limited" });
    expect(w.billing.checkouts.size).toBe(5);
    // Another email from that same address goes through, and the hour passes.
    await w.checkout("else@test.dev", "4.4.4.9");
    w.clock.now += 60 * 60 * 1000;
    await w.checkout("same@test.dev", "4.4.4.9");

    const { results } = await env.DB.prepare("SELECT key FROM rate_limits").all<{ key: string }>();
    const keys = results.map((r) => r.key);
    expect(keys).toContain(`checkout:email:${await hashSecret("same@test.dev")}`);
    expect(JSON.stringify(keys)).not.toMatch(/@/);
  });

  it("a lapsed account's email also gets account_exists", async () => {
    const { user } = await w.paidUser("gone", w.deps.now() - 30 * DAY);
    await w.accounts.markLapsed(user.id, w.deps.now());
    const res = await w.post("/api/hosted/checkout", { email: "GONE@test.dev" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "account_exists" });
  });

  it("refuses a foreign origin on every sign-up route", async () => {
    for (const path of ["checkout", "welcome", "claim"]) {
      const res = await w.post(
        `/api/hosted/${path}`,
        { email: "x@test.dev" },
        { headers: { Origin: "https://evil.example" } },
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "bad_origin" });
    }
  });
});

describe("claim", () => {
  it("a finish link works until the account has a passkey", async () => {
    const { user } = await w.paidUser("fin");
    const token = await link("finish", user.id);
    const res = await w.post("/api/hosted/claim", { token });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "fin@test.dev", kind: "finish" });
    const claim = cookieFrom(res, "apunte_claim");
    expect(setCookieLine(res, "apunte_claim")).toMatch(/Max-Age=1800/i);

    // First opened in an email app's browser that can't make passkeys, then in Chrome.
    const again = await w.post("/api/hosted/claim", { token });
    expect(again.status).toBe(200);

    const registered = await w.register(claim);
    expect(registered.status).toBe(200);
    expect(cookieFrom(registered, "apunte_session")).not.toBe("");

    const after = await w.post("/api/hosted/claim", { token });
    expect(after.status).toBe(409);
    expect(await after.json()).toEqual({ error: "already_claimed" });
  });

  it("two browsers claiming one finish link: only one makes the first passkey", async () => {
    const { user } = await w.paidUser("fin");
    const token = await link("finish", user.id);
    const claims = await Promise.all([
      w.post("/api/hosted/claim", { token }),
      w.post("/api/hosted/claim", { token }),
    ]);
    expect(claims.map((r) => r.status)).toEqual([200, 200]);
    const regs = await Promise.all(claims.map((r) => w.register(cookieFrom(r, "apunte_claim"))));
    expect(regs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await w.deps.notes.listPasskeys(user.id)).toHaveLength(1);
  });

  it("an expired, unknown, malformed or wrong-kind link is invalid", async () => {
    const { user } = await w.paidUser("fin");
    const expired = await link("finish", user.id, 1000);
    w.clock.now += 1000;
    const claimKind = newSecret();
    await w.accounts.putLink(await hashSecret(claimKind), {
      userId: user.id,
      kind: "claim",
      ref: null,
      expiresAt: w.deps.now() + 60_000,
    });
    for (const token of [expired, "unknown", "", 7, null, claimKind]) {
      const res = await w.post("/api/hosted/claim", { token });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_link" });
      expect(cookieFrom(res, "apunte_claim")).toBe("");
    }
  });

  it("a finish link for a user who has a passkey is already_claimed and stays unused", async () => {
    const { user } = await w.paidUser("fin");
    await w.addKey(user.id);
    const token = await link("finish", user.id);
    const res = await w.post("/api/hosted/claim", { token });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_claimed" });
    expect((await w.accounts.getLink(await hashSecret(token)))?.usedAt).toBeNull();
  });

  it("a recover link signs out the user's sessions and lets them add a passkey", async () => {
    const { user, cookie } = await w.paidUser("rec");
    const other = await w.paidUser("bystander");
    await w.addKey(user.id);
    expect(
      ((await (await w.get("/api/auth/me", cookie)).json()) as { signedIn: boolean }).signedIn,
    ).toBe(true);

    const token = await link("recover", user.id);
    const res = await w.post("/api/hosted/claim", { token });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "rec@test.dev", kind: "recover" });
    expect(
      ((await (await w.get("/api/auth/me", cookie)).json()) as { signedIn: boolean }).signedIn,
    ).toBe(false);
    expect(
      ((await (await w.get("/api/auth/me", other.cookie)).json()) as { signedIn: boolean })
        .signedIn,
    ).toBe(true);

    const registered = await w.register(cookieFrom(res, "apunte_claim"));
    expect(registered.status).toBe(200);
    expect(await w.deps.notes.listPasskeys(user.id)).toHaveLength(2);
    expect((await w.post("/api/hosted/claim", { token })).status).toBe(400);
  });

  it("claimFor marks a recovery claim so it is not mistaken for a first claim", async () => {
    const { user } = await w.paidUser("rec");
    await w.addKey(user.id);
    let plain = "";
    const fakeContext = {
      header: (_name: string, value: string) => {
        plain = value.split(";")[0]?.split("=")[1] ?? "";
      },
    };
    await claimFor(w.deps, fakeContext as never, user.id, "recover");
    expect(await w.accounts.getLink(await hashSecret(plain))).toMatchObject({
      userId: user.id,
      kind: "claim",
      ref: "recover",
      usedAt: null,
    });
  });
});

describe("renewal through welcome", () => {
  it("a renewal checkout extends paid_until and creates nobody", async () => {
    const { user } = await w.paidUser("ren", w.deps.now() + 10 * DAY);
    const co = await w.billing.createCheckout({
      customerId: "cus_ren",
      userId: user.id,
      successUrl: `${ORIGIN}/welcome?session={CHECKOUT_ID}`,
      cancelUrl: `${ORIGIN}/`,
    });
    const secret = newSecret();
    await w.accounts.putLink(await hashSecret(secret), {
      userId: user.id,
      kind: "checkout",
      ref: co.id,
      expiresAt: w.deps.now() + 60_000,
    });
    const until = w.deps.now() + 10 * DAY + YEAR;
    w.billing.pay(co.id, { customerId: "cus_ren", subscriptionId: "sub_ren2", paidUntil: until });
    const before = await w.userCount();

    const res = await welcome(co.id, `apunte_checkout=${secret}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ renewed: true });
    expect(cookieFrom(res, "apunte_claim")).toBe("");
    expect(setCookieLine(res, "apunte_checkout")).toMatch(/Max-Age=0/i);
    expect(await w.userCount()).toBe(before);
    expect(await w.mustUser(user.id)).toMatchObject({
      paidUntil: until,
      billingSubId: "sub_ren2",
      status: "active",
    });
    // The link is spent.
    expect((await welcome(co.id, `apunte_checkout=${secret}`)).status).toBe(400);
  });

  it("a renewal that was refunded is not brought back by opening its welcome link", async () => {
    const { user } = await w.paidUser("ren", w.deps.now() + 10 * DAY);
    const co = await w.billing.createCheckout({
      customerId: "cus_ren",
      userId: user.id,
      successUrl: "x",
      cancelUrl: "y",
    });
    const secret = newSecret();
    await w.accounts.putLink(await hashSecret(secret), {
      userId: user.id,
      kind: "checkout",
      ref: co.id,
      expiresAt: w.deps.now() + 60_000,
    });
    const until = w.deps.now() + 2 * YEAR;
    w.billing.pay(co.id, { customerId: "cus_ren", subscriptionId: "sub_ren2", paidUntil: until });
    // The provider reports the payment, then its refund, before the browser comes back.
    await applyEvent(w.deps, {
      id: "evt_paid",
      type: "paid",
      customerId: "cus_ren",
      subscriptionId: "sub_ren2",
      email: null,
      paidUntil: until,
      userId: user.id,
    });
    await applyEvent(w.deps, { id: "evt_rev", type: "reversed", customerId: "cus_ren" });
    const lapsed = await w.mustUser(user.id);
    expect(lapsed).toMatchObject({ status: "lapsed", paidUntil: w.deps.now() });

    await welcome(co.id, `apunte_checkout=${secret}`);
    expect(await w.mustUser(user.id)).toEqual(lapsed);
  });

  it("a renewal checkout does not answer to a cookie made for someone else", async () => {
    const { user } = await w.paidUser("ren", w.deps.now() + 10 * DAY);
    const co = await w.billing.createCheckout({
      customerId: "cus_ren",
      userId: user.id,
      successUrl: "x",
      cancelUrl: "y",
    });
    const secret = newSecret();
    await w.accounts.putLink(await hashSecret(secret), {
      userId: null,
      kind: "checkout",
      ref: co.id,
      expiresAt: w.deps.now() + 60_000,
    });
    w.billing.pay(co.id, {
      customerId: "cus_ren",
      subscriptionId: "sub_ren2",
      paidUntil: w.deps.now() + 2 * YEAR,
    });
    expect((await welcome(co.id, `apunte_checkout=${secret}`)).status).toBe(400);
    expect((await w.mustUser(user.id)).paidUntil).toBe(w.deps.now() + 10 * DAY);
  });
});
