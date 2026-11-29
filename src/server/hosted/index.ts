import { Hono } from "hono";
import type { Verifier } from "../auth/passkeys.js";
import type { Deps, Principal } from "../types.js";

// Everything that exists only when the install sells accounts. Mounted at
// /api/hosted, and only when deps.hosted is set.
export function hostedRoutes(
  _deps: Deps,
  _verifier?: Verifier,
): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  return app;
}
