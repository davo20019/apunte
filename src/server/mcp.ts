import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { Hono } from "hono";
import { z } from "zod";
import { normalizeFolder } from "../shared/folder.js";
import { isMetered, isWritable, NOTE_LIMIT } from "./account.js";
import { resolveBearer } from "./auth/principal.js";
import type { Deps, Note, Principal } from "./types.js";

type TokenPrincipal = Extract<Principal, { kind: "token" }>;

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const encoder = new TextEncoder();

function tooLarge(body: string): boolean {
  return encoder.encode(body).length > MAX_BODY_BYTES;
}

function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function saved(note: Note): CallToolResult {
  return ok({ id: note.id, version: note.version, title: note.title });
}

const TOO_LARGE = "Note body exceeds the 2 MB limit";
const BAD_FOLDER = "invalid_path";
const FOLDER_HELP =
  'A folder path like "Projects/Ideas" (segments split by "/"); empty or null means no folder.';
const NOT_FOUND = "Note not found";
const LOCKED = "Note is locked";

function buildServer(deps: Deps, principal: TokenPrincipal): McpServer {
  const server = new McpServer(
    { name: "apunte", version: "0.1.0" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const { userId, tokenId: actor } = principal;

  server.registerTool(
    "search_notes",
    {
      description:
        "Search the user's notes by full-text query; an empty query lists the most recently changed. Pass folder to look only in that folder and the folders below it. Returns up to 50 summaries (each with its folder as path) and a nextCursor for the next page.",
      inputSchema: {
        query: z.string(),
        cursor: z.string().optional(),
        folder: z.string().optional().describe('A folder path like "Projects/Ideas".'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, cursor, folder }) => {
      const inFolder = folder === undefined ? null : normalizeFolder(folder);
      if (inFolder === undefined) return fail(BAD_FOLDER);
      const { notes, nextCursor } = await deps.notes.listNotes(userId, {
        q: query,
        cursor,
        limit: 50,
        folder: inFolder ?? undefined,
      });
      return ok({ notes, nextCursor });
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Get one note's full Markdown body and its current version. A locked note (locked: true) is encrypted: only its title is returned, and it cannot be changed.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const note = await deps.notes.getNote(userId, id);
      if (!note) return fail(NOT_FOUND);
      // Never the body (which is the title) nor the ciphertext of a locked note.
      if (note.locked !== null) {
        return ok({
          id: note.id,
          title: note.title,
          folder: note.path,
          version: note.version,
          updatedAt: note.updatedAt,
          locked: true,
        });
      }
      return ok({
        id: note.id,
        title: note.title,
        body: note.body,
        folder: note.path,
        version: note.version,
        updatedAt: note.updatedAt,
        locked: false,
      });
    },
  );

  if (principal.scope !== "write") return server;

  server.registerTool(
    "create_note",
    {
      description:
        "Create a new note from a Markdown body. The title is the first line. Optionally put it in a folder.",
      inputSchema: {
        body: z.string(),
        folder: z.string().nullable().optional().describe(FOLDER_HELP),
      },
    },
    async ({ body, folder }) => {
      if (!(await isWritable(deps, userId))) return fail("plan_ended");
      if (tooLarge(body)) return fail(TOO_LARGE);
      const path = folder == null ? null : normalizeFolder(folder);
      if (path === undefined) return fail(BAD_FOLDER);
      if (
        deps.hosted &&
        isMetered((await deps.notes.getUser(userId))?.plan) &&
        (await deps.notes.countNotes(userId)) >= NOTE_LIMIT
      )
        return fail("note_limit");
      const res = await deps.notes.saveNote(userId, {
        id: crypto.randomUUID(),
        body,
        baseVersion: 0,
        actor,
        now: deps.now(),
        path,
      });
      if (!res.ok) return fail("Could not create note");
      return saved(res.note);
    },
  );

  server.registerTool(
    "update_note",
    {
      description:
        "Replace a note's body. Pass the version from get_note; a stale version returns a conflict with the current body and version. Pass folder to move the note (null for no folder); leave it out to keep its folder.",
      inputSchema: {
        id: z.string(),
        body: z.string(),
        version: z.number().int().min(1),
        folder: z.string().nullable().optional().describe(FOLDER_HELP),
      },
    },
    async ({ id, body, version, folder }) => {
      if (!(await isWritable(deps, userId))) return fail("plan_ended");
      if (tooLarge(body)) return fail(TOO_LARGE);
      const path =
        folder === undefined ? undefined : folder === null ? null : normalizeFolder(folder);
      if (folder != null && path === undefined) return fail(BAD_FOLDER);
      const res = await deps.notes.saveNote(userId, {
        id,
        body,
        baseVersion: version,
        actor,
        now: deps.now(),
        ...(path !== undefined ? { path } : {}),
      });
      if (res.ok) return saved(res.note);
      if (res.reason === "locked") return fail(LOCKED);
      // The store reports a missing note as a synthetic version-0 conflict.
      if (res.conflict.deletedAt !== null || res.conflict.version === 0) return fail(NOT_FOUND);
      return fail(
        JSON.stringify({
          error: "conflict",
          currentBody: res.conflict.body,
          currentVersion: res.conflict.version,
        }),
      );
    },
  );

  server.registerTool(
    "append_to_note",
    {
      description: "Append text to the end of a note, after a blank line.",
      inputSchema: { id: z.string(), text: z.string() },
    },
    async ({ id, text }) => {
      if (!(await isWritable(deps, userId))) return fail("plan_ended");
      let base = await deps.notes.getNote(userId, id);
      if (!base) return fail(NOT_FOUND);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (base.locked !== null) return fail(LOCKED);
        const body = `${base.body}\n\n${text}`;
        if (tooLarge(body)) return fail(TOO_LARGE);
        const res = await deps.notes.saveNote(userId, {
          id,
          body,
          baseVersion: base.version,
          actor,
          now: deps.now(),
        });
        if (res.ok) return saved(res.note);
        if (res.reason === "locked") return fail(LOCKED);
        if (res.conflict.deletedAt !== null) return fail(NOT_FOUND);
        base = res.conflict;
      }
      return fail("Note changed while appending; try again");
    },
  );

  return server;
}

export function mcpRoutes(deps: Deps): Hono {
  const app = new Hono();

  app.all("/", async (c) => {
    // Bearer only: a session cookie never authenticates here.
    const principal = await resolveBearer(c.req.header("Authorization") ?? "", deps);
    if (!principal) return c.json({ error: "unauthorized" }, 401);

    const server = buildServer(deps, principal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });

  return app;
}
