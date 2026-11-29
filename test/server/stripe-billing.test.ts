import { describe, expect, it } from "vitest";
import { type CfEmailBinding, CfMailer } from "../../src/server/hosted/cf-mailer.js";
import { StripeBilling } from "../../src/server/hosted/stripe-billing.js";

const SECRET = "sk_test_123";
const HOOK_SECRET = "whsec_test_123";
const T0 = 1_800_000_000_000;
const NOW = () => T0;

type Call = {
  url: string;
  method: string;
  headers: Headers;
  body: string;
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stub(handler: (call: Call) => Response): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const raw = init?.body;
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: raw instanceof URLSearchParams ? raw.toString() : typeof raw === "string" ? raw : "",
    };
    calls.push(call);
    return handler(call);
  };
  return { fetch: f as typeof fetch, calls };
}

function only(calls: Call[]): Call {
  expect(calls).toHaveLength(1);
  const call = calls[0];
  if (!call) throw new Error("Expected one call");
  return call;
}

function billing(fetchFn: typeof fetch): StripeBilling {
  return new StripeBilling({
    secretKey: SECRET,
    webhookSecret: HOOK_SECRET,
    priceId: "price_123",
    priceLabel: "$12 a year",
    fetch: fetchFn,
    now: NOW,
  });
}

async function signed(body: string, secret = HOOK_SECRET, timestamp = Math.floor(T0 / 1000)) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${body}`),
  );
  const hex = [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${hex}`;
}

function event(type: string, object: Record<string, unknown>): string {
  return JSON.stringify({ id: "evt_1", object: "event", type, data: { object } });
}

const checkoutArgs = {
  email: "ada@example.com",
  successUrl: "https://app.example.com/thanks?session={CHECKOUT_ID}",
  cancelUrl: "https://app.example.com/cancel",
};

describe("StripeBilling webhook signature", () => {
  it("accepts a correctly signed body", async () => {
    const body = event("invoice.created", { id: "in_1" });
    expect(
      await billing(stub(() => json({})).fetch).parseWebhook(body, await signed(body)),
    ).toEqual({ id: "evt_1", type: "ignored" });
  });

  it("accepts a body with several v1 signatures when one matches", async () => {
    const body = event("invoice.created", { id: "in_1" });
    const signature = `${await signed(body)},v1=deadbeef`;
    expect(await billing(stub(() => json({})).fetch).parseWebhook(body, signature)).toEqual({
      id: "evt_1",
      type: "ignored",
    });
  });

  it("rejects a wrong secret, an altered body, a missing header and a bad signature", async () => {
    const body = event("invoice.created", { id: "in_1" });
    const api = billing(stub(() => json({})).fetch);
    expect(await api.parseWebhook(body, await signed(body, "whsec_wrong"))).toBeNull();
    expect(await api.parseWebhook(`${body} `, await signed(body))).toBeNull();
    expect(await api.parseWebhook(body, null)).toBeNull();
    const t = Math.floor(T0 / 1000);
    expect(await api.parseWebhook(body, `t=${t},v1=zz`)).toBeNull();
    expect(await api.parseWebhook(body, `v1=abc`)).toBeNull();
  });

  it("rejects timestamps more than five minutes away from now", async () => {
    const body = event("invoice.created", { id: "in_1" });
    const api = billing(stub(() => json({})).fetch);
    const t = Math.floor(T0 / 1000);
    expect(await api.parseWebhook(body, await signed(body, HOOK_SECRET, t - 360))).toBeNull();
    expect(await api.parseWebhook(body, await signed(body, HOOK_SECRET, t + 360))).toBeNull();
    expect(await api.parseWebhook(body, await signed(body, HOOK_SECRET, t - 240))).toEqual({
      id: "evt_1",
      type: "ignored",
    });
  });

  it("rejects a body that is not JSON", async () => {
    const body = "not json";
    expect(
      await billing(stub(() => json({})).fetch).parseWebhook(body, await signed(body)),
    ).toBeNull();
  });
});

describe("StripeBilling webhook events", () => {
  it("maps checkout.session.completed to paid, reading the expanded subscription", async () => {
    const body = event("checkout.session.completed", {
      id: "cs_1",
      object: "checkout.session",
      mode: "subscription",
      payment_status: "paid",
      customer: "cus_1",
      subscription: "sub_1",
      customer_details: { email: "ada@example.com" },
      customer_email: null,
      client_reference_id: "u1",
    });
    const { fetch, calls } = stub((call) => {
      expect(call.url).toBe("https://api.stripe.com/v1/subscriptions/sub_1");
      return json({ id: "sub_1", items: { data: [{ current_period_end: 1_900_000_000 }] } });
    });
    expect(await billing(fetch).parseWebhook(body, await signed(body))).toEqual({
      id: "evt_1",
      type: "paid",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      email: "ada@example.com",
      paidUntil: 1_900_000_000_000,
      userId: "u1",
    });
    expect(calls).toHaveLength(1);
  });

  it("ignores an unpaid checkout or one without a customer and subscription", async () => {
    const api = billing(stub(() => json({})).fetch);
    const unpaid = event("checkout.session.completed", {
      id: "cs_2",
      payment_status: "unpaid",
      customer: "cus_2",
      subscription: "sub_2",
    });
    expect(await api.parseWebhook(unpaid, await signed(unpaid))).toEqual({
      id: "evt_1",
      type: "ignored",
    });
    const incomplete = event("checkout.session.completed", {
      id: "cs_3",
      payment_status: "paid",
      customer: "cus_3",
    });
    expect(await api.parseWebhook(incomplete, await signed(incomplete))).toEqual({
      id: "evt_1",
      type: "ignored",
    });
  });

  it("maps invoice.paid with the Basil+ parent.subscription_details shape", async () => {
    const body = event("invoice.paid", {
      id: "in_1",
      object: "invoice",
      customer: "cus_2",
      parent: { subscription_details: { subscription: "sub_2" } },
      customer_email: "basil@example.com",
      lines: {
        data: [
          {
            period: { end: 1_900_000_000 },
            pricing: { price_details: { price: "price_123", product: "prod_1" } },
          },
        ],
      },
    });
    const { fetch, calls } = stub(() => json({}));
    expect(await billing(fetch).parseWebhook(body, await signed(body))).toEqual({
      id: "evt_1",
      type: "paid",
      customerId: "cus_2",
      subscriptionId: "sub_2",
      email: "basil@example.com",
      paidUntil: 1_900_000_000_000,
      userId: null,
    });
    expect(calls).toEqual([]);
  });

  it("maps legacy invoice.paid and fetches the subscription period end", async () => {
    const body = event("invoice.paid", {
      id: "in_2",
      object: "invoice",
      customer: { id: "cus_3" },
      subscription: "sub_3",
      customer_email: "legacy@example.com",
      lines: { data: [] },
    });
    const { fetch, calls } = stub((call) => {
      expect(call.url).toBe("https://api.stripe.com/v1/subscriptions/sub_3");
      return json({ id: "sub_3", current_period_end: 1_800_000_000 });
    });
    expect(await billing(fetch).parseWebhook(body, await signed(body))).toEqual({
      id: "evt_1",
      type: "paid",
      customerId: "cus_3",
      subscriptionId: "sub_3",
      email: "legacy@example.com",
      paidUntil: 1_800_000_000_000,
      userId: null,
    });
    expect(calls).toHaveLength(1);
  });

  it("ignores an invoice.paid without a subscription or customer", async () => {
    const api = billing(stub(() => json({})).fetch);
    const body = event("invoice.paid", { id: "in_3", customer: "cus_4", lines: { data: [] } });
    expect(await api.parseWebhook(body, await signed(body))).toEqual({
      id: "evt_1",
      type: "ignored",
    });
  });

  it("rejects an event with no usable id", async () => {
    const api = billing(stub(() => json({})).fetch);
    for (const id of ["", "   ", undefined, null, 7]) {
      const body = JSON.stringify({
        id,
        type: "charge.refunded",
        data: { object: { customer: "cus_1" } },
      });
      expect(await api.parseWebhook(body, await signed(body))).toBeNull();
    }
  });

  it("ignores an invoice.paid for another price", async () => {
    const { fetch, calls } = stub(() => json({}));
    for (const line of [
      { period: { end: 1_900_000_000 }, pricing: { price_details: { price: "price_other" } } },
      { period: { end: 1_900_000_000 }, price: { id: "price_other" } },
    ]) {
      const body = event("invoice.paid", {
        id: "in_9",
        customer: "cus_9",
        parent: { subscription_details: { subscription: "sub_9" } },
        customer_email: "other@example.com",
        lines: { data: [line] },
      });
      expect(await billing(fetch).parseWebhook(body, await signed(body))).toEqual({
        id: "evt_1",
        type: "ignored",
      });
    }
    expect(calls).toEqual([]);
  });

  it("accepts the legacy line price shape for our price", async () => {
    const body = event("invoice.paid", {
      id: "in_9",
      customer: "cus_9",
      subscription: "sub_9",
      customer_email: null,
      lines: { data: [{ period: { end: 1_900_000_000 }, price: { id: "price_123" } }] },
    });
    const api = billing(stub(() => json({})).fetch);
    expect(await api.parseWebhook(body, await signed(body))).toMatchObject({
      type: "paid",
      paidUntil: 1_900_000_000_000,
    });
  });

  it("checks the subscription's price when the invoice lines name none", async () => {
    const body = event("invoice.paid", {
      id: "in_9",
      customer: "cus_9",
      subscription: "sub_9",
      lines: { data: [{ period: { end: 1_900_000_000 } }] },
    });
    const other = stub(() =>
      json({ id: "sub_9", items: { data: [{ price: { id: "price_other" } }] } }),
    );
    expect(await billing(other.fetch).parseWebhook(body, await signed(body))).toEqual({
      id: "evt_1",
      type: "ignored",
    });
    expect(other.calls).toHaveLength(1);
    const ours = stub(() => json({ id: "sub_9", items: { data: [{ price: "price_123" }] } }));
    expect(await billing(ours.fetch).parseWebhook(body, await signed(body))).toMatchObject({
      type: "paid",
      subscriptionId: "sub_9",
      paidUntil: 1_900_000_000_000,
    });
  });

  it("ignores a checkout that is not a subscription, or is for another price", async () => {
    const session = {
      id: "cs_9",
      mode: "subscription",
      payment_status: "paid",
      customer: "cus_9",
      subscription: "sub_9",
      customer_email: "other@example.com",
    };
    const ours = { price: { id: "price_123" }, current_period_end: 1_900_000_000 };
    const theirs = { price: { id: "price_other" }, current_period_end: 1_900_000_000 };

    for (const mode of ["payment", "setup", undefined]) {
      const { fetch, calls } = stub(() => json({ id: "sub_9", items: { data: [ours] } }));
      const body = event("checkout.session.completed", { ...session, mode });
      expect(await billing(fetch).parseWebhook(body, await signed(body))).toEqual({
        id: "evt_1",
        type: "ignored",
      });
      expect(calls).toEqual([]);
    }

    const body = event("checkout.session.completed", session);
    const wrong = stub(() => json({ id: "sub_9", items: { data: [theirs] } }));
    expect(await billing(wrong.fetch).parseWebhook(body, await signed(body))).toEqual({
      id: "evt_1",
      type: "ignored",
    });
    // Ours among several items is ours.
    const mixed = stub(() => json({ id: "sub_9", items: { data: [theirs, ours] } }));
    expect(await billing(mixed.fetch).parseWebhook(body, await signed(body))).toMatchObject({
      type: "paid",
      customerId: "cus_9",
    });
  });

  it("ignores a payment with no period end", async () => {
    const checkout = event("checkout.session.completed", {
      id: "cs_9",
      mode: "subscription",
      payment_status: "paid",
      customer: "cus_9",
      subscription: "sub_9",
    });
    for (const sub of [
      { id: "sub_9" },
      { id: "sub_9", current_period_end: 0 },
      { id: "sub_9", items: { data: [{ price: { id: "price_123" }, current_period_end: null }] } },
    ]) {
      const api = billing(stub(() => json(sub)).fetch);
      expect(await api.parseWebhook(checkout, await signed(checkout))).toEqual({
        id: "evt_1",
        type: "ignored",
      });
    }
    const priced = { pricing: { price_details: { price: "price_123" } } };
    for (const lines of [[{ ...priced, period: { end: 0 } }], [priced], []]) {
      const invoice = event("invoice.paid", {
        id: "in_9",
        customer: "cus_9",
        subscription: "sub_9",
        lines: { data: lines },
      });
      const api = billing(stub(() => json({ id: "sub_9" })).fetch);
      expect(await api.parseWebhook(invoice, await signed(invoice))).toEqual({
        id: "evt_1",
        type: "ignored",
      });
    }
  });

  it("maps customer.subscription.deleted to ended", async () => {
    const body = event("customer.subscription.deleted", {
      id: "sub_4",
      object: "subscription",
      customer: "cus_4",
      status: "canceled",
    });
    expect(
      await billing(stub(() => json({})).fetch).parseWebhook(body, await signed(body)),
    ).toEqual({ id: "evt_1", type: "ended", customerId: "cus_4" });
  });

  it("maps charge.refunded to reversed", async () => {
    const body = event("charge.refunded", {
      id: "ch_1",
      object: "charge",
      customer: "cus_5",
      amount_refunded: 1200,
      refunded: true,
    });
    expect(
      await billing(stub(() => json({})).fetch).parseWebhook(body, await signed(body)),
    ).toEqual({ id: "evt_1", type: "reversed", customerId: "cus_5" });
  });

  it("maps charge.dispute.created to reversed, fetching the charge for its customer", async () => {
    const body = event("charge.dispute.created", {
      id: "dp_1",
      object: "dispute",
      charge: "ch_2",
      amount: 1200,
      status: "needs_response",
    });
    const { fetch, calls } = stub((call) => {
      expect(call.url).toBe("https://api.stripe.com/v1/charges/ch_2");
      return json({ id: "ch_2", object: "charge", customer: "cus_6" });
    });
    expect(await billing(fetch).parseWebhook(body, await signed(body))).toEqual({
      id: "evt_1",
      type: "reversed",
      customerId: "cus_6",
    });
    expect(calls).toHaveLength(1);
  });

  it("ignores unmapped events", async () => {
    const body = event("customer.created", { id: "cus_7" });
    expect(
      await billing(stub(() => json({})).fetch).parseWebhook(body, await signed(body)),
    ).toEqual({ id: "evt_1", type: "ignored" });
  });
});

describe("StripeBilling API calls", () => {
  it("creates a subscription checkout with a customer email", async () => {
    const { fetch, calls } = stub(() =>
      json({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" }),
    );
    expect(await billing(fetch).createCheckout({ ...checkoutArgs, userId: "u1" })).toEqual({
      id: "cs_1",
      url: "https://checkout.stripe.com/c/pay/cs_1",
    });
    const call = only(calls);
    expect(call.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(call.method).toBe("POST");
    expect(call.headers.get("Authorization")).toBe(`Bearer ${SECRET}`);
    expect(call.headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(call.body))).toEqual({
      mode: "subscription",
      "line_items[0][price]": "price_123",
      "line_items[0][quantity]": "1",
      customer_email: "ada@example.com",
      client_reference_id: "u1",
      "consent_collection[terms_of_service]": "required",
      "custom_text[submit][message]": "$12 a year. Renews yearly until you cancel. No refunds.",
      success_url: "https://app.example.com/thanks?session={CHECKOUT_SESSION_ID}",
      cancel_url: "https://app.example.com/cancel",
    });
  });

  it("uses an existing customer instead of email and omits an absent user id", async () => {
    const { fetch, calls } = stub(() => json({ id: "cs_2", url: "https://checkout.test/cs_2" }));
    await billing(fetch).createCheckout({ ...checkoutArgs, customerId: "cus_1" });
    const params = new URLSearchParams(only(calls).body);
    expect(params.get("customer")).toBe("cus_1");
    expect(params.has("customer_email")).toBe(false);
    expect(params.has("client_reference_id")).toBe(false);
  });

  it("reads a checkout with a Basil+ expanded subscription", async () => {
    const { fetch, calls } = stub(() =>
      json({
        id: "cs_1",
        payment_status: "paid",
        customer_details: { email: "ada@example.com" },
        customer: "cus_1",
        subscription: { id: "sub_1", items: { data: [{ current_period_end: 1_900_000_000 }] } },
        client_reference_id: "u1",
      }),
    );
    expect(await billing(fetch).getCheckout("cs_1")).toEqual({
      paid: true,
      email: "ada@example.com",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      paidUntil: 1_900_000_000_000,
      userId: "u1",
    });
    const call = only(calls);
    expect(call.url).toBe("https://api.stripe.com/v1/checkout/sessions/cs_1?expand[]=subscription");
    expect(call.method).toBe("GET");
  });

  it("reads a checkout with a legacy expanded subscription and customer_email", async () => {
    const { fetch, calls } = stub(() =>
      json({
        id: "cs_2",
        payment_status: "paid",
        customer: { id: "cus_2" },
        customer_email: "legacy@example.com",
        subscription: { id: "sub_2", current_period_end: 1_800_000_000 },
      }),
    );
    expect(await billing(fetch).getCheckout("cs_2")).toEqual({
      paid: true,
      email: "legacy@example.com",
      customerId: "cus_2",
      subscriptionId: "sub_2",
      paidUntil: 1_800_000_000_000,
      userId: null,
    });
    expect(calls).toHaveLength(1);
  });

  it("fetches the subscription when a paid checkout has an unexpanded subscription", async () => {
    const { fetch, calls } = stub((call) =>
      call.url.includes("/subscriptions/")
        ? json({ id: "sub_3", items: { data: [{ current_period_end: 1_900_000_000 }] } })
        : json({
            id: "cs_3",
            payment_status: "paid",
            customer: "cus_3",
            subscription: "sub_3",
          }),
    );
    const result = await billing(fetch).getCheckout("cs/3");
    expect(result?.paidUntil).toBe(1_900_000_000_000);
    expect(result?.subscriptionId).toBe("sub_3");
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.stripe.com/v1/checkout/sessions/cs%2F3?expand[]=subscription",
      "https://api.stripe.com/v1/subscriptions/sub_3",
    ]);
  });

  it("does not fetch the subscription for an unpaid checkout", async () => {
    const { fetch, calls } = stub(() =>
      json({
        id: "cs_4",
        payment_status: "unpaid",
        customer: "cus_4",
        subscription: "sub_4",
      }),
    );
    const result = await billing(fetch).getCheckout("cs_4");
    expect(result?.paid).toBe(false);
    expect(result?.paidUntil).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("returns null when the checkout is not found", async () => {
    const { fetch, calls } = stub(() => json({ error: { message: "No such session" } }, 404));
    expect(await billing(fetch).getCheckout("cs_missing")).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("opens a billing portal session", async () => {
    const { fetch, calls } = stub(() => json({ url: "https://billing.stripe.com/p/session/x" }));
    expect(await billing(fetch).portalUrl("cus_1", "https://app.example.com/settings")).toBe(
      "https://billing.stripe.com/p/session/x",
    );
    const call = only(calls);
    expect(call.url).toBe("https://api.stripe.com/v1/billing_portal/sessions");
    expect(call.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(call.body))).toEqual({
      customer: "cus_1",
      return_url: "https://app.example.com/settings",
    });
  });

  it("cancels a subscription now", async () => {
    const { fetch, calls } = stub(() => json({ id: "sub_1", status: "canceled" }));
    await billing(fetch).cancelNow("sub/1");
    const call = only(calls);
    expect(call.url).toBe("https://api.stripe.com/v1/subscriptions/sub%2F1");
    expect(call.method).toBe("DELETE");
    expect(call.body).toBe("");
  });

  it("throws with status and message on a non-2xx response", async () => {
    const { fetch } = stub(() => json({ error: { message: "Invalid API key" } }, 401));
    await expect(billing(fetch).createCheckout(checkoutArgs)).rejects.toThrow(
      /401 Invalid API key/,
    );
  });
});

describe("CfMailer", () => {
  it("sends messages through a Cloudflare email binding", async () => {
    const sent: Parameters<CfEmailBinding["send"]>[0][] = [];
    const binding: CfEmailBinding = {
      send: async (message) => {
        sent.push(message);
        return undefined;
      },
    };
    await new CfMailer(binding, "hello@example.com").send({
      to: "ada@example.com",
      subject: "Your receipt",
      text: "Thanks for subscribing.",
      html: "<p>Thanks for subscribing.</p>",
    });
    expect(sent).toEqual([
      {
        from: { name: "Apunte", email: "hello@example.com" },
        html: "<p>Thanks for subscribing.</p>",
        to: "ada@example.com",
        subject: "Your receipt",
        text: "Thanks for subscribing.",
      },
    ]);
  });
});
