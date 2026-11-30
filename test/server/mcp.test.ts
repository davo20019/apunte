import type { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Principal } from "../../src/server/types.js";
import { testApp } from "./helpers.js";
import { envelope, newKid, storeWraps } from "./lock-fixtures.js";

const URL_MCP = "https://apunte.example/mcp";

type App = Hono<{ Variables: { principal: Principal } }>;

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
}

interface RpcResponse<T> {
  result?: T;
  error?: { code: number; message: string };
}

let nextId = 1;

async function rpc<T>(
  app: App,
  token: string,
  method: string,
  params: unknown = {},
): Promise<RpcResponse<T>> {
  const res = await app.request(URL_MCP, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as RpcResponse<T>;
}

async function call(
  app: App,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<RpcResponse<ToolResult>> {
  return rpc<ToolResult>(app, token, "tools/call", { name, arguments: args });
}

function parse<T>(res: RpcResponse<ToolResult>): T {
  expect(res.error).toBeUndefined();
  expect(res.result?.isError).toBeFalsy();
  return JSON.parse(res.result?.content[0]?.text ?? "") as T;
}

async function toolNames(app: App, token: string): Promise<string[]> {
  const res = await rpc<{ tools: { name: string }[] }>(app, token, "tools/list");
  return (res.result?.tools ?? []).map((t) => t.name).sort();
}

const listBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const mcpHeaders = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};

describe("MCP endpoint", () => {
  it("rejects a request with no bearer token", async () => {
    const { app } = await testApp();
    const res = await app.request(URL_MCP, { method: "POST", headers: mcpHeaders, body: listBody });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("rejects a session cookie without a bearer token", async () => {
    const { app, cookie } = await testApp();
    const res = await app.request(URL_MCP, {
      method: "POST",
      headers: { ...mcpHeaders, Cookie: cookie, Origin: "https://apunte.example" },
      body: listBody,
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("rejects an invalid or revoked bearer token", async () => {
    const { app, deps, userId, writeToken, writeTokenId } = await testApp();
    const bad = await app.request(URL_MCP, {
      method: "POST",
      headers: { ...mcpHeaders, Authorization: "Bearer apt_nope" },
      body: listBody,
    });
    expect(bad.status).toBe(401);

    await deps.notes.revokeToken(userId, writeTokenId, deps.now());
    const revoked = await app.request(URL_MCP, {
      method: "POST",
      headers: { ...mcpHeaders, Authorization: `Bearer ${writeToken}` },
      body: listBody,
    });
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({ error: "unauthorized" });
  });

  it("answers initialize without a session id", async () => {
    const { app, readToken } = await testApp();
    const res = await rpc<{ serverInfo: { name: string } }>(app, readToken, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    expect(res.result?.serverInfo.name).toBe("apunte");
  });

  it("lists five tools for a write token and two for a read token", async () => {
    const { app, readToken, writeToken } = await testApp();
    expect(await toolNames(app, writeToken)).toEqual([
      "append_to_note",
      "create_note",
      "get_note",
      "search_notes",
      "update_note",
    ]);
    expect(await toolNames(app, readToken)).toEqual(["get_note", "search_notes"]);
  });

  it("round-trips create_note and get_note, recording the token as author", async () => {
    const { app, deps, userId, readToken, writeToken, writeTokenId } = await testApp();
    const created = parse<{ id: string; version: number; title: string }>(
      await call(app, writeToken, "create_note", { body: "Groceries\n\nmilk" }),
    );
    expect(created.version).toBe(1);
    expect(created.title).toBe("Groceries");

    const got = parse<{ id: string; title: string; body: string; version: number }>(
      await call(app, readToken, "get_note", { id: created.id }),
    );
    expect(got).toMatchObject({
      id: created.id,
      title: "Groceries",
      body: "Groceries\n\nmilk",
      version: 1,
      locked: false,
    });

    const stored = await deps.notes.getNote(userId, created.id);
    expect(stored?.updatedBy).toBe(writeTokenId);
  });

  it("returns an error result for a missing note", async () => {
    const { app, readToken } = await testApp();
    const res = await call(app, readToken, "get_note", { id: "nope" });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content[0]?.text).toBe("Note not found");
  });

  it("update_note with a stale version reports the conflict and changes nothing", async () => {
    const { app, deps, userId, writeToken } = await testApp();
    const created = parse<{ id: string }>(
      await call(app, writeToken, "create_note", { body: "one" }),
    );
    const updated = parse<{ version: number }>(
      await call(app, writeToken, "update_note", { id: created.id, body: "two", version: 1 }),
    );
    expect(updated.version).toBe(2);

    const stale = await call(app, writeToken, "update_note", {
      id: created.id,
      body: "three",
      version: 1,
    });
    expect(stale.result?.isError).toBe(true);
    expect(JSON.parse(stale.result?.content[0]?.text ?? "")).toEqual({
      error: "conflict",
      currentBody: "two",
      currentVersion: 2,
    });

    const stored = await deps.notes.getNote(userId, created.id);
    expect(stored?.body).toBe("two");
    expect(stored?.version).toBe(2);
  });

  it("update_note on a nonexistent note reports not found and creates nothing", async () => {
    const { app, deps, userId, writeToken } = await testApp();
    const id = crypto.randomUUID();
    const res = await call(app, writeToken, "update_note", { id, body: "ghost", version: 1 });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content[0]?.text).toBe("Note not found");
    expect(await deps.notes.getNote(userId, id)).toBeNull();
  });

  it("append_to_note appends after a blank line", async () => {
    const { app, deps, userId, writeToken, writeTokenId } = await testApp();
    const created = parse<{ id: string }>(
      await call(app, writeToken, "create_note", { body: "Log" }),
    );
    const appended = parse<{ id: string; version: number; title: string }>(
      await call(app, writeToken, "append_to_note", { id: created.id, text: "entry" }),
    );
    expect(appended).toEqual({ id: created.id, version: 2, title: "Log" });

    const stored = await deps.notes.getNote(userId, created.id);
    expect(stored?.body).toBe("Log\n\nentry");
    expect(stored?.updatedBy).toBe(writeTokenId);
  });

  it("rejects a body over 2 MB", async () => {
    const { app, deps, userId, writeToken } = await testApp();
    const res = await call(app, writeToken, "create_note", {
      body: "a".repeat(2 * 1024 * 1024 + 1),
    });
    expect(res.result?.isError).toBe(true);
    const { notes } = await deps.notes.listNotes(userId, { limit: 50 });
    expect(notes).toHaveLength(0);
  });

  it("a read token calling create_note gets an error and creates nothing", async () => {
    const { app, deps, userId, readToken } = await testApp();
    const res = await call(app, readToken, "create_note", { body: "sneaky" });
    expect(res.error !== undefined || res.result?.isError === true).toBe(true);
    const { notes } = await deps.notes.listNotes(userId, { limit: 50 });
    expect(notes).toHaveLength(0);
  });

  it("search_notes finds notes and tolerates a bare double quote", async () => {
    const { app, readToken, writeToken } = await testApp();
    const created = parse<{ id: string }>(
      await call(app, writeToken, "create_note", { body: "Sourdough starter\n\nfeed daily" }),
    );
    const found = parse<{ notes: { id: string }[]; nextCursor: string | null }>(
      await call(app, readToken, "search_notes", { query: "sourdough" }),
    );
    expect(found.notes.map((n) => n.id)).toEqual([created.id]);
    // Card previews are for the web app's list, not agents.
    expect(found.notes[0]).not.toHaveProperty("preview");
    const listed = parse<{ notes: object[] }>(
      await call(app, readToken, "search_notes", { query: "" }),
    );
    expect(listed.notes[0]).not.toHaveProperty("preview");

    const quoted = parse<{ notes: unknown[] }>(
      await call(app, readToken, "search_notes", { query: '"' }),
    );
    expect(Array.isArray(quoted.notes)).toBe(true);
  });
  it("search_notes takes a folder, and create_note and update_note set one", async () => {
    const { app, deps, userId, readToken, writeToken } = await testApp();
    const inWork = parse<{ id: string }>(
      await call(app, writeToken, "create_note", {
        body: "Plan\n\nbeets",
        folder: " Work/ Ideas/",
      }),
    );
    const loose = parse<{ id: string }>(
      await call(app, writeToken, "create_note", { body: "Loose\n\nbeets" }),
    );
    expect((await deps.notes.getNote(userId, inWork.id))?.path).toBe("Work/Ideas");
    expect((await deps.notes.getNote(userId, loose.id))?.path).toBeNull();

    const listed = parse<{ notes: { id: string; path: string | null }[] }>(
      await call(app, readToken, "search_notes", { query: "", folder: "Work" }),
    );
    expect(listed.notes.map((n) => [n.id, n.path])).toEqual([[inWork.id, "Work/Ideas"]]);
    const searched = parse<{ notes: { id: string }[] }>(
      await call(app, readToken, "search_notes", { query: "beets", folder: "Work/Ideas" }),
    );
    expect(searched.notes.map((n) => n.id)).toEqual([inWork.id]);
    const everywhere = parse<{ notes: { id: string }[] }>(
      await call(app, readToken, "search_notes", { query: "beets" }),
    );
    expect(everywhere.notes).toHaveLength(2);

    const got = parse<{ folder: string | null; version: number }>(
      await call(app, readToken, "get_note", { id: inWork.id }),
    );
    expect(got.folder).toBe("Work/Ideas");

    // Leaving folder out keeps it; a string moves it; null clears it.
    parse(
      await call(app, writeToken, "update_note", { id: inWork.id, body: "Plan\n\nv2", version: 1 }),
    );
    expect((await deps.notes.getNote(userId, inWork.id))?.path).toBe("Work/Ideas");
    parse(
      await call(app, writeToken, "update_note", {
        id: inWork.id,
        body: "Plan",
        version: 2,
        folder: "Home",
      }),
    );
    expect((await deps.notes.getNote(userId, inWork.id))?.path).toBe("Home");
    parse(
      await call(app, writeToken, "update_note", {
        id: inWork.id,
        body: "Plan",
        version: 3,
        folder: null,
      }),
    );
    expect((await deps.notes.getNote(userId, inWork.id))?.path).toBeNull();

    const bad = await call(app, writeToken, "create_note", { body: "x", folder: "../up" });
    expect(bad.result?.isError).toBe(true);
    expect(bad.result?.content[0]?.text).toBe("invalid_path");
    const badSearch = await call(app, readToken, "search_notes", { query: "", folder: ".." });
    expect(badSearch.result?.isError).toBe(true);
    expect(await deps.notes.countNotes(userId)).toBe(2);
  });
});

describe("MCP and locked notes", () => {
  async function lockedApp() {
    const t = await testApp();
    const kid = newKid();
    await t.deps.notes.setupLock(t.userId, storeWraps(t.userId, kid, t.deps.now()));
    const id = "00000000-0000-4000-8000-0000000000b7";
    const env = envelope(kid);
    const res = await t.deps.notes.saveNote(t.userId, {
      id,
      body: "Bank login",
      title: "Bank login",
      locked: env,
      baseVersion: 0,
      actor: "owner",
      path: "Money",
      now: t.deps.now(),
    });
    expect(res.ok).toBe(true);
    return { ...t, id, env };
  }

  it("get_note returns the title and no body or ciphertext", async () => {
    const { app, id, env, readToken } = await lockedApp();
    const res = await call(app, readToken, "get_note", { id });
    const text = res.result?.content[0]?.text ?? "";
    expect(text).not.toContain(JSON.parse(env).ct);
    const got = parse<Record<string, unknown>>(res);
    expect(got).toEqual({
      id,
      title: "Bank login",
      folder: "Money",
      version: 1,
      updatedAt: expect.any(Number),
      locked: true,
    });
  });

  it("search_notes marks it locked with no snippet", async () => {
    const { app, id, readToken } = await lockedApp();
    for (const query of ["", "Bank"]) {
      const found = parse<{ notes: { id: string; locked: boolean; snippet: string }[] }>(
        await call(app, readToken, "search_notes", { query }),
      );
      expect(found.notes.map((n) => [n.id, n.locked, n.snippet])).toEqual([[id, true, ""]]);
    }
  });

  it("update_note and append_to_note refuse a locked note and change nothing", async () => {
    const { app, deps, userId, id, writeToken } = await lockedApp();
    const before = await deps.notes.getNote(userId, id);
    for (const version of [1, 2]) {
      const res = await call(app, writeToken, "update_note", { id, body: "# Agent", version });
      expect(res.result?.isError).toBe(true);
      expect(res.result?.content[0]?.text).toBe("Note is locked");
    }
    const appended = await call(app, writeToken, "append_to_note", { id, text: "more" });
    expect(appended.result?.isError).toBe(true);
    expect(appended.result?.content[0]?.text).toBe("Note is locked");
    expect(await deps.notes.getNote(userId, id)).toEqual(before);
    // Agents can still create new, plain notes.
    const created = await call(app, writeToken, "create_note", { body: "# New" });
    expect(created.result?.isError).toBeFalsy();
  });
});
