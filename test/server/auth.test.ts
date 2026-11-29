import { describe, expect, it } from "vitest";
import { hashToken } from "../../src/server/auth/tokens.js";
import { testApp } from "./helpers.js";

const ORIGIN = "https://apunte.example";

describe("auth middleware and tokens", () => {
  it("rejects unauthenticated requests with 401 JSON", async () => {
    const { app } = await testApp();
    const res = await app.request(`${ORIGIN}/api/tokens`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("allows valid session cookie on GET /api/tokens", async () => {
    const { app, cookie } = await testApp();
    const res = await app.request(`${ORIGIN}/api/tokens`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const list = (await res.json()) as unknown[];
    expect(list).toHaveLength(2);
  });

  it("rejects bearer tokens on session-only GET /api/tokens with 403 session_required", async () => {
    const { app, writeToken } = await testApp();
    const res = await app.request(`${ORIGIN}/api/tokens`, {
      headers: { Authorization: `Bearer ${writeToken}` },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "session_required" });
  });

  it("creates a token starting with apt_, stores only hash, authenticates, and revokes", async () => {
    const { app, deps, cookie } = await testApp();
    const createRes = await app.request(`${ORIGIN}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Claude on laptop", scope: "write" }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      token: string;
      info: { id: string; name: string; scope: string };
    };
    expect(created.token.startsWith("apt_")).toBe(true);
    expect(created.info.name).toBe("Claude on laptop");
    expect(created.info.scope).toBe("write");

    // Stored hash is SHA-256 hex, not plain value
    const storedByPlain = await deps.notes.findTokenByHash(created.token);
    expect(storedByPlain).toBeNull();
    const storedByHash = await deps.notes.findTokenByHash(await hashToken(created.token));
    expect(storedByHash?.id).toBe(created.info.id);

    // Authenticates (gets 403 session_required on /api/tokens, proving auth succeeded as token principal)
    const authRes = await app.request(`${ORIGIN}/api/tokens`, {
      headers: { Authorization: `Bearer ${created.token}` },
    });
    expect(authRes.status).toBe(403);
    expect(await authRes.json()).toEqual({ error: "session_required" });

    // Revoke token
    const delRes = await app.request(`${ORIGIN}/api/tokens/${created.info.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    expect(delRes.status).toBe(204);

    // Revoked token now gets 401
    const afterRevoke = await app.request(`${ORIGIN}/api/tokens`, {
      headers: { Authorization: `Bearer ${created.token}` },
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("Review Focus 2: bad Authorization never falls through to cookie; expired session gets 401", async () => {
    let now = 10_000;
    const { app, deps, userId, cookie } = await testApp({ now: () => now });

    // Bad bearer alongside valid cookie -> 401
    const badBearerWithCookie = await app.request(`${ORIGIN}/api/tokens`, {
      headers: {
        Authorization: "Bearer garbage",
        Cookie: cookie,
      },
    });
    expect(badBearerWithCookie.status).toBe(401);

    // Basic auth -> 401
    const basicAuth = await app.request(`${ORIGIN}/api/tokens`, {
      headers: {
        Authorization: "Basic dXNlcjpwYXNz",
        Cookie: cookie,
      },
    });
    expect(basicAuth.status).toBe(401);

    // Expired session cookie -> 401
    await deps.notes.createSession(await hashToken("expired-sess"), userId, 10_000);
    now = 10_000;
    const expiredRes = await app.request(`${ORIGIN}/api/tokens`, {
      headers: { Cookie: "apunte_session=expired-sess" },
    });
    expect(expiredRes.status).toBe(401);
  });

  it("enforces Origin check on session non-GET requests", async () => {
    const { app, cookie } = await testApp();
    const payload = JSON.stringify({ name: "Test", scope: "read" });

    // No Origin -> 403
    const noOrigin = await app.request(`${ORIGIN}/api/tokens`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: payload,
    });
    expect(noOrigin.status).toBe(403);
    expect(await noOrigin.json()).toEqual({ error: "bad_origin" });

    // Foreign Origin -> 403
    const badOrigin = await app.request(`${ORIGIN}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: payload,
    });
    expect(badOrigin.status).toBe(403);
    expect(await badOrigin.json()).toEqual({ error: "bad_origin" });

    // Matching Origin -> 200
    const goodOrigin = await app.request(`${ORIGIN}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
      },
      body: payload,
    });
    expect(goodOrigin.status).toBe(200);
  });

  it("sets security headers on /api/* responses", async () => {
    const { app, cookie } = await testApp();
    const responses = [
      await app.request(`${ORIGIN}/api/tokens`, { headers: { Cookie: cookie } }),
      await app.request(`${ORIGIN}/api/tokens`),
      await app.request(`${ORIGIN}/api/does-not-exist`),
    ];
    expect(responses.map((res) => res.status)).toEqual([200, 401, 404]);
    for (const res of responses) {
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    }
  });

  it("returns 404 JSON for unknown routes under /api/", async () => {
    const { app, cookie } = await testApp();
    const res = await app.request(`${ORIGIN}/api/does-not-exist`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});
