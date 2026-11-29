import { Hono } from "hono";
import { hasForeignOrigin, readBody, startSession } from "../auth/passkeys.js";
import type { Deps, Principal } from "../types.js";
import { signinEmail } from "./emails.js";
import { hashSecret, newSecret, normalizeEmail } from "./links.js";
import { allow } from "./rate-limit.js";
import { hostedOf } from "./signup.js";

const SIGNIN_TTL_MS = 15 * 60 * 1000;

// Sign in by email, for a device without a passkey. The link signs in once; it
// does not add a passkey and does not touch other sessions.
export function signinRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  const hosted = hostedOf(deps);
  const { accounts, mailer, appUrl } = hosted;

  // Same rules as /recover: the answer never depends on whether the address has an account.
  app.post("/signin-link", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const parsed = await readBody(c);
    if (!parsed.ok) return c.json({ error: "invalid_input" }, 400);
    const ok = c.json({ ok: true });

    const now = deps.now();
    const email = normalizeEmail(parsed.data.email);
    const ipAllowed = await allow(
      accounts,
      `signin:ip:${hosted.clientIp(c.req.raw)}`,
      10,
      3600,
      now,
    );
    if (!ipAllowed || !email) return ok;
    if (!(await allow(accounts, `signin:email:${await hashSecret(email)}`, 3, 3600, now))) {
      return ok;
    }

    try {
      // Lapsed accounts too: they can still sign in to read and export.
      const user = await accounts.findUserByEmail(email);
      if (user?.email) {
        const secret = newSecret();
        await accounts.putLink(await hashSecret(secret), {
          userId: user.id,
          kind: "signin",
          ref: null,
          expiresAt: now + SIGNIN_TTL_MS,
        });
        await mailer.send({
          to: user.email,
          ...signinEmail(`${appUrl}/signin?token=${secret}`),
        });
      }
    } catch {
      // A failed send looks the same from outside as a sent one.
    }
    return ok;
  });

  app.post("/signin", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const invalid = () => c.json({ error: "invalid_link" }, 400);
    const parsed = await readBody(c);
    const token = parsed.ok ? parsed.data.token : null;
    if (typeof token !== "string" || !token) return invalid();
    const now = deps.now();
    const hash = await hashSecret(token);
    const link = await accounts.getLink(hash);
    if (
      link?.kind !== "signin" ||
      link.usedAt !== null ||
      link.expiresAt <= now ||
      link.userId === null
    ) {
      return invalid();
    }
    const user = await deps.notes.getUser(link.userId);
    if (!user) return invalid();
    if (!(await accounts.useLink(hash, now))) return invalid();
    await startSession(deps, c, user.id);
    return c.json({ ok: true });
  });

  return app;
}
