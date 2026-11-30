import { type Context, Hono } from "hono";
import { hasForeignOrigin, readBody, startSession } from "../auth/passkeys.js";
import type { Deps, HostedDeps, Principal } from "../types.js";
import { longDate, welcomeEmail } from "./emails.js";
import {
  CHECKOUT_COOKIE,
  CLAIM_COOKIE,
  clearSecretCookie,
  hashSecret,
  newSecret,
  normalizeEmail,
  readSecretCookie,
  setSecretCookie,
} from "./links.js";
import { allow } from "./rate-limit.js";

export { normalizeEmail } from "./links.js";

const CLAIM_TTL_SEC = 30 * 60;
export const CHECKOUT_TTL_SEC = 2 * 60 * 60;

export function hostedOf(deps: Deps): HostedDeps {
  if (!deps.hosted) throw new Error("hosted mode is off");
  return deps.hosted;
}

// Lets this browser register one passkey for the user in the next 30 minutes.
// "recover" marks a claim that may add a passkey to an account that already has one.
export async function claimFor(
  deps: Deps,
  c: Context,
  userId: string,
  kind: "claim" | "recover" = "claim",
): Promise<void> {
  const secret = newSecret();
  await hostedOf(deps).accounts.putLink(await hashSecret(secret), {
    userId,
    kind: "claim",
    ref: kind === "recover" ? "recover" : null,
    expiresAt: deps.now() + CLAIM_TTL_SEC * 1000,
  });
  setSecretCookie(c, CLAIM_COOKIE, secret, CLAIM_TTL_SEC);
}

// Remembers which browser started a checkout, so only that browser can finish it.
export async function rememberCheckout(
  deps: Deps,
  c: Context,
  checkoutId: string,
  userId: string | null,
): Promise<void> {
  const secret = newSecret();
  await hostedOf(deps).accounts.putLink(await hashSecret(secret), {
    userId,
    kind: "checkout",
    ref: checkoutId,
    expiresAt: deps.now() + CHECKOUT_TTL_SEC * 1000,
  });
  setSecretCookie(c, CHECKOUT_COOKIE, secret, CHECKOUT_TTL_SEC);
}

export function signupRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  const hosted = hostedOf(deps);
  const { accounts, billing, appUrl } = hosted;

  app.post("/checkout", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const parsed = await readBody(c);
    const email = parsed.ok ? normalizeEmail(parsed.data.email) : null;
    if (!email) return c.json({ error: "invalid_email" }, 400);
    const now = deps.now();
    if (!(await allow(accounts, `checkout:${hosted.clientIp(c.req.raw)}`, 5, 3600, now))) {
      return c.json({ error: "rate_limited" }, 429);
    }
    // Per address as well, hashed so the counter does not keep the address.
    if (!(await allow(accounts, `checkout:email:${await hashSecret(email)}`, 5, 3600, now))) {
      return c.json({ error: "rate_limited" }, 429);
    }
    // Lapsed accounts count too: they renew, they do not sign up again.
    if (await accounts.findUserByEmail(email)) return c.json({ error: "account_exists" }, 409);
    const checkout = await billing.createCheckout({
      email,
      successUrl: `${appUrl}/welcome?session={CHECKOUT_ID}`,
      cancelUrl: `${appUrl}/login`,
    });
    await rememberCheckout(deps, c, checkout.id, null);
    return c.json({ url: checkout.url });
  });

  app.post("/welcome", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const parsed = await readBody(c);
    const session = parsed.ok ? parsed.data.session : null;
    const secret = readSecretCookie(c, CHECKOUT_COOKIE);
    if (typeof session !== "string" || !session || !secret) {
      return c.json({ error: "invalid_link" }, 400);
    }
    const now = deps.now();
    const cookieHash = await hashSecret(secret);
    const link = await accounts.getLink(cookieHash);
    if (
      link?.kind !== "checkout" ||
      link.usedAt !== null ||
      link.expiresAt <= now ||
      link.ref !== session
    ) {
      return c.json({ error: "invalid_link" }, 400);
    }
    const checkout = await billing.getCheckout(session);
    if (!checkout?.paid) return c.json({ error: "not_paid" }, 402);

    if (checkout.userId !== null) {
      // A renewal. The link was made for the signed-in user who asked for it.
      if (link.userId !== checkout.userId) return c.json({ error: "invalid_link" }, 400);
      await accounts.extendPaid(checkout.userId, checkout.paidUntil, checkout.subscriptionId, now);
      await accounts.useLink(cookieHash, now);
      clearSecretCookie(c, CHECKOUT_COOKIE);
      return c.json({ renewed: true });
    }

    if (link.userId !== null || !checkout.customerId) {
      return c.json({ error: "invalid_link" }, 400);
    }
    if (await accounts.isDeletedCustomer(checkout.customerId)) {
      return c.json({ error: "invalid_link" }, 400);
    }
    let user = await accounts.findUserByCustomer(checkout.customerId);
    if (!user) {
      const email = normalizeEmail(checkout.email);
      if (!email) return c.json({ error: "invalid_email" }, 400);
      user =
        (await accounts.createPaidUser({
          id: crypto.randomUUID(),
          email,
          customerId: checkout.customerId,
          subscriptionId: checkout.subscriptionId,
          paidUntil: checkout.paidUntil,
          now,
        })) ?? (await accounts.findUserByCustomer(checkout.customerId));
      // Still nobody: the email belongs to an account paid for by someone else.
      // This payment does not open that account.
      if (!user) return c.json({ error: "account_exists" }, 409);
    }
    if ((await deps.notes.listPasskeys(user.id)).length > 0) {
      return c.json({ error: "already_claimed" }, 409);
    }
    // The checkout link stays live until it expires, so reloading the page before
    // the passkey exists lands on the same account.
    await claimFor(deps, c, user.id);
    return c.json({ email: user.email });
  });

  app.post("/claim", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const parsed = await readBody(c);
    const token = parsed.ok ? parsed.data.token : null;
    if (typeof token !== "string" || !token) return c.json({ error: "invalid_link" }, 400);
    const now = deps.now();
    const hash = await hashSecret(token);
    const link = await accounts.getLink(hash);
    if (
      !link ||
      (link.kind !== "finish" && link.kind !== "recover") ||
      // A setup link works until a passkey exists (people often open it first in an email
      // app's built-in browser, which can't make passkeys). Recovery links work once.
      (link.usedAt !== null && link.kind !== "finish") ||
      link.expiresAt <= now ||
      link.userId === null
    ) {
      return c.json({ error: "invalid_link" }, 400);
    }
    const user = await deps.notes.getUser(link.userId);
    if (!user) return c.json({ error: "invalid_link" }, 400);
    if (link.kind === "finish" && (await deps.notes.listPasskeys(user.id)).length > 0) {
      return c.json({ error: "already_claimed" }, 409);
    }
    if (link.kind === "recover" && !(await accounts.useLink(hash, now))) {
      return c.json({ error: "invalid_link" }, 400);
    }
    if (link.kind === "recover") await deps.notes.deleteSessions(user.id);
    await claimFor(deps, c, user.id, link.kind === "recover" ? "recover" : "claim");
    return c.json({ email: user.email, kind: link.kind });
  });

  // Not every phone can make a passkey (no password manager set up is common). The emailed
  // link already proved the address, so it can sign the person in without one; later
  // visits use an emailed sign-in link, and the app offers a passkey where it can.
  app.post("/claim/continue", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const secret = readSecretCookie(c, CLAIM_COOKIE);
    if (secret === null) return c.json({ error: "invalid_link" }, 400);
    const hash = await hashSecret(secret);
    const now = deps.now();
    const link = await accounts.getLink(hash);
    if (
      link?.kind !== "claim" ||
      link.usedAt !== null ||
      link.expiresAt <= now ||
      link.userId === null
    ) {
      return c.json({ error: "invalid_link" }, 400);
    }
    const user = await deps.notes.getUser(link.userId);
    if (!user || !(await accounts.useLink(hash, now))) {
      return c.json({ error: "invalid_link" }, 400);
    }
    clearSecretCookie(c, CLAIM_COOKIE);
    const firstVisit =
      link.ref !== "recover" && (await deps.notes.listPasskeys(user.id)).length === 0;
    await startSession(deps, c, user.id);
    if (firstVisit) {
      // No "finish setting up" reminders: the account is set up.
      await accounts.markFinishSent(user.id, now);
      if (user.email) {
        try {
          await hosted.mailer.send({
            to: user.email,
            ...welcomeEmail({
              appUrl,
              priceLabel: hosted.priceLabel,
              renewsOn: user.paidUntil ? longDate(user.paidUntil) : null,
              free: user.plan === "invited",
            }),
          });
        } catch (error) {
          console.error(`welcome email: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return c.json({ ok: true });
  });

  return app;
}
