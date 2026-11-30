import { Hono } from "hono";
import type { Verifier } from "../auth/passkeys.js";
import type { Deps, Principal } from "../types.js";
import { accountRoutes } from "./account-routes.js";
import { billingRoutes } from "./billing-routes.js";
import { inviteRoutes } from "./invites.js";
import { recoveryRoutes } from "./recovery.js";
import { signinRoutes } from "./signin.js";
import { signupRoutes } from "./signup.js";

// Everything that exists only when the install sells accounts. Mounted at
// /api/hosted, and only when deps.hosted is set.
export function hostedRoutes(
  deps: Deps,
  verifier?: Verifier,
): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  app.route("/", signupRoutes(deps));
  app.route("/", billingRoutes(deps));
  app.route("/", recoveryRoutes(deps));
  app.route("/", signinRoutes(deps));
  app.route("/", accountRoutes(deps, verifier));
  app.route("/", inviteRoutes(deps));
  return app;
}
