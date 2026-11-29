import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { newToken } from "../../src/server/auth/tokens.js";
import type { BillingEvent } from "../../src/server/hosted/billing.js";
import { applyEvent } from "../../src/server/hosted/billing-routes.js";
import { hashSecret } from "../../src/server/hosted/links.js";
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
let eventNo = 0;
beforeEach(async () => {
  w = await hostedWorld();
  eventNo = 0;
});

const NOTE = "00000000-0000-4000-8000-00000000000a";

function paid(
  n: string,
  paidUntil: number,
  extra: Partial<Extract<BillingEvent, { type: "paid" }>> = {},
): BillingEvent {
  eventNo += 1;
  return {
    id: `evt_${eventNo}`,
    type: "paid",
    customerId: `cus_${n}`,
    subscriptionId: `sub_${n}`,
    email: `${n}@test.dev`,
    paidUntil,
    userId: null,
    ...extra,
  };
}

// Delivers an event as the provider would, through the webhook.
async function deliver(event: BillingEvent, signature: string | null = "good") {
  w.billing.nextEvent = event;
  return w.app.request(`${ORIGIN}/api/hosted/webhook`, {
    method: "POST",
    headers: signature === null ? {} : { "Stripe-Signature": signature },
    body: JSON.stringify({ any: "payload" }),
  });
}

async function writeNote(cookie: string) {
  return w.app.request(`${ORIGIN}/api/notes/${NOTE}`, {
    method: "PUT",
    headers: { Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ body: "# Kept\ntext", version: 0 }),
  });
}

describe("webhook", () => {
  it("a bad or missing signature is 400 and nothing changes", async () => {
    const now = w.deps.now();
    for (const signature of ["bad", null]) {
      const res = await deliver(paid("new", now + YEAR), signature);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_signature" });
    }
    expect(await w.userCount()).toBe(1);
    // The event was not recorded as seen either: a properly signed copy still applies.
    eventNo -= 1;
    expect((await deliver(paid("new", now + YEAR))).status).toBe(200);
    expect(await w.userCount()).toBe(2);
  });

  it("needs no session and no origin", async () => {
    const res = await deliver({ id: "evt_x", type: "ignored" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("paid for an unknown customer with an email creates the account, with no passkey yet", async () => {
    const until = w.deps.now() + YEAR;
    expect((await deliver(paid("new", until, { email: " New@Test.dev " }))).status).toBe(200);
    const user = await w.accounts.findUserByCustomer("cus_new");
    expect(user).toMatchObject({
      email: "new@test.dev",
      plan: "paid",
      status: "active",
      paidUntil: until,
      billingSubId: "sub_new",
    });
    expect(await w.deps.notes.listPasskeys(user?.id ?? "")).toEqual([]);
  });

  it("paid for an unknown customer without an email creates nobody", async () => {
    await deliver(paid("new", w.deps.now() + YEAR, { email: null }));
    expect(await w.userCount()).toBe(1);
  });

  it("paid for a known customer moves paid_until forward", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() + 5 * DAY);
    const until = w.deps.now() + 5 * DAY + YEAR;
    await deliver(paid("ann", until, { subscriptionId: "sub_ann2", email: null }));
    expect(await w.mustUser(user.id)).toMatchObject({ paidUntil: until, billingSubId: "sub_ann2" });
    expect(await w.userCount()).toBe(2);
  });

  it("paid reactivates a lapsed account with its notes intact", async () => {
    const { user, cookie } = await w.paidUser("ann", w.deps.now() + DAY);
    expect((await writeNote(cookie)).status).toBe(200);
    w.clock.now += 20 * DAY;
    await w.accounts.markLapsed(user.id, w.deps.now());
    await env.DB.prepare("UPDATE users SET delete_warned_at = ? WHERE id = ?")
      .bind(w.deps.now(), user.id)
      .run();
    const blocked = await w.app.request(`${ORIGIN}/api/notes/${NOTE}`, {
      method: "DELETE",
      headers: { Origin: ORIGIN, Cookie: cookie },
    });
    expect(blocked.status).toBe(402);

    const until = w.deps.now() + YEAR;
    await deliver(paid("ann", until));
    expect(await w.mustUser(user.id)).toMatchObject({
      status: "active",
      lapsedAt: null,
      paidUntil: until,
    });
    const warned = await env.DB.prepare("SELECT delete_warned_at AS at FROM users WHERE id = ?")
      .bind(user.id)
      .first<{ at: number | null }>();
    expect(warned?.at).toBeNull();
    expect((await w.deps.notes.getNote(user.id, NOTE))?.body).toBe("# Kept\ntext");
    const me = (await (await w.get("/api/auth/me", cookie)).json()) as {
      account: { state: string };
    };
    expect(me.account.state).toBe("active");
  });

  it("paid naming a user id extends that user", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() + DAY);
    const until = w.deps.now() + YEAR;
    await deliver(paid("ann", until, { userId: user.id, email: null }));
    expect((await w.mustUser(user.id)).paidUntil).toBe(until);
  });

  it("the same event id twice: the second changes nothing", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() + DAY);
    const first = paid("ann", w.deps.now() + YEAR);
    await deliver(first);
    const after = await w.mustUser(user.id);
    // A replay carrying different content under the same id is still a replay.
    const replay = await deliver({ ...first, paidUntil: w.deps.now() + 5 * YEAR } as BillingEvent);
    expect(replay.status).toBe(200);
    expect(await w.mustUser(user.id)).toEqual(after);

    // A replayed reversal does not lapse an account that has paid again since.
    await deliver({ id: "evt_rev", type: "reversed", customerId: "cus_ann" });
    await deliver(paid("ann", w.deps.now() + 2 * YEAR, { subscriptionId: "sub_ann2" }));
    await deliver({ id: "evt_rev", type: "reversed", customerId: "cus_ann" });
    expect(await w.mustUser(user.id)).toMatchObject({
      status: "active",
      paidUntil: w.deps.now() + 2 * YEAR,
    });
  });

  it("an event that fails half way is applied when the provider retries it", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() + DAY);
    const extendPaid = w.accounts.extendPaid.bind(w.accounts);
    let failures = 1;
    w.accounts.extendPaid = async (...args) => {
      if (failures-- > 0) throw new Error("database is down");
      await extendPaid(...args);
    };
    const event = paid("ann", w.deps.now() + YEAR);
    const first = await deliver(event);
    expect(first.status).toBe(500);
    expect((await w.mustUser(user.id)).paidUntil).toBe(w.deps.now() + DAY);

    const retry = await deliver(event);
    expect(retry.status).toBe(200);
    expect((await w.mustUser(user.id)).paidUntil).toBe(w.deps.now() + YEAR);
    // Applied now, so a third copy is a replay again.
    expect(await w.accounts.seenEvent(event.id, w.deps.now())).toBe(true);
  });

  it("a late paid event for a reversed subscription does not reactivate; a new one does", async () => {
    const until = w.deps.now() + YEAR;
    await deliver(paid("ann", until));
    const user = await w.accounts.findUserByCustomer("cus_ann");
    if (!user) throw new Error("no user");
    const cookie = await w.sessionFor(user.id);
    expect((await writeNote(cookie)).status).toBe(200);

    await deliver({ id: "evt_rev", type: "reversed", customerId: "cus_ann" });
    // The invoice event for the same payment arrives late, or is sent again.
    await deliver(paid("ann", until));
    await deliver(paid("ann", until + YEAR));
    expect(await w.mustUser(user.id)).toMatchObject({
      status: "lapsed",
      lapsedAt: w.deps.now(),
      paidUntil: w.deps.now(),
    });
    const blocked = await w.app.request(`${ORIGIN}/api/notes/${NOTE}`, {
      method: "PUT",
      headers: { Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Changed", version: 1 }),
    });
    expect(blocked.status).toBe(402);

    await deliver(paid("ann", until, { subscriptionId: "sub_ann2" }));
    expect(await w.mustUser(user.id)).toMatchObject({
      status: "active",
      lapsedAt: null,
      paidUntil: until,
      billingSubId: "sub_ann2",
    });
    const allowed = await w.app.request(`${ORIGIN}/api/notes/${NOTE}`, {
      method: "PUT",
      headers: { Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Changed", version: 1 }),
    });
    expect(allowed.status).toBe(200);
  });

  it("an old paid event on a lapsed account leaves it lapsed and its deletion date alone", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() + DAY);
    w.clock.now += 20 * DAY;
    const lapsedAt = w.deps.now();
    await w.accounts.markLapsed(user.id, lapsedAt);
    w.clock.now += 5 * DAY;
    for (const until of [lapsedAt - 30 * DAY, lapsedAt, w.deps.now()]) {
      await deliver(paid("ann", until, { subscriptionId: "sub_late" }));
    }
    expect(await w.mustUser(user.id)).toMatchObject({
      status: "lapsed",
      lapsedAt,
      billingSubId: "sub_ann",
    });
  });

  it("refuses a body over 1 MB, declared or not, before parsing it", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() + DAY);
    w.billing.nextEvent = paid("ann", w.deps.now() + YEAR);
    let parsed = 0;
    const parseWebhook = w.billing.parseWebhook.bind(w.billing);
    w.billing.parseWebhook = async (...args) => {
      parsed += 1;
      return parseWebhook(...args);
    };
    const big = "x".repeat(1024 * 1024 + 1);
    const declared = await w.app.request(`${ORIGIN}/api/hosted/webhook`, {
      method: "POST",
      headers: { "Stripe-Signature": "good", "Content-Length": String(big.length) },
      body: big,
    });
    // No Content-Length: the stream is cut off at the cap.
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > 2 * 1024 * 1024) return controller.close();
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const streamed = await w.app.request(
      new Request(`${ORIGIN}/api/hosted/webhook`, {
        method: "POST",
        headers: { "Stripe-Signature": "good" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    for (const res of [declared, streamed]) {
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "too_large" });
    }
    expect(parsed).toBe(0);
    expect((await w.mustUser(user.id)).paidUntil).toBe(w.deps.now() + DAY);

    // Exactly 1 MB is read and handed on.
    const exact = await w.app.request(`${ORIGIN}/api/hosted/webhook`, {
      method: "POST",
      headers: { "Stripe-Signature": "good" },
      body: "x".repeat(1024 * 1024),
    });
    expect(exact.status).toBe(200);
    expect(parsed).toBe(1);
  });

  it("a replayed paid event for a new customer creates one user", async () => {
    const event = paid("new", w.deps.now() + YEAR);
    await deliver(event);
    await deliver(event);
    expect(await w.userCount()).toBe(2);
  });

  it("an older paid after a newer one never moves paid_until backwards", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() + DAY);
    const newer = w.deps.now() + 2 * YEAR;
    await deliver(paid("ann", newer));
    await deliver(paid("ann", w.deps.now() + YEAR));
    expect((await w.mustUser(user.id)).paidUntil).toBe(newer);
  });

  it("no event for a deleted customer ever recreates the account", async () => {
    const { user } = await w.paidUser("gone");
    await w.accounts.deleteUser(user.id, w.deps.now());
    expect(await w.accounts.isDeletedCustomer("cus_gone")).toBe(true);
    expect(await w.userCount()).toBe(1);

    const events: BillingEvent[] = [
      paid("gone", w.deps.now() + YEAR),
      paid("gone", w.deps.now() + YEAR, { userId: user.id }),
      { id: "evt_e", type: "ended", customerId: "cus_gone" },
      { id: "evt_r", type: "reversed", customerId: "cus_gone" },
    ];
    for (const event of events) expect((await deliver(event)).status).toBe(200);
    expect(await w.userCount()).toBe(1);
    expect(await w.accounts.findUserByCustomer("cus_gone")).toBeNull();
    expect(await w.accounts.findUserByEmail("gone@test.dev")).toBeNull();
  });

  it("payment seen by the webhook first and then by /welcome makes one user", async () => {
    const co = await w.checkout("new@test.dev");
    w.pay(co.id, "new");
    await deliver(paid("new", w.deps.now() + YEAR));
    const res = await w.post("/api/hosted/welcome", { session: co.id }, { cookie: co.cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "new@test.dev" });
    expect(await w.userCount()).toBe(2);
    expect((await w.register(cookieFrom(res, "apunte_claim"))).status).toBe(200);
  });

  it("payment seen by /welcome first and then by the webhook makes one user", async () => {
    const co = await w.checkout("new@test.dev");
    w.pay(co.id, "new");
    const res = await w.post("/api/hosted/welcome", { session: co.id }, { cookie: co.cookie });
    expect(res.status).toBe(200);
    await deliver(paid("new", w.deps.now() + YEAR));
    expect(await w.userCount()).toBe(2);
    expect((await w.accounts.findUserByCustomer("cus_new"))?.paidUntil).toBe(w.deps.now() + YEAR);
  });

  it("the webhook and /welcome racing make one user", async () => {
    const co = await w.checkout("new@test.dev");
    w.pay(co.id, "new");
    const [hook, res] = await Promise.all([
      deliver(paid("new", w.deps.now() + YEAR)),
      w.post("/api/hosted/welcome", { session: co.id }, { cookie: co.cookie }),
    ]);
    expect(hook.status).toBe(200);
    expect(res.status).toBe(200);
    expect(await w.userCount()).toBe(2);
  });

  it("two paid events racing for one new customer make one user", async () => {
    const until = w.deps.now() + YEAR;
    await Promise.all([
      applyEvent(w.deps, paid("new", until)),
      applyEvent(w.deps, paid("new", until + DAY)),
    ]);
    expect(await w.userCount()).toBe(2);
    expect((await w.accounts.findUserByCustomer("cus_new"))?.paidUntil).toBe(until + DAY);
  });

  it("a paid event for an email held by another customer changes nothing", async () => {
    const { user } = await w.paidUser("ann");
    const before = await w.mustUser(user.id);
    await deliver(paid("other", w.deps.now() + 9 * YEAR, { email: "ann@test.dev" }));
    expect(await w.mustUser(user.id)).toEqual(before);
    expect(await w.userCount()).toBe(2);
  });

  it("ended leaves paid_until and status alone", async () => {
    const { user } = await w.paidUser("ann");
    const before = await w.mustUser(user.id);
    expect((await deliver({ id: "evt_e", type: "ended", customerId: "cus_ann" })).status).toBe(200);
    expect(await w.mustUser(user.id)).toEqual(before);
  });

  it("reversed stops writes at once, with no grace, and reads still work", async () => {
    const { user, cookie } = await w.paidUser("ann");
    expect((await writeNote(cookie)).status).toBe(200);
    await deliver({ id: "evt_r", type: "reversed", customerId: "cus_ann" });
    expect(await w.mustUser(user.id)).toMatchObject({
      status: "lapsed",
      lapsedAt: w.deps.now(),
      paidUntil: w.deps.now(),
    });
    const res = await w.app.request(`${ORIGIN}/api/notes/${NOTE}`, {
      method: "PUT",
      headers: { Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "# Changed", version: 1 }),
    });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "plan_ended" });
    expect((await w.get(`/api/notes/${NOTE}`, cookie)).status).toBe(200);
  });

  it("reversed for an unknown customer is accepted and does nothing", async () => {
    expect(
      (await deliver({ id: "evt_r", type: "reversed", customerId: "cus_nobody" })).status,
    ).toBe(200);
    expect(await w.userCount()).toBe(1);
  });
});

describe("renew", () => {
  it("returns a checkout URL that carries the user's id and customer id", async () => {
    const { user, cookie } = await w.paidUser("ann");
    const res = await w.post("/api/hosted/renew", {}, { cookie });
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const id = url.split("/").pop() ?? "";
    expect(w.billing.checkouts.get(id)).toMatchObject({
      url,
      userId: user.id,
      customerId: "cus_ann",
      email: "",
      successUrl: `${ORIGIN}/welcome?session=${id}`,
      cancelUrl: `${ORIGIN}/`,
    });
    expect(setCookieLine(res, "apunte_checkout")).toMatch(/Max-Age=7200/i);
    const secret = cookieFrom(res, "apunte_checkout").split("=")[1] ?? "";
    expect(await w.accounts.getLink(await hashSecret(secret))).toEqual({
      userId: user.id,
      kind: "checkout",
      ref: id,
      expiresAt: w.deps.now() + 2 * 60 * 60 * 1000,
      usedAt: null,
    });
  });

  it("a lapsed user renews and comes back through welcome", async () => {
    const { user, cookie } = await w.paidUser("ann", w.deps.now() - 30 * DAY);
    await w.accounts.markLapsed(user.id, w.deps.now());
    const res = await w.post("/api/hosted/renew", {}, { cookie });
    expect(res.status).toBe(200);
    const id = ((await res.json()) as { url: string }).url.split("/").pop() ?? "";
    const until = w.deps.now() + YEAR;
    w.billing.pay(id, { customerId: "cus_ann", subscriptionId: "sub_ann2", paidUntil: until });
    const back = await w.post(
      "/api/hosted/welcome",
      { session: id },
      { cookie: `${cookie}; ${cookieFrom(res, "apunte_checkout")}` },
    );
    expect(await back.json()).toEqual({ renewed: true });
    expect(await w.mustUser(user.id)).toMatchObject({
      status: "active",
      lapsedAt: null,
      paidUntil: until,
    });
  });

  it("refuses a token, a missing session, a foreign origin and the owner", async () => {
    const { user } = await w.paidUser("ann");
    const token = newToken();
    await w.deps.notes.createToken({
      id: crypto.randomUUID(),
      userId: user.id,
      name: "t",
      hash: await token.hash,
      scope: "write",
      now: w.deps.now(),
    });
    for (const path of ["/api/hosted/renew", "/api/hosted/portal"]) {
      const viaToken = await w.app.request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token.plain}` },
      });
      expect(viaToken.status).toBe(403);
      expect(await viaToken.json()).toEqual({ error: "session_required" });
      expect((await w.post(path, {})).status).toBe(401);
    }
    const { cookie } = await w.paidUser("bea");
    const foreign = await w.post(
      "/api/hosted/renew",
      {},
      { cookie, headers: { Origin: "https://evil.example" } },
    );
    expect(foreign.status).toBe(403);

    const owner = await w.post("/api/hosted/renew", {}, { cookie: w.cookie });
    expect(owner.status).toBe(400);
    expect(await owner.json()).toEqual({ error: "not_paid_account" });
    expect(w.billing.checkouts.size).toBe(0);
  });
});

describe("portal", () => {
  it("returns the billing portal URL for the user's own customer", async () => {
    const { cookie } = await w.paidUser("ann");
    const res = await w.post("/api/hosted/portal", {}, { cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: `https://billing.test/portal/cus_ann?return=${encodeURIComponent(`${ORIGIN}/settings`)}`,
    });
  });

  it("the owner, who has no customer, gets 400", async () => {
    const res = await w.post("/api/hosted/portal", {}, { cookie: w.cookie });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "no_billing_customer" });
  });
});
