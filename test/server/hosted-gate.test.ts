import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountState, FILE_CAP_BYTES, GRACE_MS } from "../../src/server/account.js";
import type { User } from "../../src/server/types.js";
import { addUser, testApp } from "./helpers.js";
import { hostedTestApp } from "./hosted-helpers.js";

const origin = "https://app.test";
const id = "11111111-1111-4111-8111-111111111111";
const noteBody = JSON.stringify({ body: "# Hello", version: 0 });
const endpoints = [
  ["PUT", `/api/notes/${id}`, noteBody],
  ["DELETE", `/api/notes/${id}`, undefined],
  ["PUT", "/api/files/a", "123"],
  ["DELETE", "/api/files/a", undefined],
  ["POST", "/api/tokens", JSON.stringify({ name: "New", scope: "write" })],
  ["PUT", `/api/notes/${id}/pin`, JSON.stringify({ pinned: true })],
] as const;

async function fillLimits(userId: string, existingNotes: number) {
  await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < ?)
    INSERT INTO notes (id, user_id, title, body, version, updated_by, created_at, updated_at)
    SELECT ? || x, ?, 'filler', '', 1, 'owner', 1, 1 FROM n`)
    .bind(10000 - existingNotes, userId, userId)
    .run();
  await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 8)
    INSERT INTO tokens (id, user_id, name, hash, scope, created_at)
    SELECT ? || x, ?, 'filler', ? || x, 'write', 1 FROM n`)
    .bind(userId, userId, userId)
    .run();
}

describe("hosted account gate", () => {
  it("uses exact inclusive paid and grace boundaries and honors immediate lapse", () => {
    const user = { plan: "paid", status: "active", paidUntil: 1000 } as User;
    for (const [now, state] of [
      [1000, "active"],
      [1001, "grace"],
      [1000 + GRACE_MS, "grace"],
      [1001 + GRACE_MS, "lapsed"],
    ] as const) {
      expect(accountState(user, now)).toBe(state);
    }
    expect(accountState({ ...user, status: "lapsed" }, 1000)).toBe("lapsed");
    expect(accountState({ ...user, paidUntil: null }, 0)).toBe("lapsed");
    expect(
      accountState({ ...user, plan: "owner", paidUntil: null, status: "lapsed" }, Infinity),
    ).toBe("active");
  });

  it("blocks every HTTP and MCP write while retaining reads, search, downloads and export", async () => {
    const { app, deps, accounts } = await hostedTestApp();
    const user = await addUser(deps);
    await deps.notes.saveNote(user.userId, {
      id,
      body: "# Hello",
      baseVersion: 0,
      actor: "owner",
      now: deps.now(),
    });
    await deps.files.put(user.userId, "a", new TextEncoder().encode("abc").buffer, "text/plain");
    await accounts.lapseNow(user.userId, deps.now());
    for (const headers of [
      { Cookie: user.cookie, Origin: origin },
      { Authorization: `Bearer ${user.writeToken}`, Origin: origin },
    ] as Record<string, string>[]) {
      for (const [method, path, body] of endpoints) {
        const res = await app.request(origin + path, { method, headers, body });
        expect([method, path, res.status]).toEqual([method, path, 402]);
        expect(await res.json()).toEqual({ error: "plan_ended" });
      }
      for (const path of [
        "/api/notes",
        "/api/notes?pinned=1",
        "/api/notes?q=Hello",
        `/api/notes/${id}`,
        "/files/a",
        "/api/export",
      ]) {
        expect((await app.request(origin + path, { headers })).status).toBe(200);
      }
    }
    for (const [name, args, blocked] of [
      ["create_note", { body: "new" }, true],
      ["update_note", { id, body: "new", version: 1 }, true],
      ["append_to_note", { id, text: "new" }, true],
      ["search_notes", { query: "Hello" }, false],
      ["get_note", { id }, false],
    ] as const) {
      const res = await app.request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.writeToken}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const json = (await res.json()) as {
        result: { isError?: boolean; content: { text: string }[] };
      };
      expect(Boolean(json.result.isError)).toBe(blocked);
      if (blocked) expect(json.result.content[0]?.text).toBe("plan_ended");
    }
    const tokens = await deps.notes.listTokens(user.userId);
    expect(
      (
        await app.request(`${origin}/api/tokens/${tokens[0]?.id}`, {
          method: "DELETE",
          headers: { Cookie: user.cookie, Origin: origin },
        })
      ).status,
    ).toBe(204);
  });

  it("allows grace and owner writes and exposes hosted account data", async () => {
    const { app, deps, cookie } = await hostedTestApp();
    const user = await addUser(deps);
    await env.DB.prepare("UPDATE users SET paid_until = ? WHERE id = ?")
      .bind(deps.now() - GRACE_MS, user.userId)
      .run();
    for (const authCookie of [user.cookie, cookie]) {
      expect(
        (
          await app.request(`${origin}/api/notes/${crypto.randomUUID()}`, {
            method: "PUT",
            headers: { Cookie: authCookie, Origin: origin },
            body: noteBody,
          })
        ).status,
      ).toBe(200);
      const me = (await (
        await app.request(`${origin}/api/auth/me`, { headers: { Cookie: authCookie } })
      ).json()) as Record<string, unknown>;
      expect(me.hosted).toBe(true);
      expect(me).not.toHaveProperty("hasOwner");
      expect(me).toHaveProperty("account");
    }
    expect(await (await app.request(`${origin}/api/auth/me`)).json()).toEqual({
      signedIn: false,
      hosted: true,
      priceLabel: "$12 a year",
    });
  });

  it("checks exact storage capacity, overwrites and actual bytes without side effects", async () => {
    const { app, deps } = await hostedTestApp();
    const user = await addUser(deps);
    await deps.notes.addBytes(user.userId, FILE_CAP_BYTES - 10);
    const headers = { Cookie: user.cookie, Origin: origin };
    for (const contentLength of [undefined, "11", "1"]) {
      const res = await app.request(`${origin}/api/files/rejected`, {
        method: "PUT",
        headers: { ...headers, ...(contentLength ? { "Content-Length": contentLength } : {}) },
        body: "12345678901",
      });
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "storage_full" });
      expect((await deps.notes.getUser(user.userId))?.bytesUsed).toBe(FILE_CAP_BYTES - 10);
      expect(await deps.files.get(user.userId, "rejected")).toBeNull();
    }
    for (let i = 0; i < 2; i++) {
      expect(
        (await app.request(`${origin}/api/files/a`, { method: "PUT", headers, body: "1234567890" }))
          .status,
      ).toBe(204);
      expect((await deps.notes.getUser(user.userId))?.bytesUsed).toBe(FILE_CAP_BYTES);
    }
  });

  it("limits new notes and live tokens but allows updates, owners and self-host", async () => {
    const hosted = await hostedTestApp();
    const user = await addUser(hosted.deps);
    await hosted.deps.notes.saveNote(user.userId, {
      id,
      body: "old",
      baseVersion: 0,
      actor: "owner",
      now: hosted.deps.now(),
    });
    await fillLimits(user.userId, 1);
    const headers = { Cookie: user.cookie, Origin: origin };
    const fresh = crypto.randomUUID();
    expect(
      (
        await hosted.app.request(`${origin}/api/notes/${fresh}`, {
          method: "PUT",
          headers,
          body: noteBody,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await hosted.app.request(`${origin}/api/notes/${id}`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ body: "updated", version: 1 }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await hosted.app.request(`${origin}/api/tokens`, {
          method: "POST",
          headers,
          body: endpoints[4][2],
        })
      ).status,
    ).toBe(403);
    const liveTokens = await hosted.deps.notes.listTokens(user.userId);
    const firstToken = liveTokens.find((t) => t.name === "filler");
    if (!firstToken) throw new Error("Missing token");
    await hosted.deps.notes.revokeToken(user.userId, firstToken.id, hosted.deps.now());
    expect(
      (
        await hosted.app.request(`${origin}/api/tokens`, {
          method: "POST",
          headers,
          body: endpoints[4][2],
        })
      ).status,
    ).toBe(200);
    const mcp = await hosted.app.request(`${origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.writeToken}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_note", arguments: { body: "new" } },
      }),
    });
    expect(await mcp.json()).toMatchObject({
      result: { isError: true, content: [{ text: "note_limit" }] },
    });
    await fillLimits(hosted.userId, 0);
    await hosted.deps.notes.addBytes(hosted.userId, FILE_CAP_BYTES);
    for (const [method, path, body] of [endpoints[0], endpoints[2], endpoints[4]]) {
      expect(
        (
          await hosted.app.request(
            origin + (path.startsWith("/api/notes/") ? `/api/notes/${crypto.randomUUID()}` : path),
            {
              method,
              headers: { Cookie: hosted.cookie, Origin: origin },
              body,
            },
          )
        ).status,
      ).toBeLessThan(300);
    }
    const self = await testApp();
    expect(await (await self.app.request(`${origin}/api/auth/me`)).json()).toEqual({
      signedIn: false,
      hasOwner: true,
      hosted: false,
    });
    const paid = await addUser(self.deps);
    await env.DB.prepare("UPDATE users SET status = 'lapsed', bytes_used = ? WHERE id = ?")
      .bind(FILE_CAP_BYTES, paid.userId)
      .run();
    await fillLimits(paid.userId, 0);
    for (const [method, path, body] of [endpoints[0], endpoints[2], endpoints[4]]) {
      expect(
        (
          await self.app.request(origin + path, {
            method,
            headers: { Cookie: paid.cookie, Origin: origin },
            body,
          })
        ).status,
      ).toBeLessThan(300);
    }
  });
});
