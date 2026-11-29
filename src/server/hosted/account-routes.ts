import { Hono } from "hono";
import {
  clearSessionCookie,
  defaultVerifier,
  readBody,
  type Verifier,
  verifyUserAssertion,
} from "../auth/passkeys.js";
import { requireAuth, requireSession } from "../auth/principal.js";
import type { Deps, Principal } from "../types.js";
import { deleteAccount } from "./jobs.js";

export function accountRoutes(
  deps: Deps,
  verifier: Verifier = defaultVerifier,
): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();

  // A session is not enough to delete everything: the passkey must sign again, now.
  app.use("/delete-account", requireAuth(deps), requireSession);
  app.post("/delete-account", async (c) => {
    const user = await deps.notes.getUser(c.get("principal").userId);
    if (!user || user.plan === "owner") return c.json({ error: "owner_cannot_delete" }, 400);
    const parsed = await readBody(c);
    if (!parsed.ok) return c.json({ error: "invalid_input" }, 400);
    if (!(await verifyUserAssertion(deps, verifier, c, user.id, parsed.data))) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await deleteAccount(deps, user, deps.now());
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  return app;
}
