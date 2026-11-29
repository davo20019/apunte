import { Hono } from "hono";
import type { Verifier } from "../auth/passkeys.js";
import type { Deps, Principal } from "../types.js";
import { billingRoutes } from "./billing-routes.js";
import { signupRoutes } from "./signup.js";

// Everything that exists only when the install sells accounts. Mounted at
// /api/hosted, and only when deps.hosted is set.
export function hostedRoutes(
  deps: Deps,
  _verifier?: Verifier,
): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  app.route("/", signupRoutes(deps));
  app.route("/", billingRoutes(deps));
  return app;
}
