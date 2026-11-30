import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { hashToken, newToken } from "../../src/server/auth/tokens.js";
import type { BillingEvent } from "../../src/server/hosted/billing.js";
import { applyEvent } from "../../src/server/hosted/billing-routes.js";
import { deleteWarningEmail, lapsedEmail } from "../../src/server/hosted/emails.js";
import { deleteAccount, runJobs } from "../../src/server/hosted/jobs.js";
import type { Deps } from "../../src/server/types.js";
import { testApp } from "./helpers.js";
import {
  cookieFrom,
  DAY,
  type HostedWorld,
  hostedWorld,
  ORIGIN,
  setCookieLine,
  YEAR,
} from "./hosted-flow.js";
import { OWNER_EMAIL } from "./hosted-helpers.js";
import { envelope, newKid, storeWraps } from "./lock-fixtures.js";

const MINUTE = 60 * 1000;
const GRACE = 14 * DAY;
const NONE = { finish: 0, lapsed: 0, warned: 0, deleted: 0 };

let w: HostedWorld;
let start: number;
beforeEach(async () => {
  w = await hostedWorld();
  start = w.deps.now();
});

function run() {
  return runJobs(w.deps, w.deps.now());
}

function mailsTo(email: string) {
  return w.mailer.sent.filter((m) => m.to === email);
}

// A paying user who has a passkey, a note, a file and a token.
async function settled(n: string, paidUntil = start + 10 * DAY) {
  const made = await w.paidUser(n, paidUntil);
  const keyId = await w.addKey(made.user.id);
  const noteId = crypto.randomUUID();
  const saved = await w.deps.notes.saveNote(made.user.id, {
    id: noteId,
    body: `# Note of ${n}`,
    baseVersion: 0,
    actor: "owner",
    now: w.deps.now(),
  });
  expect(saved.ok).toBe(true);
  // Locked notes too: the lock wraps and the encrypted note go with the account.
  const kid = newKid();
  expect(
    await w.deps.notes.setupLock(made.user.id, storeWraps(made.user.id, kid, w.deps.now())),
  ).toBe(true);
  const locked = await w.deps.notes.saveNote(made.user.id, {
    id: crypto.randomUUID(),
    body: `Locked of ${n}`,
    title: `Locked of ${n}`,
    locked: envelope(kid),
    baseVersion: 0,
    actor: "owner",
    now: w.deps.now(),
  });
  expect(locked.ok).toBe(true);
  const bytes = new TextEncoder().encode(`file of ${n}`);
  const stored = await w.deps.files.put(made.user.id, "a.txt", bytes.buffer, "text/plain");
  await w.deps.notes.addBytes(made.user.id, stored.size);
  const token = newToken();
  await w.deps.notes.createToken({
    id: crypto.randomUUID(),
    userId: made.user.id,
    name: "t",
    hash: await token.hash,
    scope: "write",
    now: w.deps.now(),
  });
  return { ...made, keyId, noteId, token: token.plain };
}

async function gone(deps: Deps, userId: string) {
  const count = async (table: string, column = "user_id") =>
    (
      await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`)
        .bind(userId)
        .first<{ n: number }>()
    )?.n;
  return {
    user: await deps.notes.getUser(userId),
    notes: await count("notes"),
    tokens: await count("tokens"),
    passkeys: await count("passkeys"),
    sessions: await count("sessions"),
    links: await count("links"),
    lockWraps: await count("lock_wraps"),
    lockedNotes: await deps.notes.countLockedNotes(userId),
    file: await deps.files.get(userId, "a.txt"),
    files: (await deps.files.list(userId, null, 10)).keys,
  };
}
const ALL_GONE = {
  user: null,
  notes: 0,
  tokens: 0,
  passkeys: 0,
  sessions: 0,
  links: 0,
  lockWraps: 0,
  lockedNotes: 0,
  file: null,
  files: [],
};

describe("finish emails", () => {
  it("a paid user with no passkey gets one at 10 minutes and none on the next run", async () => {
    const { user } = await w.paidUser("fin");
    w.clock.now = start + 10 * MINUTE - 1;
    expect(await run()).toEqual(NONE);
    expect(w.mailer.sent).toHaveLength(0);

    w.clock.now = start + 10 * MINUTE;
    expect(await run()).toEqual({ ...NONE, finish: 1 });
    expect(mailsTo("fin@test.dev")).toHaveLength(1);
    expect(w.mailer.sent[0]?.subject).toBe("Finish setting up Apunte");

    w.clock.now += 10 * MINUTE;
    expect(await run()).toEqual(NONE);
    expect(w.mailer.sent).toHaveLength(1);

    // The mailed link finishes the account.
    const token = w.mailer.sent[0]?.text.match(/token=([A-Za-z0-9_-]+)/)?.[1];
    const claim = await w.post("/api/hosted/claim", { token });
    expect(await claim.json()).toEqual({ email: "fin@test.dev", kind: "finish" });
    expect((await w.register(cookieFrom(claim, "apunte_claim"))).status).toBe(200);
    expect(await w.deps.notes.listPasskeys(user.id)).toHaveLength(1);
  });

  it("a user with a passkey gets none", async () => {
    const { user } = await w.paidUser("fin");
    await w.addKey(user.id);
    w.clock.now = start + DAY;
    expect(await run()).toEqual(NONE);
    expect(w.mailer.sent).toHaveLength(0);
  });

  it("works through more users than one batch holds", async () => {
    for (let i = 0; i < 60; i++) await w.paidUser(`many${i}`);
    w.clock.now = start + 10 * MINUTE;
    expect((await run()).finish).toBe(60);
    expect(new Set(w.mailer.sent.map((m) => m.to)).size).toBe(60);
    expect((await run()).finish).toBe(0);
  });
});

describe("lapse, warning and deletion", () => {
  it("lapses one millisecond after grace, with the deletion date in the mail", async () => {
    const paidUntil = start + 10 * DAY; // January 11, 2027
    const { user, noteId } = await settled("ann", paidUntil);

    w.clock.now = paidUntil + GRACE;
    expect(await run()).toEqual(NONE);
    expect((await w.mustUser(user.id)).status).toBe("active");

    w.clock.now = paidUntil + GRACE + 1;
    expect(await run()).toEqual({ ...NONE, lapsed: 1 });
    expect(await w.mustUser(user.id)).toMatchObject({
      status: "lapsed",
      lapsedAt: paidUntil + GRACE + 1,
      paidUntil,
    });
    expect(w.mailer.sent).toEqual([
      {
        to: "ann@test.dev",
        ...lapsedEmail({ renewUrl: `${ORIGIN}/settings`, deleteOn: "April 25, 2027" }),
      },
    ]);

    w.clock.now += DAY;
    expect(await run()).toEqual(NONE);
    expect(w.mailer.sent).toHaveLength(1);
    // Nothing of theirs was touched.
    expect((await w.deps.notes.getNote(user.id, noteId))?.body).toBe("# Note of ann");
  });

  it("warns once at 83 days lapsed", async () => {
    const paidUntil = start + 10 * DAY;
    const { user } = await settled("ann", paidUntil);
    const lapsedAt = paidUntil + GRACE + 1;
    w.clock.now = lapsedAt;
    await run();
    w.mailer.sent.length = 0;

    w.clock.now = lapsedAt + 83 * DAY - 1;
    expect(await run()).toEqual(NONE);
    w.clock.now = lapsedAt + 83 * DAY;
    expect(await run()).toEqual({ ...NONE, warned: 1 });
    expect(w.mailer.sent).toEqual([
      {
        to: "ann@test.dev",
        ...deleteWarningEmail({ renewUrl: `${ORIGIN}/settings`, deleteOn: "April 25, 2027" }),
      },
    ]);
    w.clock.now += DAY;
    expect(await run()).toEqual(NONE);
    expect(w.mailer.sent).toHaveLength(1);
    expect(await w.mustUser(user.id)).toMatchObject({ status: "lapsed", lapsedAt });
  });

  it("deletes everything at 90 days and leaves a tombstone", async () => {
    const paidUntil = start + 10 * DAY;
    const ann = await settled("ann", paidUntil);
    const bea = await settled("bea", start + 5 * YEAR);
    const lapsedAt = paidUntil + GRACE + 1;
    w.clock.now = lapsedAt;
    await run();
    w.clock.now = lapsedAt + 83 * DAY;
    await run();

    w.clock.now = lapsedAt + 90 * DAY - 1;
    expect(await run()).toEqual(NONE);
    expect(await w.deps.notes.getUser(ann.user.id)).not.toBeNull();

    w.clock.now = lapsedAt + 90 * DAY;
    expect(await run()).toEqual({ ...NONE, deleted: 1 });
    expect(await gone(w.deps, ann.user.id)).toEqual(ALL_GONE);
    expect(await w.deps.notes.findTokenByHash(await hashToken(ann.token))).toBeNull();
    expect(w.billing.cancelled).toEqual(["sub_ann"]);
    expect(await w.accounts.isDeletedCustomer("cus_ann")).toBe(true);
    expect(await w.accounts.findUserByEmail("ann@test.dev")).toBeNull();

    // The neighbour is whole.
    expect(await w.accounts.isDeletedCustomer("cus_bea")).toBe(false);
    const other = await gone(w.deps, bea.user.id);
    expect(other).toMatchObject({
      notes: 2,
      lockedNotes: 1,
      lockWraps: 2,
      tokens: 1,
      passkeys: 1,
      files: ["a.txt"],
    });
    expect(other.user).toMatchObject({ status: "active", bytesUsed: 11 });

    // A late payment event cannot bring the account back.
    const late: BillingEvent = {
      id: "evt_late",
      type: "paid",
      customerId: "cus_ann",
      subscriptionId: "sub_ann",
      email: "ann@test.dev",
      paidUntil: w.deps.now() + YEAR,
      userId: null,
    };
    await applyEvent(w.deps, late);
    expect(await w.accounts.findUserByEmail("ann@test.dev")).toBeNull();
    expect(await run()).toEqual(NONE);
  });

  it("paying between lapse and deletion stops the warning and the deletion", async () => {
    const paidUntil = start + 10 * DAY;
    const { user, noteId } = await settled("ann", paidUntil);
    const lapsedAt = paidUntil + GRACE + 1;
    w.clock.now = lapsedAt;
    await run();
    w.mailer.sent.length = 0;

    w.clock.now = lapsedAt + 40 * DAY;
    await applyEvent(w.deps, {
      id: "evt_back",
      type: "paid",
      customerId: "cus_ann",
      subscriptionId: "sub_ann",
      email: null,
      paidUntil: w.deps.now() + YEAR,
      userId: null,
    });
    for (const days of [83, 90, 200]) {
      w.clock.now = lapsedAt + days * DAY;
      expect(await run()).toEqual(NONE);
    }
    expect(w.mailer.sent).toHaveLength(0);
    expect(await w.mustUser(user.id)).toMatchObject({ status: "active", lapsedAt: null });
    expect((await w.deps.notes.getNote(user.id, noteId))?.body).toBe("# Note of ann");
    expect(w.billing.cancelled).toEqual([]);
  });

  it("paying after the warning stops the deletion", async () => {
    const paidUntil = start + 10 * DAY;
    const { user } = await settled("ann", paidUntil);
    const lapsedAt = paidUntil + GRACE + 1;
    w.clock.now = lapsedAt;
    await run();
    w.clock.now = lapsedAt + 85 * DAY;
    expect((await run()).warned).toBe(1);
    await applyEvent(w.deps, {
      id: "evt_back",
      type: "paid",
      customerId: "cus_ann",
      subscriptionId: "sub_ann",
      email: null,
      paidUntil: w.deps.now() + YEAR,
      userId: null,
    });
    w.clock.now = lapsedAt + 91 * DAY;
    expect(await run()).toEqual(NONE);
    expect(await w.deps.notes.getUser(user.id)).not.toBeNull();
  });

  it("a reversed payment is deleted 90 days on, without a lapsed mail", async () => {
    const { user } = await settled("ann", start + YEAR);
    await applyEvent(w.deps, { id: "evt_r", type: "reversed", customerId: "cus_ann" });
    w.clock.now = start + 83 * DAY;
    expect(await run()).toEqual({ ...NONE, warned: 1 });
    w.clock.now = start + 90 * DAY;
    expect(await run()).toEqual({ ...NONE, deleted: 1 });
    expect(await w.deps.notes.getUser(user.id)).toBeNull();
    expect(w.mailer.sent.map((m) => m.subject)).toEqual([
      "Your Apunte notes will be deleted in 7 days",
    ]);
  });

  it("a mailer that fails for one user does not stop the others, and retries next run", async () => {
    const paidUntil = start + 10 * DAY;
    const ann = await settled("ann", paidUntil);
    const bad = await settled("bad", paidUntil);
    const cat = await settled("cat", paidUntil);
    const fin = await w.paidUser("fin");
    const finBad = await w.paidUser("finbad");
    let broken = true;
    const send = w.mailer.send.bind(w.mailer);
    w.mailer.send = async (m) => {
      if (broken && (m.to === "bad@test.dev" || m.to === "finbad@test.dev")) {
        throw new Error("mail is down");
      }
      await send(m);
    };

    w.clock.now = paidUntil + GRACE + 1;
    expect(await run()).toEqual({ ...NONE, finish: 1, lapsed: 2 });
    expect((await w.mustUser(ann.user.id)).status).toBe("lapsed");
    expect((await w.mustUser(cat.user.id)).status).toBe("lapsed");
    expect(await w.mustUser(bad.user.id)).toMatchObject({ status: "active", lapsedAt: null });
    expect(mailsTo("fin@test.dev")).toHaveLength(1);
    expect(mailsTo("bad@test.dev")).toHaveLength(0);
    expect(mailsTo("finbad@test.dev")).toHaveLength(0);
    // Unmarked, but past grace all the same: no writing while the mail is stuck.
    const write = await w.app.request(`${ORIGIN}/api/notes/${bad.noteId}`, {
      method: "DELETE",
      headers: { Origin: ORIGIN, Cookie: await w.sessionFor(bad.user.id) },
    });
    expect(write.status).toBe(402);

    broken = false;
    w.clock.now += 10 * MINUTE;
    expect(await run()).toEqual({ ...NONE, finish: 1, lapsed: 1 });
    expect(await w.mustUser(bad.user.id)).toMatchObject({
      status: "lapsed",
      lapsedAt: w.deps.now(),
    });
    expect(mailsTo("bad@test.dev")).toHaveLength(1);
    expect(mailsTo("finbad@test.dev")).toHaveLength(1);
    expect(mailsTo("ann@test.dev")).toHaveLength(1);
    expect(fin.user.id).not.toBe(finBad.user.id);
  });

  it("a failed warning is retried and a failed deletion does not stop the next one", async () => {
    const paidUntil = start + 10 * DAY;
    const ann = await settled("ann", paidUntil);
    const bea = await settled("bea", paidUntil);
    const lapsedAt = paidUntil + GRACE + 1;
    w.clock.now = lapsedAt;
    await run();

    const send = w.mailer.send.bind(w.mailer);
    w.mailer.send = async () => {
      throw new Error("mail is down");
    };
    w.clock.now = lapsedAt + 83 * DAY;
    expect(await run()).toEqual(NONE);
    w.mailer.send = send;
    expect(await run()).toEqual({ ...NONE, warned: 2 });

    // The provider failing to cancel does not keep an account alive.
    w.billing.cancelNow = async () => {
      throw new Error("billing is down");
    };
    w.clock.now = lapsedAt + 90 * DAY;
    expect(await run()).toEqual({ ...NONE, deleted: 2 });
    expect(await w.deps.notes.getUser(ann.user.id)).toBeNull();
    expect(await w.deps.notes.getUser(bea.user.id)).toBeNull();
  });

  it("someone who renews while the run is busy with another account is not lapsed", async () => {
    const paidUntil = start + 10 * DAY;
    const ann = await settled("ann", paidUntil);
    const bea = await settled("bea", paidUntil + 1);
    w.clock.now = paidUntil + GRACE + 2;
    const renewedUntil = w.deps.now() + YEAR;
    const send = w.mailer.send.bind(w.mailer);
    w.mailer.send = async (m) => {
      // Bea's payment lands while Ann's mail is going out.
      if (m.to === "ann@test.dev") {
        await applyEvent(w.deps, {
          id: "evt_bea",
          type: "paid",
          customerId: "cus_bea",
          subscriptionId: "sub_bea",
          email: null,
          paidUntil: renewedUntil,
          userId: null,
        });
      }
      await send(m);
    };
    expect(await run()).toEqual({ ...NONE, lapsed: 1 });
    expect((await w.mustUser(ann.user.id)).status).toBe("lapsed");
    expect(await w.mustUser(bea.user.id)).toMatchObject({
      status: "active",
      lapsedAt: null,
      paidUntil: renewedUntil,
    });
    expect(mailsTo("bea@test.dev")).toHaveLength(0);
  });

  it("someone who renews while another account is being deleted is not deleted", async () => {
    const paidUntil = start + 10 * DAY;
    const ann = await settled("ann", paidUntil);
    const bea = await settled("bea", paidUntil + 1);
    const annLapsedAt = paidUntil + GRACE + 1;
    const beaLapsedAt = paidUntil + GRACE + 2;
    w.clock.now = annLapsedAt;
    await run();
    w.clock.now = beaLapsedAt;
    await run();
    w.clock.now = beaLapsedAt + 83 * DAY;
    await run();
    w.clock.now = beaLapsedAt + 90 * DAY;
    const renewedUntil = w.deps.now() + YEAR;
    w.billing.cancelNow = async (subscriptionId) => {
      w.billing.cancelled.push(subscriptionId);
      // Bea's payment lands while Ann's subscription is being cancelled.
      if (subscriptionId === "sub_ann") {
        await applyEvent(w.deps, {
          id: "evt_bea",
          type: "paid",
          customerId: "cus_bea",
          subscriptionId: "sub_bea2",
          email: null,
          paidUntil: renewedUntil,
          userId: null,
        });
      }
    };
    expect(await run()).toEqual({ ...NONE, deleted: 1 });
    expect(await w.deps.notes.getUser(ann.user.id)).toBeNull();
    expect(await w.mustUser(bea.user.id)).toMatchObject({
      status: "active",
      paidUntil: renewedUntil,
    });
    expect((await w.deps.notes.getNote(bea.user.id, bea.noteId))?.body).toBe("# Note of bea");
    expect(w.billing.cancelled).toEqual(["sub_ann"]);
    expect(await w.accounts.isDeletedCustomer("cus_bea")).toBe(false);
    expect((await w.deps.files.list(bea.user.id, null, 10)).keys).toEqual(["a.txt"]);
  });

  it("the owner is never touched", async () => {
    w.clock.now = start + 10 * YEAR;
    expect(await run()).toEqual(NONE);
    expect(await w.mustUser(w.userId)).toMatchObject({
      email: OWNER_EMAIL,
      plan: "owner",
      status: "active",
    });
    expect(w.mailer.sent).toHaveLength(0);
  });

  it("does nothing when hosted mode is off", async () => {
    const { deps } = await testApp();
    expect(await runJobs(deps, deps.now() + 10 * YEAR)).toEqual(NONE);
  });
});

describe("delete-account", () => {
  async function del(cookie: string, body: unknown) {
    return w.post("/api/hosted/delete-account", body, { cookie });
  }

  it("without a valid assertion is 401 and nothing is deleted", async () => {
    const ann = await settled("ann", start + YEAR);
    const bea = await settled("bea", start + YEAR);
    const before = await gone(w.deps, ann.user.id);
    delete (before as { file?: unknown }).file;

    const attempts: unknown[] = [
      {},
      { challengeId: "made-up", response: { id: ann.keyId } },
      { challengeId: await w.challenge() },
      // Someone else's passkey does not speak for this account.
      { challengeId: await w.challenge(), response: { id: bea.keyId } },
      { challengeId: await w.challenge(), response: { id: "unknown-key" } },
    ];
    for (const body of attempts) {
      const res = await del(ann.cookie, body);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    // The passkey's own signature is wrong.
    w.verifyAuthentication.mockResolvedValueOnce(null);
    const bad = await del(ann.cookie, {
      challengeId: await w.challenge(),
      response: { id: ann.keyId },
    });
    expect(bad.status).toBe(401);

    const after = await gone(w.deps, ann.user.id);
    delete (after as { file?: unknown }).file;
    expect(after).toEqual(before);
    expect(after.user).not.toBeNull();
    expect(w.billing.cancelled).toEqual([]);
  });

  it("a challenge works once", async () => {
    const ann = await settled("ann", start + YEAR);
    const challengeId = await w.challenge();
    w.verifyAuthentication.mockResolvedValueOnce(null);
    expect((await del(ann.cookie, { challengeId, response: { id: ann.keyId } })).status).toBe(401);
    expect((await del(ann.cookie, { challengeId, response: { id: ann.keyId } })).status).toBe(401);
    expect(await w.deps.notes.getUser(ann.user.id)).not.toBeNull();
  });

  it("with one, everything is gone and another user's data is intact", async () => {
    const ann = await settled("ann", start + YEAR);
    const bea = await settled("bea", start + YEAR);
    const res = await del(ann.cookie, {
      challengeId: await w.challenge(),
      response: { id: ann.keyId },
    });
    expect(res.status).toBe(204);
    expect(setCookieLine(res, "apunte_session")).toMatch(/Max-Age=0/i);
    expect(w.verifyAuthentication).toHaveBeenCalledWith(
      expect.objectContaining({ origin: ORIGIN, rpId: "app.test" }),
    );

    expect(await gone(w.deps, ann.user.id)).toEqual(ALL_GONE);
    expect(w.billing.cancelled).toEqual(["sub_ann"]);
    expect(await w.accounts.isDeletedCustomer("cus_ann")).toBe(true);
    const me = (await (await w.get("/api/auth/me", ann.cookie)).json()) as { signedIn: boolean };
    expect(me.signedIn).toBe(false);
    const viaToken = await w.app.request(`${ORIGIN}/api/notes`, {
      headers: { Authorization: `Bearer ${ann.token}` },
    });
    expect(viaToken.status).toBe(401);

    const other = await gone(w.deps, bea.user.id);
    expect(other).toMatchObject({
      notes: 2,
      lockedNotes: 1,
      lockWraps: 2,
      tokens: 1,
      passkeys: 1,
      files: ["a.txt"],
    });
    expect(other.user).toMatchObject({ status: "active", billingSubId: "sub_bea" });
    expect((await w.get(`/api/notes/${bea.noteId}`, bea.cookie)).status).toBe(200);
  });

  it("a lapsed user can delete their account", async () => {
    const ann = await settled("ann", start - 30 * DAY);
    await w.accounts.markLapsed(ann.user.id, start);
    const res = await del(ann.cookie, {
      challengeId: await w.challenge(),
      response: { id: ann.keyId },
    });
    expect(res.status).toBe(204);
    expect(await w.deps.notes.getUser(ann.user.id)).toBeNull();
  });

  it("a token is 403, no session is 401, a foreign origin is 403", async () => {
    const ann = await settled("ann", start + YEAR);
    const body = JSON.stringify({ challengeId: await w.challenge(), response: { id: ann.keyId } });
    const viaToken = await w.app.request(`${ORIGIN}/api/hosted/delete-account`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ann.token}`, "Content-Type": "application/json" },
      body,
    });
    expect(viaToken.status).toBe(403);
    expect(await viaToken.json()).toEqual({ error: "session_required" });
    expect((await w.post("/api/hosted/delete-account", {})).status).toBe(401);
    const foreign = await w.post(
      "/api/hosted/delete-account",
      {},
      { cookie: ann.cookie, headers: { Origin: "https://evil.example" } },
    );
    expect(foreign.status).toBe(403);
    expect(await w.deps.notes.getUser(ann.user.id)).not.toBeNull();
  });

  it("the owner cannot delete the install's account", async () => {
    const keyId = await w.addKey(w.userId);
    const res = await del(w.cookie, { challengeId: await w.challenge(), response: { id: keyId } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "owner_cannot_delete" });
    expect(await w.deps.notes.getUser(w.userId)).not.toBeNull();
  });

  it("a body that is not an object is 400", async () => {
    const ann = await settled("ann", start + YEAR);
    const res = await w.post("/api/hosted/delete-account", undefined, {
      cookie: ann.cookie,
      raw: "[]",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_input" });
  });
});

describe("deleteAccount", () => {
  it("skips the provider when there is no subscription", async () => {
    const ann = await settled("ann", start + YEAR);
    await deleteAccount(w.deps, { ...ann.user, billingSubId: null }, w.deps.now());
    expect(w.billing.cancelled).toEqual([]);
    expect(await gone(w.deps, ann.user.id)).toEqual(ALL_GONE);
  });
});
