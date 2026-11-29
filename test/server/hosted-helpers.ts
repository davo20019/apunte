import type { Verifier } from "../../src/server/auth/passkeys.js";
import type { AccountStore } from "../../src/server/hosted/account-store.js";
import { D1AccountStore } from "../../src/server/hosted/d1-account-store.js";
import { FakeBilling } from "../../src/server/hosted/fake-billing.js";
import { MemoryMailer } from "../../src/server/hosted/mailer.js";
import { testApp } from "./helpers.js";

export const HOSTED_APP_URL = "https://app.test";
export const OWNER_EMAIL = "owner@test.dev";

// The app in hosted mode, with fake billing and mail and a clock the test can move.
// Pass `now` to drive time yourself; `clock` is then unused.
export async function hostedTestApp(opts?: { now?: () => number; verifier?: Verifier }): Promise<
  Awaited<ReturnType<typeof testApp>> & {
    billing: FakeBilling;
    mailer: MemoryMailer;
    accounts: AccountStore;
    clock: { now: number };
  }
> {
  const billing = new FakeBilling();
  const mailer = new MemoryMailer();
  const clock = { now: Date.UTC(2027, 0, 1) };
  let accounts: AccountStore | null = null;

  const base = await testApp({
    now: opts?.now ?? (() => clock.now),
    ownerEmail: OWNER_EMAIL,
    verifier: opts?.verifier,
    hosted: (db) => {
      accounts = new D1AccountStore(db);
      return {
        billing,
        mailer,
        accounts,
        appUrl: HOSTED_APP_URL,
        priceLabel: "$12 a year",
        clientIp: (req) => req.headers.get("X-Test-Ip") ?? "1.1.1.1",
      };
    },
  });
  if (!accounts) throw new Error("hosted deps were not built");
  return { ...base, billing, mailer, accounts, clock };
}
