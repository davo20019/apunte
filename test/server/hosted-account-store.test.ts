import { beforeEach, describe, expect, it } from "vitest";
import type { AccountStore } from "../../src/server/hosted/account-store.js";
import { D1AccountStore } from "../../src/server/hosted/d1-account-store.js";
import { FakeBilling } from "../../src/server/hosted/fake-billing.js";
import {
  CHECKOUT_COOKIE,
  CLAIM_COOKIE,
  hashSecret,
  newSecret,
} from "../../src/server/hosted/links.js";
import { MemoryMailer } from "../../src/server/hosted/mailer.js";
import { allow } from "../../src/server/hosted/rate-limit.js";
import { D1NoteStore } from "../../src/server/store/d1-note-store.js";
import { freshDb, testApp } from "./helpers.js";
import { hostedTestApp } from "./hosted-helpers.js";
import { envelope, newKid, storeWraps } from "./lock-fixtures.js";

const MIN = 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const T0 = 1_000_000_000_000;

let db: D1Database;
let accounts: AccountStore;
let notes: D1NoteStore;

beforeEach(async () => {
  db = await freshDb();
  accounts = new D1AccountStore(db);
  notes = new D1NoteStore(db);
});

function paid(id: string, over: Partial<Parameters<AccountStore["createPaidUser"]>[0]> = {}) {
  return accounts.createPaidUser({
    id,
    email: `${id}@test.dev`,
    customerId: `cus_${id}`,
    subscriptionId: `sub_${id}`,
    paidUntil: T0 + 365 * DAY,
    now: T0,
    ...over,
  });
}

async function setUser(id: string, fields: Record<string, number | string | null>) {
  for (const [column, value] of Object.entries(fields)) {
    await db.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).bind(value, id).run();
  }
}

const ids = (users: { id: string }[]) => users.map((u) => u.id).sort();

describe("D1AccountStore users", () => {
  it("createPaidUser returns the user, with the email normalized", async () => {
    const user = await paid("u1", { email: "  Ada@Example.COM " });
    expect(user).toEqual({
      id: "u1",
      email: "ada@example.com",
      plan: "paid",
      status: "active",
      paidUntil: T0 + 365 * DAY,
      billingCustomerId: "cus_u1",
      billingSubId: "sub_u1",
      bytesUsed: 0,
      lapsedAt: null,
      createdAt: T0,
    });
    expect(await notes.getUser("u1")).toEqual(user);
  });

  it("createPaidUser returns null for a taken email (any casing) or customer id", async () => {
    await paid("u1", { email: "a@b.com" });
    expect(await paid("u2", { email: " A@B.com " })).toBeNull();
    expect(await paid("u3", { customerId: "cus_u1" })).toBeNull();
    expect(await paid("u1", { email: "new@b.com", customerId: "cus_new" })).toBeNull();
    const { results } = await db.prepare("SELECT id FROM users").all();
    expect(results).toHaveLength(1);
    expect(await paid("u4")).not.toBeNull();
  });

  it("of 5 concurrent createPaidUser calls for one email exactly one wins", async () => {
    const made = await Promise.all(
      Array.from({ length: 5 }, (_, i) => paid(`r${i}`, { email: "same@b.com" })),
    );
    expect(made.filter((u) => u !== null)).toHaveLength(1);
  });

  it("finds users by email (normalized) and by customer", async () => {
    await paid("u1", { email: "a@b.com" });
    expect((await accounts.findUserByEmail(" A@B.COM "))?.id).toBe("u1");
    expect(await accounts.findUserByEmail("nobody@b.com")).toBeNull();
    expect((await accounts.findUserByCustomer("cus_u1"))?.id).toBe("u1");
    expect(await accounts.findUserByCustomer("cus_none")).toBeNull();
  });

  it("extendPaid never moves paid_until backwards, and reactivates", async () => {
    await paid("u1", { paidUntil: 5000 });
    await accounts.extendPaid("u1", 9000, "sub_new");
    expect(await notes.getUser("u1")).toMatchObject({ paidUntil: 9000, billingSubId: "sub_new" });

    await accounts.extendPaid("u1", 7000, "sub_older");
    expect((await notes.getUser("u1"))?.paidUntil).toBe(9000);

    await accounts.lapseNow("u1", 8000);
    await accounts.markWarned("u1", 8500);
    await accounts.extendPaid("u1", 20000, "sub_again", 8600);
    expect(await notes.getUser("u1")).toMatchObject({
      status: "active",
      lapsedAt: null,
      paidUntil: 20000,
      billingSubId: "sub_again",
    });
    const row = await db.prepare("SELECT delete_warned_at FROM users WHERE id = 'u1'").first();
    expect(row).toEqual({ delete_warned_at: null });
  });

  it("extendPaid does not bring back the subscription that was reversed", async () => {
    await paid("u1", { paidUntil: 9000, subscriptionId: "sub_1" });
    await accounts.lapseNow("u1", 5000);
    // A late or repeated payment event for the refunded subscription is void.
    await accounts.extendPaid("u1", 9000, "sub_1", 5100);
    await accounts.extendPaid("u1", 90000, "sub_1", 5100);
    expect(await notes.getUser("u1")).toMatchObject({
      status: "lapsed",
      lapsedAt: 5000,
      paidUntil: 5000,
    });
    // Paying again, on a new subscription, does.
    await accounts.extendPaid("u1", 90000, "sub_2", 5200);
    expect(await notes.getUser("u1")).toMatchObject({
      status: "active",
      lapsedAt: null,
      paidUntil: 90000,
      billingSubId: "sub_2",
    });
    // And the old reversal is forgotten with it: sub_2 renews normally.
    await accounts.extendPaid("u1", 95000, "sub_2", 5300);
    expect((await notes.getUser("u1"))?.paidUntil).toBe(95000);
  });

  it("extendPaid with a period that is already over leaves a lapsed account lapsed", async () => {
    await paid("u1", { paidUntil: 1000 });
    const lapsedAt = 1000 + 14 * DAY + 1;
    await accounts.markLapsed("u1", lapsedAt);
    await accounts.markWarned("u1", lapsedAt + 5);
    for (const until of [500, 1000, lapsedAt + 10]) {
      await accounts.extendPaid("u1", until, "sub_old", lapsedAt + 10);
    }
    expect(await notes.getUser("u1")).toMatchObject({
      status: "lapsed",
      lapsedAt,
      paidUntil: 1000,
      billingSubId: "sub_u1",
    });
    const row = await db.prepare("SELECT delete_warned_at FROM users WHERE id = 'u1'").first();
    expect(row).toEqual({ delete_warned_at: lapsedAt + 5 });
    // One millisecond of paid time left is enough.
    await accounts.extendPaid("u1", lapsedAt + 11, "sub_new", lapsedAt + 10);
    expect(await notes.getUser("u1")).toMatchObject({ status: "active", lapsedAt: null });
  });

  it("createPaidUser refuses a customer that was deleted", async () => {
    await paid("gone", { customerId: "cus_gone" });
    await accounts.deleteUser("gone", T0);
    expect(await paid("back", { customerId: "cus_gone" })).toBeNull();
    expect(await notes.getUser("back")).toBeNull();
    expect(await accounts.findUserByCustomer("cus_gone")).toBeNull();
    expect(await paid("other", { customerId: "cus_other" })).not.toBeNull();
  });

  it("lapseNow sets status and lapsed_at and pulls paid_until back to now at most", async () => {
    await paid("future", { paidUntil: 9000 });
    await paid("past", { paidUntil: 3000 });
    await accounts.lapseNow("future", 5000);
    await accounts.lapseNow("past", 5000);
    expect(await notes.getUser("future")).toMatchObject({
      status: "lapsed",
      lapsedAt: 5000,
      paidUntil: 5000,
    });
    expect(await notes.getUser("past")).toMatchObject({
      status: "lapsed",
      lapsedAt: 5000,
      paidUntil: 3000,
    });
    // A second reversal does not restart the deletion clock.
    await accounts.lapseNow("past", 6000);
    expect((await notes.getUser("past"))?.lapsedAt).toBe(5000);
  });

  it("markLapsed sets status and lapsed_at and leaves paid_until alone", async () => {
    await paid("u1", { paidUntil: 9000 });
    const over = 9000 + 14 * DAY + 1;
    // Not before grace is over, to the millisecond: the caller's list may be stale.
    await accounts.markLapsed("u1", over - 1);
    expect(await notes.getUser("u1")).toMatchObject({ status: "active", lapsedAt: null });
    await accounts.markLapsed("u1", over);
    expect(await notes.getUser("u1")).toMatchObject({
      status: "lapsed",
      lapsedAt: over,
      paidUntil: 9000,
    });
    await accounts.markLapsed("u1", over + 2000);
    expect((await notes.getUser("u1"))?.lapsedAt).toBe(over);
  });

  it("the owner never lapses", async () => {
    const owner = await notes.ensureOwner(T0, "owner@test.dev");
    await accounts.lapseNow(owner, T0 + 1);
    await accounts.markLapsed(owner, T0 + 1);
    expect(await notes.getUser(owner)).toMatchObject({
      plan: "owner",
      status: "active",
      lapsedAt: null,
      paidUntil: null,
    });
  });
});

describe("D1AccountStore links", () => {
  const link = (over: Record<string, unknown> = {}) => ({
    userId: "u1",
    kind: "finish" as const,
    ref: null,
    expiresAt: 5000,
    ...over,
  });

  it("stores and returns a link", async () => {
    await accounts.putLink("h1", link({ kind: "checkout", userId: null, ref: "cs_1" }));
    expect(await accounts.getLink("h1")).toEqual({
      userId: null,
      kind: "checkout",
      ref: "cs_1",
      expiresAt: 5000,
      usedAt: null,
    });
    expect(await accounts.getLink("nope")).toBeNull();
  });

  it("useLink is true once and false after", async () => {
    await accounts.putLink("h1", link());
    expect(await accounts.useLink("h1", 1000)).toBe(true);
    expect(await accounts.useLink("h1", 1001)).toBe(false);
    expect((await accounts.getLink("h1"))?.usedAt).toBe(1000);
    expect(await accounts.useLink("missing", 1000)).toBe(false);
  });

  it("useLink is false at and after expiry, true one millisecond before", async () => {
    await accounts.putLink("at", link());
    await accounts.putLink("after", link());
    await accounts.putLink("before", link());
    expect(await accounts.useLink("at", 5000)).toBe(false);
    expect(await accounts.useLink("after", 5001)).toBe(false);
    expect(await accounts.useLink("before", 4999)).toBe(true);
    expect((await accounts.getLink("at"))?.usedAt).toBeNull();
  });

  it("of 10 concurrent useLink calls exactly one is true", async () => {
    await accounts.putLink("h1", link());
    const results = await Promise.all(
      Array.from({ length: 10 }, () => accounts.useLink("h1", 1000)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("deleteLinksFor removes only that user's links", async () => {
    await accounts.putLink("h1", link());
    await accounts.putLink("h2", link({ kind: "recover" }));
    await accounts.putLink("h3", link({ userId: "u2" }));
    await accounts.putLink("h4", link({ userId: null, kind: "checkout" }));
    await accounts.deleteLinksFor("u1");
    expect(await accounts.getLink("h1")).toBeNull();
    expect(await accounts.getLink("h2")).toBeNull();
    expect(await accounts.getLink("h3")).not.toBeNull();
    expect(await accounts.getLink("h4")).not.toBeNull();
  });

  it("makes secrets of 32 random bytes and hashes them to hex", async () => {
    const a = newSecret();
    const b = newSecret();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await hashSecret("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(CHECKOUT_COOKIE).toBe("apunte_checkout");
    expect(CLAIM_COOKIE).toBe("apunte_claim");
  });
});

describe("D1AccountStore events and rate limits", () => {
  it("seenEvent is false the first time and true after", async () => {
    expect(await accounts.seenEvent("evt_1", 1000)).toBe(false);
    expect(await accounts.seenEvent("evt_1", 2000)).toBe(true);
    expect(await accounts.seenEvent("evt_2", 2000)).toBe(false);
  });

  it("forgetEvent makes an event new again", async () => {
    expect(await accounts.seenEvent("evt_1", 1000)).toBe(false);
    await accounts.forgetEvent("evt_1");
    await accounts.forgetEvent("evt_never_seen");
    expect(await accounts.seenEvent("evt_1", 2000)).toBe(false);
    expect(await accounts.seenEvent("evt_1", 3000)).toBe(true);
  });

  it("of 10 concurrent seenEvent calls exactly one is the first", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => accounts.seenEvent("evt_1", 1000)),
    );
    expect(results.filter((seen) => !seen)).toHaveLength(1);
  });

  it("hit counts within a window and restarts in the next", async () => {
    expect(await accounts.hit("ip:1", 60, 120_000)).toBe(1);
    expect(await accounts.hit("ip:1", 60, 150_000)).toBe(2);
    expect(await accounts.hit("ip:1", 60, 179_999)).toBe(3);
    expect(await accounts.hit("ip:2", 60, 179_999)).toBe(1);
    expect(await accounts.hit("ip:1", 60, 180_000)).toBe(1);
    expect(await accounts.hit("ip:1", 60, 180_001)).toBe(2);
  });

  it("concurrent hits are all counted", async () => {
    const counts = await Promise.all(
      Array.from({ length: 10 }, () => accounts.hit("ip:1", 60, 120_000)),
    );
    expect(counts.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("allow passes up to the limit and refuses past it until the window turns", async () => {
    for (let i = 0; i < 3; i++) expect(await allow(accounts, "k", 3, 60, 120_000)).toBe(true);
    expect(await allow(accounts, "k", 3, 60, 120_500)).toBe(false);
    expect(await allow(accounts, "other", 3, 60, 120_500)).toBe(true);
    expect(await allow(accounts, "k", 3, 60, 180_000)).toBe(true);
  });
});

describe("D1AccountStore deleteUser", () => {
  it("removes every row of the user, leaves others, and writes the tombstone", async () => {
    for (const id of ["gone", "kept"]) {
      await paid(id);
      await notes.saveNote(id, {
        id: `00000000-0000-4000-8000-0000000000${id === "gone" ? "01" : "02"}`,
        body: `# ${id}\nquokka ${id}`,
        baseVersion: 0,
        actor: "owner",
        now: T0,
      });
      await notes.createToken({
        id: `tok-${id}`,
        userId: id,
        name: "t",
        hash: `hash-${id}`,
        scope: "read",
        now: T0,
      });
      await notes.addPasskey({
        id: `pk-${id}`,
        userId: id,
        publicKey: new Uint8Array([1]),
        counter: 0,
        name: "k",
        createdAt: T0,
      });
      await notes.createSession(`sess-${id}`, id, T0 + DAY);
      const kid = newKid();
      expect(await notes.setupLock(id, storeWraps(id, kid, T0, [`pk-${id}`]))).toBe(true);
      await notes.saveNote(id, {
        id: `00000000-0000-4000-8000-0000000000${id === "gone" ? "11" : "12"}`,
        body: "Locked",
        title: "Locked",
        locked: envelope(kid),
        baseVersion: 0,
        actor: "owner",
        now: T0,
      });
      await accounts.putLink(`link-${id}`, {
        userId: id,
        kind: "finish",
        ref: null,
        expiresAt: T0 + DAY,
      });
    }
    expect((await notes.listNotes("gone", { q: "quokka", limit: 10 })).notes).toHaveLength(1);
    expect(await accounts.isDeletedCustomer("cus_gone")).toBe(false);

    await accounts.deleteUser("gone", T0 + 5);

    for (const table of ["notes", "tokens", "passkeys", "sessions", "links", "lock_wraps"]) {
      const { results } = await db.prepare(`SELECT DISTINCT user_id FROM ${table}`).all();
      expect(results, table).toEqual([{ user_id: "kept" }]);
    }
    expect(await notes.listLockWraps("kept")).toHaveLength(3);
    expect(await notes.countLockedNotes("kept")).toBe(1);
    expect(await notes.getUser("gone")).toBeNull();
    expect(await notes.getUser("kept")).not.toBeNull();
    expect(await accounts.findUserByEmail("gone@test.dev")).toBeNull();

    const fts = await db
      .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
      .bind("quokka")
      .all();
    expect(fts.results).toHaveLength(1);
    const ftsGone = await db
      .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
      .bind("gone")
      .all();
    expect(ftsGone.results).toHaveLength(0);
    expect((await notes.listNotes("kept", { q: "quokka", limit: 10 })).notes).toHaveLength(1);

    expect(await accounts.isDeletedCustomer("cus_gone")).toBe(true);
    expect(await accounts.isDeletedCustomer("cus_kept")).toBe(false);
    const tomb = await db.prepare("SELECT * FROM deleted_accounts").all();
    expect(tomb.results).toEqual([{ billing_customer_id: "cus_gone", deleted_at: T0 + 5 }]);

    // The email and the customer id are free again as far as the users table goes.
    expect(await paid("again", { email: "gone@test.dev" })).not.toBeNull();
  });

  it("writes no tombstone for a user without a customer id", async () => {
    const owner = await notes.ensureOwner(T0);
    await accounts.deleteUser(owner, T0 + 1);
    expect(await notes.getUser(owner)).toBeNull();
    expect((await db.prepare("SELECT * FROM deleted_accounts").all()).results).toEqual([]);
  });
});

describe("D1AccountStore job queries", () => {
  it("usersNeedingFinishEmail: paid, no passkey, created 10 minutes ago, not yet sent", async () => {
    await paid("u1", { now: T0 });
    const boundary = T0 + 10 * MIN;
    expect(ids(await accounts.usersNeedingFinishEmail(boundary - 1))).toEqual([]);
    expect(ids(await accounts.usersNeedingFinishEmail(boundary))).toEqual(["u1"]);
    expect(ids(await accounts.usersNeedingFinishEmail(boundary + 1))).toEqual(["u1"]);

    await paid("haskey", { now: T0 });
    await notes.addPasskey({
      id: "pk",
      userId: "haskey",
      publicKey: new Uint8Array([1]),
      counter: 0,
      name: "k",
      createdAt: T0,
    });
    await paid("sent", { now: T0 });
    await accounts.markFinishSent("sent", T0 + MIN);
    await notes.ensureOwner(T0);
    expect(ids(await accounts.usersNeedingFinishEmail(boundary + DAY))).toEqual(["u1"]);

    await accounts.markFinishSent("u1", boundary);
    expect(ids(await accounts.usersNeedingFinishEmail(boundary + DAY))).toEqual([]);
  });

  it("usersToLapse: paid and active, strictly more than 14 days past paid_until", async () => {
    await paid("u1", { paidUntil: T0 });
    const boundary = T0 + 14 * DAY;
    expect(ids(await accounts.usersToLapse(boundary - 1))).toEqual([]);
    expect(ids(await accounts.usersToLapse(boundary))).toEqual([]);
    expect(ids(await accounts.usersToLapse(boundary + 1))).toEqual(["u1"]);

    await paid("current", { paidUntil: boundary + DAY });
    await paid("already", { paidUntil: T0 - 15 * DAY });
    await accounts.markLapsed("already", T0);
    const owner = await notes.ensureOwner(T0);
    await setUser(owner, { paid_until: 1 });
    expect(ids(await accounts.usersToLapse(boundary + 1))).toEqual(["u1"]);

    await accounts.markLapsed("u1", boundary + 1);
    expect(ids(await accounts.usersToLapse(boundary + 2))).toEqual([]);
  });

  it("usersToWarn: lapsed 83 days ago or more, not yet warned", async () => {
    await paid("u1", { paidUntil: T0 - 15 * DAY });
    await accounts.markLapsed("u1", T0);
    const boundary = T0 + 83 * DAY;
    expect(ids(await accounts.usersToWarn(boundary - 1))).toEqual([]);
    expect(ids(await accounts.usersToWarn(boundary))).toEqual(["u1"]);
    expect(ids(await accounts.usersToWarn(boundary + 1))).toEqual(["u1"]);

    await paid("active", { paidUntil: T0 - 200 * DAY });
    expect(ids(await accounts.usersToWarn(boundary + 1))).toEqual(["u1"]);

    await accounts.markWarned("u1", boundary);
    expect(ids(await accounts.usersToWarn(boundary + 1))).toEqual([]);

    // Paying again clears the warning, so a later lapse warns afresh.
    await accounts.extendPaid("u1", boundary + DAY, "sub_u1", boundary);
    expect(ids(await accounts.usersToWarn(boundary + 500 * DAY))).toEqual([]);
    await accounts.markLapsed("u1", boundary + 20 * DAY);
    expect(ids(await accounts.usersToWarn(boundary + 20 * DAY + 83 * DAY))).toEqual(["u1"]);
  });

  it("usersToDelete: lapsed 90 days ago or more", async () => {
    await paid("u1", { paidUntil: T0 - 15 * DAY });
    await accounts.markLapsed("u1", T0);
    const boundary = T0 + 90 * DAY;
    expect(ids(await accounts.usersToDelete(boundary - 1))).toEqual([]);
    expect(ids(await accounts.usersToDelete(boundary))).toEqual(["u1"]);
    expect(ids(await accounts.usersToDelete(boundary + 1))).toEqual(["u1"]);

    await paid("active", { paidUntil: T0 - 200 * DAY });
    await notes.ensureOwner(T0 - 500 * DAY);
    expect(ids(await accounts.usersToDelete(boundary + 1))).toEqual(["u1"]);

    await accounts.extendPaid("u1", boundary + DAY, "sub_u1", boundary);
    expect(ids(await accounts.usersToDelete(boundary + 1))).toEqual([]);
  });
});

describe("fakes and the hosted test app", () => {
  it("FakeBilling records checkouts, payments, cancellations and webhooks", async () => {
    const billing = new FakeBilling();
    const made = await billing.createCheckout({
      email: "a@b.com",
      successUrl: "https://app.test/welcome?session={CHECKOUT_ID}",
      cancelUrl: "https://app.test/login",
    });
    expect(billing.checkouts.get(made.id)?.url).toBe(made.url);
    expect(billing.checkouts.get(made.id)?.successUrl).toBe(
      `https://app.test/welcome?session=${made.id}`,
    );
    expect(await billing.getCheckout(made.id)).toEqual({
      paid: false,
      email: "a@b.com",
      customerId: "",
      subscriptionId: "",
      paidUntil: 0,
      userId: null,
    });
    expect(await billing.getCheckout("cs_unknown")).toBeNull();

    billing.pay(made.id, { customerId: "cus_1", subscriptionId: "sub_1", paidUntil: 9000 });
    expect(await billing.getCheckout(made.id)).toEqual({
      paid: true,
      email: "a@b.com",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      paidUntil: 9000,
      userId: null,
    });
    expect(() =>
      billing.pay("cs_unknown", { customerId: "", subscriptionId: "", paidUntil: 0 }),
    ).toThrow();

    const renewal = await billing.createCheckout({
      customerId: "cus_1",
      userId: "u1",
      successUrl: "https://app.test/welcome?session={CHECKOUT_ID}",
      cancelUrl: "https://app.test/",
    });
    expect(renewal.id).not.toBe(made.id);
    expect(await billing.getCheckout(renewal.id)).toMatchObject({
      customerId: "cus_1",
      userId: "u1",
      paid: false,
    });

    await billing.cancelNow("sub_1");
    expect(billing.cancelled).toEqual(["sub_1"]);
    expect(await billing.portalUrl("cus_1", "https://app.test/settings")).toBe(
      "https://billing.test/portal/cus_1?return=https%3A%2F%2Fapp.test%2Fsettings",
    );

    expect(await billing.parseWebhook("{}", "good")).toBeNull();
    billing.nextEvent = { id: "evt_1", type: "ended", customerId: "cus_1" };
    expect(await billing.parseWebhook("{}", "good")).toEqual(billing.nextEvent);
    expect(await billing.parseWebhook("{}", "bad")).toBeNull();
    expect(await billing.parseWebhook("{}", null)).toBeNull();
  });

  it("MemoryMailer keeps what it was asked to send", async () => {
    const mailer = new MemoryMailer();
    await mailer.send({ to: "a@b.com", subject: "s", text: "t" });
    expect(mailer.sent).toEqual([{ to: "a@b.com", subject: "s", text: "t" }]);
  });

  it("hostedTestApp sets hosted deps, a settable clock and an owner with an email", async () => {
    const t = await hostedTestApp();
    expect(t.deps.hosted).not.toBeNull();
    expect(t.deps.hosted?.appUrl).toBe("https://app.test");
    expect(t.deps.hosted?.priceLabel).toBe("$12 a year");
    expect(t.deps.hosted?.billing).toBe(t.billing);
    expect(t.deps.hosted?.mailer).toBe(t.mailer);
    expect(t.deps.hosted?.accounts).toBe(t.accounts);
    expect(await t.deps.notes.getUser(t.userId)).toMatchObject({
      email: "owner@test.dev",
      plan: "owner",
    });

    const start = t.deps.now();
    t.clock.now += 5000;
    expect(t.deps.now()).toBe(start + 5000);

    const ip = t.deps.hosted?.clientIp;
    expect(ip?.(new Request("https://app.test/"))).toBe("1.1.1.1");
    expect(ip?.(new Request("https://app.test/", { headers: { "X-Test-Ip": "9.9.9.9" } }))).toBe(
      "9.9.9.9",
    );

    // The owner's session still works against the hosted app.
    const res = await t.app.request("https://app.test/api/notes", {
      headers: { Cookie: t.cookie },
    });
    expect(res.status).toBe(200);
    expect(await t.accounts.findUserByEmail("owner@test.dev")).toMatchObject({ id: t.userId });

    const fixed = await hostedTestApp({ now: () => 42 });
    expect(fixed.deps.now()).toBe(42);
  });

  it("answers 404 under /api/hosted in both modes until routes exist", async () => {
    const hosted = await hostedTestApp();
    const unknown = await hosted.app.request("https://app.test/api/hosted/nope");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "not_found" });

    const plain = await testApp();
    expect(plain.deps.hosted).toBeNull();
    const none = await plain.app.request("https://app.test/api/hosted/nope");
    expect(none.status).toBe(404);
  });
});
