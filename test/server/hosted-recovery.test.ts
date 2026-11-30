import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  deleteWarningEmail,
  finishEmail,
  lapsedEmail,
  recoverEmail,
  signinEmail,
  welcomeEmail,
} from "../../src/server/hosted/emails.js";
import { hashSecret } from "../../src/server/hosted/links.js";
import { sendFinish } from "../../src/server/hosted/recovery.js";
import { cookieFrom, DAY, type HostedWorld, hostedWorld, ORIGIN } from "./hosted-flow.js";
import { OWNER_EMAIL } from "./hosted-helpers.js";

let w: HostedWorld;
beforeEach(async () => {
  w = await hostedWorld();
});

function recover(email: unknown, ip?: string) {
  return w.post("/api/hosted/recover", { email }, { ip });
}

async function answer(res: Response | Promise<Response>) {
  const r = await res;
  return { status: r.status, body: await r.text(), cookies: r.headers.getSetCookie() };
}

function tokenIn(text: string): string {
  const match = text.match(/https:\/\/app\.test\/finish\?token=([A-Za-z0-9_-]+)/);
  if (!match?.[1]) throw new Error(`no link in: ${text}`);
  return match[1];
}

describe("email copy", () => {
  const cases = [
    [
      "finish",
      finishEmail("https://x.test/f?token=a&b"),
      "Finish setting up Apunte",
      "https://x.test/f?token=a&b",
      "7 days",
    ],
    [
      "recover",
      recoverEmail("https://x.test/r?token=a&b"),
      "Get back into Apunte",
      "https://x.test/r?token=a&b",
      "15 minutes",
    ],
    [
      "signin",
      signinEmail("https://x.test/s?token=a&b"),
      "Sign in to Apunte",
      "https://x.test/s?token=a&b",
      "15 minutes",
    ],
    [
      "lapsed",
      lapsedEmail({ renewUrl: "https://x.test/s?a&b", deleteOn: "March 3, 2027" }),
      "Your Apunte plan ended",
      "https://x.test/s?a&b",
      "March 3, 2027",
    ],
    [
      "delete warning",
      deleteWarningEmail({ renewUrl: "https://x.test/s?a&b", deleteOn: "March 3, 2027" }),
      "Your Apunte notes will be deleted in 7 days",
      "https://x.test/s?a&b",
      "March 3, 2027",
    ],
  ] as const;

  for (const [name, email, subject, url, detail] of cases) {
    it(`${name}: same message as plain text and HTML, link escaped`, () => {
      expect(email.subject).toBe(subject);
      expect(email.text).toContain(url);
      expect(email.text).toContain(detail);
      expect(email.html).toContain(`href="${url.replaceAll("&", "&amp;")}"`);
      expect(email.html).toContain(detail);
      expect(email.html).not.toMatch(/<img|<script|https?:\/\/(?!x\.test)/);
    });
  }

  it("escapes values in the HTML", () => {
    const email = welcomeEmail({
      appUrl: "https://x.test",
      priceLabel: "<b>$12</b>",
      renewsOn: null,
    });
    expect(email.html).toContain("&lt;b&gt;$12&lt;/b&gt;");
    expect(email.html).not.toContain("<b>");
  });
});

describe("recover", () => {
  it("a known email gets one mail whose link claims as a recovery", async () => {
    const { user, cookie } = await w.paidUser("ann");
    await w.addKey(user.id);
    const res = await recover(" ANN@test.dev ");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(w.mailer.sent).toHaveLength(1);
    const mail = w.mailer.sent[0];
    expect(mail?.to).toBe("ann@test.dev");
    const token = tokenIn(mail?.text ?? "");
    expect(mail).toEqual({
      to: "ann@test.dev",
      ...recoverEmail(`${ORIGIN}/finish?token=${token}`),
    });
    expect(await w.accounts.getLink(await hashSecret(token))).toEqual({
      userId: user.id,
      kind: "recover",
      ref: null,
      expiresAt: w.deps.now() + 15 * 60 * 1000,
      usedAt: null,
    });

    const claim = await w.post("/api/hosted/claim", { token });
    expect(claim.status).toBe(200);
    expect(await claim.json()).toEqual({ email: "ann@test.dev", kind: "recover" });
    // The old session is gone, and the claim adds a passkey next to the lost one.
    expect(
      ((await (await w.get("/api/auth/me", cookie)).json()) as { signedIn: boolean }).signedIn,
    ).toBe(false);
    const registered = await w.register(cookieFrom(claim, "apunte_claim"));
    expect(registered.status).toBe(200);
    expect(cookieFrom(registered, "apunte_session")).not.toBe("");
    expect(await w.deps.notes.listPasskeys(user.id)).toHaveLength(2);
    expect((await w.post("/api/hosted/claim", { token })).status).toBe(400);
  });

  it("the link dies after 15 minutes", async () => {
    await w.paidUser("ann");
    await recover("ann@test.dev");
    const token = tokenIn(w.mailer.sent[0]?.text ?? "");
    w.clock.now += 15 * 60 * 1000;
    const claim = await w.post("/api/hosted/claim", { token });
    expect(claim.status).toBe(400);
    expect(await claim.json()).toEqual({ error: "invalid_link" });
  });

  it("unknown, malformed and over-limit requests answer exactly like a known one and send nothing", async () => {
    await w.paidUser("ann");
    const known = await answer(recover("ann@test.dev", "5.5.5.1"));
    expect(known).toEqual({ status: 200, body: JSON.stringify({ ok: true }), cookies: [] });
    expect(w.mailer.sent).toHaveLength(1);

    expect(await answer(recover("nobody@test.dev", "5.5.5.2"))).toEqual(known);
    for (const bad of ["nope", "a@b", "", 42, null, undefined]) {
      expect(await answer(recover(bad, "5.5.5.3"))).toEqual(known);
    }
    // Over the per-IP limit: ten are counted, the eleventh is dropped.
    for (let i = 0; i < 10; i++) await recover(`x${i}@test.dev`, "5.5.5.4");
    expect(await answer(recover("ann@test.dev", "5.5.5.4"))).toEqual(known);
    expect(w.mailer.sent).toHaveLength(1);
  });

  it("the fourth request in an hour for one email sends nothing", async () => {
    await w.paidUser("ann");
    const answers = [];
    for (let i = 0; i < 4; i++) {
      // Different addresses, and different spellings of the same email.
      answers.push(await answer(recover(i % 2 ? "ANN@test.dev" : " ann@test.dev", `6.6.6.${i}`)));
    }
    expect(w.mailer.sent).toHaveLength(3);
    expect(answers[3]).toEqual(answers[0]);
    w.clock.now += 60 * 60 * 1000;
    await recover("ann@test.dev");
    expect(w.mailer.sent).toHaveLength(4);
  });

  it("the per-email counter keeps a hash, never the address", async () => {
    await w.paidUser("ann");
    for (let i = 0; i < 4; i++) await recover(" Ann@Test.dev ", `7.7.7.${i}`);
    // Four different addresses asked: the limit that held the fourth back is the email's.
    expect(w.mailer.sent).toHaveLength(3);
    const { results } = await env.DB.prepare("SELECT key FROM rate_limits").all<{ key: string }>();
    const keys = results.map((r) => r.key);
    expect(keys).toContain(`recover:email:${await hashSecret("ann@test.dev")}`);
    for (const key of keys) expect(key.toLowerCase()).not.toContain("ann@test.dev");
    expect(JSON.stringify(keys)).not.toMatch(/@/);
  });

  it("a mailer that throws still answers 200", async () => {
    await w.paidUser("ann");
    w.mailer.send = async () => {
      throw new Error("mail is down");
    };
    const res = await recover("ann@test.dev");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("the owner of a hosted install can recover", async () => {
    await recover(OWNER_EMAIL);
    expect(w.mailer.sent).toHaveLength(1);
    expect(w.mailer.sent[0]?.to).toBe(OWNER_EMAIL);
    const claim = await w.post("/api/hosted/claim", {
      token: tokenIn(w.mailer.sent[0]?.text ?? ""),
    });
    expect(await claim.json()).toEqual({ email: OWNER_EMAIL, kind: "recover" });
    expect((await w.register(cookieFrom(claim, "apunte_claim"))).status).toBe(200);
    expect(await w.deps.notes.listPasskeys(w.userId)).toHaveLength(1);
  });

  it("a lapsed account can recover, to get in and export", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() - 30 * DAY);
    await w.accounts.markLapsed(user.id, w.deps.now());
    await recover("ann@test.dev");
    expect(w.mailer.sent).toHaveLength(1);
  });

  it("a body that is not an object is 400; a foreign origin is 403", async () => {
    for (const raw of ["[]", '"ann@test.dev"', "not json", "null"]) {
      const res = await w.post("/api/hosted/recover", undefined, { raw });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_input" });
    }
    const foreign = await w.post(
      "/api/hosted/recover",
      { email: "ann@test.dev" },
      { headers: { Origin: "https://evil.example" } },
    );
    expect(foreign.status).toBe(403);
  });
});

describe("sendFinish", () => {
  it("mails a 7-day link that works until a passkey exists", async () => {
    const { user } = await w.paidUser("fin");
    await sendFinish(w.deps, user);
    expect(w.mailer.sent).toHaveLength(1);
    const token = tokenIn(w.mailer.sent[0]?.text ?? "");
    expect(w.mailer.sent[0]).toEqual({
      to: "fin@test.dev",
      ...finishEmail(`${ORIGIN}/finish?token=${token}`),
    });
    expect(await w.accounts.getLink(await hashSecret(token))).toMatchObject({
      userId: user.id,
      kind: "finish",
      expiresAt: w.deps.now() + 7 * DAY,
    });

    w.clock.now += 7 * DAY - 1;
    const claim = await w.post("/api/hosted/claim", { token });
    expect(claim.status).toBe(200);
    expect(await claim.json()).toEqual({ email: "fin@test.dev", kind: "finish" });
    // Opening it again (say, in another browser) works until a passkey exists.
    expect((await w.post("/api/hosted/claim", { token })).status).toBe(200);
    expect((await w.register(cookieFrom(claim, "apunte_claim"))).status).toBe(200);
    expect((await w.post("/api/hosted/claim", { token })).status).toBe(409);
  });

  it("throws when the mail does not go out", async () => {
    const { user } = await w.paidUser("fin");
    w.mailer.send = async () => {
      throw new Error("mail is down");
    };
    await expect(sendFinish(w.deps, user)).rejects.toThrow("mail is down");
  });
});
