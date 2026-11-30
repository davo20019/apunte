import type { MiddlewareHandler } from "hono";
import type { Deps, Principal, User } from "./types.js";

export const GRACE_MS = 14 * 24 * 60 * 60 * 1000;
export const FILE_CAP_BYTES = 1_073_741_824;
export const NOTE_LIMIT = 10_000;
export const TOKEN_LIMIT = 10;
export const PASSKEY_LIMIT = 10;
export type AccountState = "active" | "grace" | "lapsed";

// Paid and invited accounts have limits; the owner has none.
export function isMetered(plan: User["plan"] | undefined): boolean {
  return plan === "paid" || plan === "invited";
}

export function accountState(user: User, now: number): AccountState {
  // The owner and people the owner invited never lapse.
  if (user.plan === "owner" || user.plan === "invited") return "active";
  if (user.status === "lapsed" || user.paidUntil === null) return "lapsed";
  if (now <= user.paidUntil) return "active";
  return now <= user.paidUntil + GRACE_MS ? "grace" : "lapsed";
}

export async function isWritable(deps: Deps, userId: string): Promise<boolean> {
  if (deps.hosted === null) return true;
  const user = await deps.notes.getUser(userId);
  return user !== null && accountState(user, deps.now()) !== "lapsed";
}

export function requireWritable(
  deps: Deps,
): MiddlewareHandler<{ Variables: { principal: Principal } }> {
  return async (c, next) => {
    if (!(await isWritable(deps, c.get("principal").userId))) {
      return c.json({ error: "plan_ended" }, 402);
    }
    await next();
  };
}
