import type { Billing, BillingEvent, Checkout } from "./billing.js";

const API = "https://api.stripe.com/v1";

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function idOf(value: unknown): string {
  if (typeof value === "string") return value;
  return text(object(value)?.id);
}

function periodEnd(value: unknown): number {
  const sub = object(value);
  if (!sub) return 0;
  const items = object(sub.items);
  const first = object(Array.isArray(items?.data) ? items.data[0] : undefined);
  const seconds = Number(first?.current_period_end ?? sub.current_period_end);
  return Number.isFinite(seconds) ? seconds * 1000 : 0;
}

// Every price id on a subscription's items.
function subscriptionPrices(value: unknown): string[] {
  const items = object(object(value)?.items)?.data;
  if (!Array.isArray(items)) return [];
  return items.map((item) => idOf(object(item)?.price)).filter((id) => id !== "");
}

// Every price id on an invoice's lines, in the current and the older shape.
function invoicePrices(lines: unknown): string[] {
  if (!Array.isArray(lines)) return [];
  return lines
    .map((line) => {
      const l = object(line);
      const current = object(object(l?.pricing)?.price_details)?.price;
      return idOf(current ?? l?.price);
    })
    .filter((id) => id !== "");
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function signatureParts(signature: string): { t: string; v1: string[] } | null {
  let t = "";
  const v1: string[] = [];
  for (const part of signature.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") t = value;
    else if (key === "v1") v1.push(value);
  }
  return /^\d+$/.test(t) && v1.length > 0 ? { t, v1 } : null;
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const data: unknown = await response.json();
    return text(object(object(data)?.error)?.message) || response.statusText;
  } catch {
    return response.statusText;
  }
}

export class StripeBilling implements Billing {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly o: {
      secretKey: string;
      webhookSecret: string;
      priceId: string;
      priceLabel: string;
      fetch?: typeof fetch;
      now?: () => number;
    },
  ) {
    // Wrapped: Workers throws "Illegal invocation" if fetch is called as a method of another object.
    this.fetchFn = o.fetch ?? ((input, init) => fetch(input, init));
    this.now = o.now ?? Date.now;
  }

  private async request(
    method: string,
    path: string,
    body?: URLSearchParams,
    allow404 = false,
  ): Promise<unknown> {
    const headers = new Headers({ Authorization: `Bearer ${this.o.secretKey}` });
    if (body) headers.set("Content-Type", "application/x-www-form-urlencoded");
    const response = await this.fetchFn(`${API}${path}`, { method, headers, body });
    if (allow404 && response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      throw new Error(
        `Stripe ${method} ${path}: ${response.status} ${await errorMessage(response)}`.trim(),
      );
    }
    return response.json();
  }

  async createCheckout(a: {
    email?: string;
    customerId?: string;
    userId?: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ id: string; url: string }> {
    const body = new URLSearchParams();
    body.set("mode", "subscription");
    body.set("line_items[0][price]", this.o.priceId);
    body.set("line_items[0][quantity]", "1");
    if (a.customerId) body.set("customer", a.customerId);
    else if (a.email) body.set("customer_email", a.email);
    if (a.userId) body.set("client_reference_id", a.userId);
    body.set("consent_collection[terms_of_service]", "required");
    body.set(
      "custom_text[submit][message]",
      `${this.o.priceLabel}. Renews yearly until you cancel. No refunds.`,
    );
    body.set("success_url", a.successUrl.replaceAll("{CHECKOUT_ID}", "{CHECKOUT_SESSION_ID}"));
    body.set("cancel_url", a.cancelUrl);
    const data = object(await this.request("POST", "/checkout/sessions", body));
    return { id: text(data?.id), url: text(data?.url) };
  }

  async getCheckout(id: string): Promise<Checkout | null> {
    const data = object(
      await this.request(
        "GET",
        `/checkout/sessions/${encodeURIComponent(id)}?expand[]=subscription`,
        undefined,
        true,
      ),
    );
    if (!data) return null;
    const paid = data.payment_status === "paid";
    const subscriptionId = idOf(data.subscription);
    const paidUntil = object(data.subscription)
      ? periodEnd(data.subscription)
      : paid && subscriptionId
        ? periodEnd(
            await this.request("GET", `/subscriptions/${encodeURIComponent(subscriptionId)}`),
          )
        : 0;
    return {
      paid,
      email:
        nullableText(object(data.customer_details)?.email) ??
        nullableText(data.customer_email) ??
        "",
      customerId: idOf(data.customer),
      subscriptionId,
      paidUntil,
      userId: nullableText(data.client_reference_id),
    };
  }

  async portalUrl(customerId: string, returnUrl: string): Promise<string> {
    const body = new URLSearchParams();
    body.set("customer", customerId);
    body.set("return_url", returnUrl);
    const data = object(await this.request("POST", "/billing_portal/sessions", body));
    return text(data?.url);
  }

  async cancelNow(subscriptionId: string): Promise<void> {
    await this.request("DELETE", `/subscriptions/${encodeURIComponent(subscriptionId)}`);
  }

  async parseWebhook(rawBody: string, signature: string | null): Promise<BillingEvent | null> {
    if (!signature) return null;
    const parts = signatureParts(signature);
    if (!parts) return null;
    const timestamp = Number(parts.t);
    if (Math.abs(Math.floor(this.now() / 1000) - timestamp) > 300) return null;

    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(this.o.webhookSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const expected = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, encoder.encode(`${parts.t}.${rawBody}`)),
    );
    let verified = false;
    for (const hex of parts.v1) {
      if (sameBytes(fromHex(hex) ?? new Uint8Array(0), expected)) verified = true;
    }
    if (!verified) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return null;
    }
    const event = object(parsed);
    // Events are told apart by id: one without an id cannot be recorded safely.
    if (typeof event?.id !== "string" || !event.id.trim()) return null;
    const id = event.id;
    const ignored: BillingEvent = { id, type: "ignored" };
    // Only our own price makes or extends an account. Other products on the same
    // Stripe account send the same event types.
    const foreign = (prices: string[]) => prices.length > 0 && !prices.includes(this.o.priceId);
    const obj = object(object(event?.data)?.object);

    if (event?.type === "checkout.session.completed") {
      if (
        obj?.mode !== "subscription" ||
        obj.payment_status !== "paid" ||
        !obj.customer ||
        !obj.subscription
      ) {
        return ignored;
      }
      const customerId = idOf(obj.customer);
      const subscriptionId = idOf(obj.subscription);
      if (!customerId || !subscriptionId) return { id, type: "ignored" };
      const sub = await this.request("GET", `/subscriptions/${encodeURIComponent(subscriptionId)}`);
      const paidUntil = periodEnd(sub);
      if (foreign(subscriptionPrices(sub)) || paidUntil <= 0) return ignored;
      return {
        id,
        type: "paid",
        customerId,
        subscriptionId,
        email:
          nullableText(object(obj.customer_details)?.email) ?? nullableText(obj.customer_email),
        paidUntil,
        userId: nullableText(obj.client_reference_id),
      };
    }

    if (event?.type === "invoice.paid") {
      const details = object(object(obj?.parent)?.subscription_details);
      const subscriptionId = idOf(details?.subscription ?? obj?.subscription);
      const customerId = idOf(obj?.customer);
      if (!subscriptionId || !customerId) return { id, type: "ignored" };
      const lines = object(obj?.lines);
      const items = lines?.data;
      const firstLine = object(Array.isArray(items) ? items[0] : undefined);
      const end = object(firstLine?.period)?.end;
      const linePrices = invoicePrices(items);
      if (foreign(linePrices)) return ignored;
      let paidUntil = 0;
      if (end !== undefined && end !== null) {
        const seconds = Number(end);
        if (Number.isFinite(seconds)) paidUntil = seconds * 1000;
      }
      // The subscription settles whatever the invoice leaves open: the price when
      // no line names one, the period end when no line carries it.
      if (linePrices.length === 0 || end === undefined || end === null) {
        const sub = await this.request(
          "GET",
          `/subscriptions/${encodeURIComponent(subscriptionId)}`,
        );
        if (linePrices.length === 0 && foreign(subscriptionPrices(sub))) return ignored;
        if (end === undefined || end === null) paidUntil = periodEnd(sub);
      }
      if (paidUntil <= 0) return ignored;
      return {
        id,
        type: "paid",
        customerId,
        subscriptionId,
        email: nullableText(obj?.customer_email),
        paidUntil,
        userId: null,
      };
    }

    if (event?.type === "customer.subscription.deleted") {
      const customerId = idOf(obj?.customer);
      return customerId ? { id, type: "ended", customerId } : { id, type: "ignored" };
    }

    if (event?.type === "charge.refunded") {
      const customerId = idOf(obj?.customer);
      return customerId ? { id, type: "reversed", customerId } : { id, type: "ignored" };
    }

    if (event?.type === "charge.dispute.created") {
      let customerId = idOf(obj?.customer);
      if (!customerId && typeof obj?.charge === "string") {
        const charge = await this.request("GET", `/charges/${encodeURIComponent(obj.charge)}`);
        customerId = idOf(object(charge)?.customer);
      }
      return customerId ? { id, type: "reversed", customerId } : { id, type: "ignored" };
    }

    return { id, type: "ignored" };
  }
}
