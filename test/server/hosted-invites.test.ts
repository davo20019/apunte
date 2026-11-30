import { beforeEach, describe, expect, it } from "vitest";
import { accountState } from "../../src/server/account.js";
import { inviteEmail, welcomeEmail } from "../../src/server/hosted/emails.js";
import { DAY, type HostedWorld, hostedWorld, ORIGIN } from "./hosted-flow.js";

let w: HostedWorld;
beforeEach(async () => {
  w = await hostedWorld();
});

function invite(email: unknown, cookie = w.cookie) {
  return w.post("/api/hosted/invites", { email }, { cookie });
}

function del(id: string, cookie = w.cookie) {
  return w.app.request(`${ORIGIN}/api/hosted/invites/${id}`, {
    method: "DELETE",
    headers: { Origin: ORIGIN, Cookie: cookie },
  });
}

function tokenIn(text: string): string {
  const match = text.match(/https:\/\/app\.test\/finish\?token=([A-Za-z0-9_-]+)/);
  if (!match?.[1]) throw new Error(`no link in: ${text}`);
  return match[1];
}

describe("free accounts by invitation", () => {
  it("the owner invites someone: a free account and an email with a setup link", async () => {
    const res = await invite("  Wife@Test.dev ");
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; email: string; joined: boolean };
    expect(created).toMatchObject({ email: "wife@test.dev", joined: false });

    const user = await w.mustUser(created.id);
    expect(user.plan).toBe("invited");
    expect(accountState(user, w.deps.now() + 5 * 365 * DAY)).toBe("active");

    const mail = w.mailer.sent.at(-1);
    expect(mail?.to).toBe("wife@test.dev");
    expect(mail?.subject).toBe("You're invited to Apunte");

    // The link makes her first passkey, signs her in, and sends a free welcome.
    const claim = await w.post("/api/hosted/claim", { token: tokenIn(mail?.text ?? "") });
    expect(claim.status).toBe(200);
    const cookie = claim.headers.getSetCookie().join("; ");
    const reg = await w.register(cookie);
    expect(reg.status).toBe(200);
    const welcome = w.mailer.sent.at(-1);
    expect(welcome?.subject).toBe("Welcome to Apunte");
    expect(welcome?.text).toContain("it's free");
    expect(welcome?.text).not.toContain("Manage billing");

    const list = await w.get("/api/hosted/invites", w.cookie);
    const { invites } = (await list.json()) as { invites: { id: string; joined: boolean }[] };
    expect(invites).toEqual([expect.objectContaining({ id: created.id, joined: true })]);
  });

  it("only the owner can invite, list or end invites", async () => {
    const { cookie } = await w.paidUser("payer");
    expect((await invite("x@test.dev", cookie)).status).toBe(403);
    expect((await w.get("/api/hosted/invites", cookie)).status).toBe(403);
    const created = (await (await invite("y@test.dev")).json()) as { id: string };
    expect((await del(created.id, cookie)).status).toBe(403);
    // No session at all.
    expect((await w.get("/api/hosted/invites")).status).toBe(401);
  });

  it("refuses a bad or taken email", async () => {
    expect((await invite("not an email")).status).toBe(400);
    await w.paidUser("taken");
    expect((await invite("taken@test.dev")).status).toBe(409);
    await invite("twice@test.dev");
    expect((await invite("twice@test.dev")).status).toBe(409);
  });

  it("cancelling an invite nobody used removes the account", async () => {
    const created = (await (await invite("gone@test.dev")).json()) as { id: string };
    const res = await del(created.id);
    expect(await res.json()).toEqual({ removed: true });
    expect(await w.deps.notes.getUser(created.id)).toBeNull();
  });

  it("ending free access for someone who joined keeps their notes, read-only", async () => {
    const created = (await (await invite("joined@test.dev")).json()) as { id: string };
    await w.addKey(created.id);
    const res = await del(created.id);
    expect(await res.json()).toEqual({ ended: true });
    const user = await w.mustUser(created.id);
    expect(user.plan).toBe("paid");
    expect(accountState(user, w.deps.now())).toBe("lapsed");
    // Not an invite any more.
    expect((await del(created.id)).status).toBe(404);
  });

  it("invited accounts have the same limits as paid ones", async () => {
    const created = (await (await invite("limits@test.dev")).json()) as { id: string };
    const user = await w.mustUser(created.id);
    expect(user.plan).toBe("invited");
    const cookie = await w.sessionFor(created.id);
    // The token limit applies (owner has none): make 10, the 11th is refused.
    for (let i = 0; i < 10; i++) {
      const r = await w.post("/api/tokens", { name: `t${i}`, scope: "read" }, { cookie });
      expect(r.status).toBe(200);
    }
    const over = await w.post("/api/tokens", { name: "t10", scope: "read" }, { cookie });
    expect(over.status).toBe(403);
  });

  it("email copy", () => {
    const e = inviteEmail("https://x.test/f?token=a&b");
    expect(e.subject).toBe("You're invited to Apunte");
    expect(e.text).toContain("7 days");
    expect(e.html).toContain('href="https://x.test/f?token=a&amp;b"');
    const free = welcomeEmail({
      appUrl: "https://x.test",
      priceLabel: "$12",
      renewsOn: null,
      free: true,
    });
    expect(free.text).not.toContain("$12");
  });
});

describe("continue without a passkey", () => {
  it("an invited person signs in from the emailed link without making a passkey", async () => {
    const created = (await (await invite("nopasskey@test.dev")).json()) as { id: string };
    const token = tokenIn(w.mailer.sent.at(-1)?.text ?? "");
    const claim = await w.post("/api/hosted/claim", { token });
    const cookie = claim.headers.getSetCookie().join("; ");
    const res = await w.post("/api/hosted/claim/continue", {}, { cookie });
    expect(res.status).toBe(200);
    const session = res.headers.getSetCookie().find((c) => c.startsWith("apunte_session="));
    expect(session).toBeTruthy();
    expect(w.mailer.sent.at(-1)?.subject).toBe("Welcome to Apunte");
    expect(await w.deps.notes.listPasskeys(created.id)).toHaveLength(0);
    // The claim works once.
    expect((await w.post("/api/hosted/claim/continue", {}, { cookie })).status).toBe(400);
    // No claim cookie, no session.
    expect((await w.post("/api/hosted/claim/continue", {})).status).toBe(400);
  });
});
