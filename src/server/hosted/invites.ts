import { Hono } from "hono";
import { hasForeignOrigin, readBody } from "../auth/passkeys.js";
import { requireAuth, requireSession } from "../auth/principal.js";
import type { Deps, Principal } from "../types.js";
import { deleteAccount } from "./jobs.js";
import { normalizeEmail } from "./links.js";
import { allow } from "./rate-limit.js";
import { sendInvite } from "./recovery.js";
import { hostedOf } from "./signup.js";

// Free accounts the owner gives away (family, friends). Only the owner, signed in with a
// passkey, can invite, list or end invites; everyone else gets 403.
export function inviteRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  const { accounts } = hostedOf(deps);

  app.use("/invites", requireAuth(deps), requireSession);
  app.use("/invites/*", requireAuth(deps), requireSession);
  const isOwner = async (userId: string) => (await deps.notes.getUser(userId))?.plan === "owner";

  app.get("/invites", async (c) => {
    if (!(await isOwner(c.get("principal").userId))) return c.json({ error: "forbidden" }, 403);
    const users = await accounts.listInvited();
    const invites = await Promise.all(
      users.map(async (u) => ({
        id: u.id,
        email: u.email,
        createdAt: u.createdAt,
        joined: (await deps.notes.listPasskeys(u.id)).length > 0,
      })),
    );
    return c.json({ invites });
  });

  app.post("/invites", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const ownerId = c.get("principal").userId;
    if (!(await isOwner(ownerId))) return c.json({ error: "forbidden" }, 403);
    const parsed = await readBody(c);
    const email = parsed.ok ? normalizeEmail(parsed.data.email) : null;
    if (!email) return c.json({ error: "invalid_email" }, 400);
    const now = deps.now();
    if (!(await allow(accounts, `invite:${ownerId}`, 20, 24 * 3600, now))) {
      return c.json({ error: "rate_limited" }, 429);
    }

    const user = await accounts.createInvitedUser({ id: crypto.randomUUID(), email, now });
    if (!user) return c.json({ error: "email_taken" }, 409);
    try {
      await sendInvite(deps, user);
    } catch (error) {
      // No half-made accounts: without the email there is no way in.
      await accounts.deleteUser(user.id, now);
      console.error(`invite email: ${error instanceof Error ? error.message : String(error)}`);
      return c.json({ error: "email_failed" }, 502);
    }
    return c.json(
      { id: user.id, email: user.email, createdAt: user.createdAt, joined: false },
      201,
    );
  });

  // Someone who never joined is removed; someone who did keeps their notes, read-only,
  // like any account whose plan ended, and can subscribe to keep writing.
  app.delete("/invites/:id", async (c) => {
    if (hasForeignOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    if (!(await isOwner(c.get("principal").userId))) return c.json({ error: "forbidden" }, 403);
    const user = await deps.notes.getUser(c.req.param("id"));
    if (user?.plan !== "invited") return c.json({ error: "not_found" }, 404);
    const now = deps.now();
    if ((await deps.notes.listPasskeys(user.id)).length === 0) {
      await deleteAccount(deps, user, now);
      return c.json({ removed: true });
    }
    await accounts.endInvite(user.id, now);
    return c.json({ ended: true });
  });

  return app;
}
