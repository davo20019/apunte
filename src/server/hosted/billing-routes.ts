import { Hono } from "hono";
import { requireAuth, requireSession } from "../auth/principal.js";
import type { Deps, Principal } from "../types.js";
import type { BillingEvent } from "./billing.js";
import { hostedOf, rememberCheckout } from "./signup.js";

// Stripe sends events twice, late and out of order. Each one is applied at most
// once, never moves paid_until backwards, and never brings back a deleted customer.
export async function applyEvent(deps: Deps, e: BillingEvent): Promise<void> {
  const { accounts } = hostedOf(deps);
  const now = deps.now();
  if (await accounts.seenEvent(e.id, now)) return;
  if (e.type === "ignored") return;
  if (await accounts.isDeletedCustomer(e.customerId)) return;

  if (e.type === "paid") {
    const user =
      (e.userId ? await deps.notes.getUser(e.userId) : null) ??
      (await accounts.findUserByCustomer(e.customerId));
    if (user) {
      await accounts.extendPaid(user.id, e.paidUntil, e.subscriptionId);
      return;
    }
    if (!e.email) return;
    const created = await accounts.createPaidUser({
      id: crypto.randomUUID(),
      email: e.email,
      customerId: e.customerId,
      subscriptionId: e.subscriptionId,
      paidUntil: e.paidUntil,
      now,
    });
    if (created) return;
    // Lost a race with /welcome or another event: the account exists now.
    const existing = await accounts.findUserByCustomer(e.customerId);
    if (existing) await accounts.extendPaid(existing.id, e.paidUntil, e.subscriptionId);
    return;
  }

  if (e.type === "reversed") {
    const user = await accounts.findUserByCustomer(e.customerId);
    if (user) await accounts.lapseNow(user.id, now);
  }
  // "ended": nothing. The account runs until paid_until, then the grace period.
}

export function billingRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  const { billing, appUrl } = hostedOf(deps);

  // The provider calls this: no session and no origin, only the signature.
  app.post("/webhook", async (c) => {
    const rawBody = await c.req.text();
    const event = await billing.parseWebhook(rawBody, c.req.header("Stripe-Signature") ?? null);
    if (!event) return c.json({ error: "invalid_signature" }, 400);
    await applyEvent(deps, event);
    return c.json({ ok: true });
  });

  app.use("/renew", requireAuth(deps), requireSession);
  app.post("/renew", async (c) => {
    const user = await deps.notes.getUser(c.get("principal").userId);
    if (!user || user.plan === "owner" || !user.billingCustomerId) {
      return c.json({ error: "not_paid_account" }, 400);
    }
    const checkout = await billing.createCheckout({
      customerId: user.billingCustomerId,
      userId: user.id,
      successUrl: `${appUrl}/welcome?session={CHECKOUT_ID}`,
      cancelUrl: `${appUrl}/`,
    });
    await rememberCheckout(deps, c, checkout.id, user.id);
    return c.json({ url: checkout.url });
  });

  app.use("/portal", requireAuth(deps), requireSession);
  app.post("/portal", async (c) => {
    const user = await deps.notes.getUser(c.get("principal").userId);
    if (!user?.billingCustomerId) return c.json({ error: "no_billing_customer" }, 400);
    return c.json({ url: await billing.portalUrl(user.billingCustomerId, `${appUrl}/settings`) });
  });

  return app;
}
