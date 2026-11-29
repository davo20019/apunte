import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { signinEmail } from "../../src/server/hosted/emails.js";
import { hashSecret } from "../../src/server/hosted/links.js";
import { testApp } from "./helpers.js";
import { cookieFrom, DAY, type HostedWorld, hostedWorld, ORIGIN } from "./hosted-flow.js";

let w: HostedWorld;
beforeEach(async () => {
  w = await hostedWorld();
});

function requestLink(email: unknown, ip?: string) {
  return w.post("/api/hosted/signin-link", { email }, { ip });
}

function signin(token: unknown, cookie?: string) {
  return w.post("/api/hosted/signin", { token }, { cookie });
}

async function answer(res: Response | Promise<Response>) {
  const r = await res;
  return { status: r.status, body: await r.text(), cookies: r.headers.getSetCookie() };
}

function tokenIn(text: string): string {
  const match = text.match(/https:\/\/app\.test\/signin\?token=([A-Za-z0-9_-]+)/);
  if (!match?.[1]) throw new Error(`no link in: ${text}`);
  return match[1];
}

async function signedIn(cookie: string): Promise<boolean> {
  const me = (await (await w.get("/api/auth/me", cookie)).json()) as { signedIn: boolean };
  return me.signedIn;
}

describe("signin-link", () => {
  it("a known email gets one mail with a 15-minute signin link, stored as a hash", async () => {
    const { user } = await w.paidUser("ann");
    const res = await requestLink(" ANN@test.dev ");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(w.mailer.sent).toHaveLength(1);
    const token = tokenIn(w.mailer.sent[0]?.text ?? "");
    expect(w.mailer.sent[0]).toEqual({
      to: "ann@test.dev",
      ...signinEmail(`${ORIGIN}/signin?token=${token}`),
    });
    expect(await w.accounts.getLink(await hashSecret(token))).toEqual({
      userId: user.id,
      kind: "signin",
      ref: null,
      expiresAt: w.deps.now() + 15 * 60 * 1000,
      usedAt: null,
    });
    const { results } = await env.DB.prepare("SELECT token_hash FROM links").all<{
      token_hash: string;
    }>();
    for (const row of results) expect(row.token_hash).not.toBe(token);
  });

  it("unknown, malformed and over-limit requests answer exactly like a known one", async () => {
    await w.paidUser("ann");
    const known = await answer(requestLink("ann@test.dev", "5.5.5.1"));
    expect(known).toEqual({ status: 200, body: JSON.stringify({ ok: true }), cookies: [] });
    expect(w.mailer.sent).toHaveLength(1);

    expect(await answer(requestLink("nobody@test.dev", "5.5.5.2"))).toEqual(known);
    for (const bad of ["nope", "a@b", "", 42, null, undefined]) {
      expect(await answer(requestLink(bad, "5.5.5.3"))).toEqual(known);
    }
    // Over the per-IP limit: ten are counted, the eleventh is dropped.
    for (let i = 0; i < 10; i++) await requestLink(`x${i}@test.dev`, "5.5.5.4");
    expect(await answer(requestLink("ann@test.dev", "5.5.5.4"))).toEqual(known);
    expect(w.mailer.sent).toHaveLength(1);
  });

  it("the fourth request in an hour for one email sends nothing", async () => {
    await w.paidUser("ann");
    for (let i = 0; i < 4; i++) {
      await requestLink(i % 2 ? "ANN@test.dev" : " ann@test.dev", `6.6.6.${i}`);
    }
    expect(w.mailer.sent).toHaveLength(3);
    const { results } = await env.DB.prepare("SELECT key FROM rate_limits").all<{ key: string }>();
    const keys = results.map((r) => r.key);
    expect(keys).toContain(`signin:email:${await hashSecret("ann@test.dev")}`);
    expect(keys).toContain("signin:ip:6.6.6.0");
    expect(JSON.stringify(keys)).not.toMatch(/@/);
    w.clock.now += 60 * 60 * 1000;
    await requestLink("ann@test.dev");
    expect(w.mailer.sent).toHaveLength(4);
  });

  it("its counters are separate from recovery's", async () => {
    await w.paidUser("ann");
    for (let i = 0; i < 3; i++) await w.post("/api/hosted/recover", { email: "ann@test.dev" });
    await requestLink("ann@test.dev");
    expect(w.mailer.sent).toHaveLength(4);
  });

  it("a mailer that throws still answers 200", async () => {
    await w.paidUser("ann");
    w.mailer.send = async () => {
      throw new Error("mail is down");
    };
    const res = await requestLink("ann@test.dev");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("a lapsed account gets a link, to get in and read", async () => {
    const { user } = await w.paidUser("ann", w.deps.now() - 30 * DAY);
    await w.accounts.markLapsed(user.id, w.deps.now());
    await requestLink("ann@test.dev");
    expect(w.mailer.sent).toHaveLength(1);
    const res = await signin(tokenIn(w.mailer.sent[0]?.text ?? ""));
    expect(res.status).toBe(200);
  });

  it("a body that is not an object is 400; a foreign origin is 403", async () => {
    await w.paidUser("ann");
    for (const raw of ["[]", "not json", "null"]) {
      const res = await w.post("/api/hosted/signin-link", undefined, { raw });
      expect(res.status).toBe(400);
    }
    const foreign = await w.post(
      "/api/hosted/signin-link",
      { email: "ann@test.dev" },
      { headers: { Origin: "https://evil.example" } },
    );
    expect(foreign.status).toBe(403);
    expect(w.mailer.sent).toHaveLength(0);
  });
});

describe("signin", () => {
  async function linkFor(n: string) {
    const { user, cookie } = await w.paidUser(n);
    await w.addKey(user.id);
    await requestLink(`${n}@test.dev`);
    const mail = w.mailer.sent.at(-1);
    return { user, cookie, token: tokenIn(mail?.text ?? "") };
  }

  it("the link starts a session that works, without adding a passkey", async () => {
    const { user, token } = await linkFor("ann");
    const res = await signin(token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const session = cookieFrom(res, "apunte_session");
    expect(session).not.toBe("");
    const me = (await (await w.get("/api/auth/me", session)).json()) as {
      signedIn: boolean;
      account?: { email: string };
    };
    expect(me.signedIn).toBe(true);
    expect(me.account?.email).toBe("ann@test.dev");
    expect(await w.deps.notes.listPasskeys(user.id)).toHaveLength(1);
    expect(res.headers.getSetCookie().join(";")).not.toContain("apunte_claim");
    expect((await w.accounts.getLink(await hashSecret(token)))?.usedAt).toBe(w.deps.now());
  });

  it("other sessions stay signed in", async () => {
    const { cookie, token } = await linkFor("ann");
    expect((await signin(token)).status).toBe(200);
    expect(await signedIn(cookie)).toBe(true);
  });

  it("works once", async () => {
    const { token } = await linkFor("ann");
    expect((await signin(token)).status).toBe(200);
    const again = await signin(token);
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: "invalid_link" });
    expect(cookieFrom(again, "apunte_session")).toBe("");
  });

  it("dies after 15 minutes", async () => {
    const { token } = await linkFor("ann");
    w.clock.now += 15 * 60 * 1000;
    const res = await signin(token);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_link" });
  });

  it("works up to the last moment", async () => {
    const { token } = await linkFor("ann");
    w.clock.now += 15 * 60 * 1000 - 1;
    expect((await signin(token)).status).toBe(200);
  });

  it("a recovery or finish link does not sign in", async () => {
    const { user } = await w.paidUser("ann");
    await w.post("/api/hosted/recover", { email: "ann@test.dev" });
    const recoverToken = w.mailer.sent[0]?.text.match(/token=([A-Za-z0-9_-]+)/)?.[1] ?? "";
    expect(recoverToken).not.toBe("");
    const res = await signin(recoverToken);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_link" });
    // Still usable for what it was made for.
    expect((await w.accounts.getLink(await hashSecret(recoverToken)))?.usedAt).toBeNull();
    expect((await w.post("/api/hosted/claim", { token: recoverToken })).status).toBe(200);
    expect(user.id).toBeTruthy();
  });

  it("a signin link is not a claim", async () => {
    const { token } = await linkFor("ann");
    const res = await w.post("/api/hosted/claim", { token });
    expect(res.status).toBe(400);
    expect((await signin(token)).status).toBe(200);
  });

  it("garbage tokens are invalid_link", async () => {
    for (const token of ["", "nope", 42, null, undefined]) {
      const res = await signin(token);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_link" });
    }
    const raw = await w.post("/api/hosted/signin", undefined, { raw: "not json" });
    expect(raw.status).toBe(400);
  });

  it("a link for an account deleted since is invalid", async () => {
    const { user, token } = await linkFor("ann");
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
    const res = await signin(token);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_link" });
  });

  it("a foreign origin is 403 and leaves the link unused", async () => {
    const { token } = await linkFor("ann");
    const res = await w.post(
      "/api/hosted/signin",
      { token },
      { headers: { Origin: "https://evil.example" } },
    );
    expect(res.status).toBe(403);
    expect(cookieFrom(res, "apunte_session")).toBe("");
    expect((await signin(token)).status).toBe(200);
  });
});

describe("self-host", () => {
  it("has neither route", async () => {
    const { app } = await testApp();
    for (const path of ["/api/hosted/signin-link", "/api/hosted/signin"]) {
      const res = await app.request(`https://apunte.example${path}`, {
        method: "POST",
        headers: { Origin: "https://apunte.example", "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@test.dev", token: "x" }),
      });
      expect(res.status).toBe(404);
    }
  });
});
