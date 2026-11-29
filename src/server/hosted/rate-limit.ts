import type { AccountStore } from "./account-store.js";

// Counts this call, then says whether the key is still within `limit` calls per window.
export async function allow(
  accounts: AccountStore,
  key: string,
  limit: number,
  windowSec: number,
  now: number,
): Promise<boolean> {
  return (await accounts.hit(key, windowSec, now)) <= limit;
}
