import { Hono } from "hono";
import { hasForeignOrigin, readBody } from "../auth/passkeys.js";
import type { Deps, Principal, User } from "../types.js";
import { finishEmail, inviteEmail, recoverEmail } from "./emails.js";
import { hashSecret, newSecret, normalizeEmail } from "./links.js";
import { allow } from "./rate-limit.js";
import { hostedOf } from "./signup.js";

const FINISH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECOVER_TTL_MS = 15 * 60 * 1000;

async function linkUrl(
  deps: Deps,
  userId: string,
  kind: "finish" | "recover",
  ttlMs: number,
): Promise<string> {
  const { accounts, appUrl } = hostedOf(deps);
  const secret = newSecret();
  await accounts.putLink(await hashSecret(secret), {
    userId,
    kind,
    ref: null,
    expiresAt: deps.now() + ttlMs,
  });
  return `${appUrl}/finish?token=${secret}`;
}

// For someone who paid and closed the tab before making a passkey. Throws if
// the mail did not go out, so the caller knows to try again.
export async function sendFinish(deps: Deps, user: User): Promise<void> {
  if (!user.email) throw new Error("user has no email");
  const url = await linkUrl(deps, user.id, "finish", FINISH_TTL_MS);
  await hostedOf(deps).mailer.send({ to: user.email, ...finishEmail(url) });
}

// The owner invited this person: one link to make their first passkey. Throws if the mail
// did not go out.
export async function sendInvite(deps: Deps, user: User): Promise<void> {
  if (!user.email) throw new Error("user has no email");
  const url = await linkUrl(deps, user.id, "finish", FINISH_TTL_MS);
  await hostedOf(deps).mailer.send({ to: user.email, ...inviteEmail(url) });
}

export function recoveryRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  const hosted = hostedOf(deps);
  const { accounts, mailer } = hosted;

  // The answer never depends on whether the address has an account.
  app.post("/recover", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const parsed = await readBody(c);
    if (!parsed.ok) return c.json({ error: "invalid_input" }, 400);
    const ok = c.json({ ok: true });

    const now = deps.now();
    const email = normalizeEmail(parsed.data.email);
    const ipAllowed = await allow(
      accounts,
      `recover:ip:${hosted.clientIp(c.req.raw)}`,
      10,
      3600,
      now,
    );
    if (!ipAllowed || !email) return ok;
    // Keyed by a hash: the counter outlives the request, and must not keep the address.
    if (!(await allow(accounts, `recover:email:${await hashSecret(email)}`, 3, 3600, now))) {
      return ok;
    }

    try {
      const user = await accounts.findUserByEmail(email);
      if (user?.email) {
        const url = await linkUrl(deps, user.id, "recover", RECOVER_TTL_MS);
        await mailer.send({ to: user.email, ...recoverEmail(url) });
      }
    } catch {
      // A failed send looks the same from outside as a sent one.
    }
    return ok;
  });

  return app;
}
