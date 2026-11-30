import { Hono } from "hono";
import { normalizeFolder } from "../../shared/folder.js";
import { validateEnvelopeJson } from "../../shared/lock.js";
import { validateLockedTitle } from "../../shared/title.js";
import { TRASH_MS } from "../../shared/trash.js";
import { isMetered, NOTE_LIMIT, requireWritable } from "../account.js";
import { requireAuth, requireSession, requireWrite } from "../auth/principal.js";
import type { Deps, Principal, SaveNoteInput } from "../types.js";

const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const LIST_PAGE_SIZE = 50;
const PINNED_LIMIT = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function notesRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();

  app.use("*", requireAuth(deps));

  app.get("/", async (c) => {
    const principal = c.get("principal");
    const q = c.req.query("q") || undefined;
    const cursor = c.req.query("cursor") || undefined;
    const folder = normalizeFolder(c.req.query("folder") ?? "");
    if (folder === undefined) return c.json({ error: "invalid_path" }, 400);
    // pinned=1: the pinned notes, in one list. pinned=0: every other note, page by page.
    // Left out (and in a search), pinning makes no difference.
    const pinnedParam = c.req.query("pinned");
    const pinned = q
      ? undefined
      : pinnedParam === "1"
        ? "only"
        : pinnedParam === "0"
          ? "exclude"
          : undefined;
    const result = await deps.notes.listNotes(principal.userId, {
      q,
      cursor: pinned === "only" ? undefined : cursor,
      limit: pinned === "only" ? PINNED_LIMIT : LIST_PAGE_SIZE,
      folder: folder ?? undefined,
      preview: true,
      pinned,
    });
    return c.json(result);
  });

  app.get("/:id", async (c) => {
    const principal = c.get("principal");
    const id = c.req.param("id");
    const note = await deps.notes.getNote(principal.userId, id);
    if (!note) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json(note);
  });

  app.put("/:id", requireWritable(deps), requireWrite, async (c) => {
    const principal = c.get("principal");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return c.json({ error: "invalid_id" }, 400);
    }

    const clHeader = c.req.header("Content-Length");
    if (clHeader !== undefined) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > MAX_NOTE_BYTES * 2) {
        return c.json({ error: "too_large" }, 413);
      }
    }

    const MAX_JSON_BYTES = MAX_NOTE_BYTES + 512 * 1024;
    let raw: unknown;
    try {
      const stream = c.req.raw.body;
      if (!stream) return c.json({ error: "invalid_json" }, 400);
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > MAX_JSON_BYTES) {
            await reader.cancel();
            return c.json({ error: "too_large" }, 413);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const buf = new Uint8Array(total);
      let off = 0;
      for (const ch of chunks) {
        buf.set(ch, off);
        off += ch.byteLength;
      }
      raw = JSON.parse(new TextDecoder().decode(buf));
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    if (typeof raw !== "object" || raw === null) {
      return c.json({ error: "invalid_input" }, 400);
    }

    const data = raw as Record<string, unknown>;
    // Either a plain body or a locked envelope, never both.
    if (data.locked !== undefined && data.body !== undefined) {
      return c.json({ error: "invalid_input" }, 400);
    }
    if (data.locked !== undefined && data.unlock !== undefined) {
      return c.json({ error: "invalid_input" }, 400);
    }
    const lockedSave = data.locked !== undefined;
    if (lockedSave ? typeof data.locked !== "string" : typeof data.body !== "string") {
      return c.json({ error: lockedSave ? "invalid_envelope" : "invalid_body" }, 400);
    }
    if (data.unlock !== undefined && data.unlock !== true) {
      return c.json({ error: "invalid_input" }, 400);
    }
    if (typeof data.version !== "number" || !Number.isInteger(data.version) || data.version < 0) {
      return c.json({ error: "invalid_version" }, 400);
    }
    // Only the person, in the app, may lock or unlock a note.
    if ((lockedSave || data.unlock === true) && principal.kind !== "session") {
      return c.json({ error: "session_required" }, 403);
    }

    const actor = principal.kind === "session" ? "owner" : principal.tokenId;
    let input: SaveNoteInput;
    if (lockedSave) {
      const envelope = data.locked as string;
      const title = validateLockedTitle(data.title);
      if (title === null) return c.json({ error: "invalid_title" }, 400);
      const wraps = await deps.notes.listLockWraps(principal.userId);
      const activeKid = wraps[0]?.kid;
      if (activeKid === undefined) return c.json({ error: "lock_not_setup" }, 409);
      if (!validateEnvelopeJson(envelope, activeKid)) {
        // A well-formed envelope under an old key is stale, not malformed.
        if (validateEnvelopeJson(envelope)) return c.json({ error: "stale_kid" }, 409);
        return c.json({ error: "invalid_envelope" }, 400);
      }
      input = {
        id,
        body: title,
        title,
        locked: envelope,
        baseVersion: data.version,
        actor,
        now: deps.now(),
      };
    } else {
      const body = data.body as string;
      const byteLength = new TextEncoder().encode(body).byteLength;
      if (byteLength > MAX_NOTE_BYTES) {
        return c.json({ error: "too_large" }, 413);
      }
      input = { id, body, baseVersion: data.version, actor, now: deps.now() };
      if (data.unlock === true) {
        // An empty body cannot be the decrypted note: refuse it rather than wipe the note.
        if (body.trim() === "") {
          const existing = await deps.notes.getNoteAny(principal.userId, id);
          if (existing?.locked) return c.json({ error: "empty_unlock" }, 400);
        }
        input.unlock = true;
      }
    }

    // Import metadata: write tokens (the import scripts) and sessions (the in-app importer).
    if (principal.kind === "session" || principal.scope === "write") {
      if (data.path === null) {
        input.path = null;
      } else if (typeof data.path === "string") {
        const path = normalizeFolder(data.path);
        if (path === undefined) return c.json({ error: "invalid_path" }, 400);
        input.path = path;
      }
      if (data.source === null || typeof data.source === "string") {
        input.source = data.source;
      }
      if (data.sourceRef === null || typeof data.sourceRef === "string") {
        input.sourceRef = data.sourceRef;
      }
      if (typeof data.createdAt === "number" && Number.isFinite(data.createdAt)) {
        input.createdAt = data.createdAt;
      }
      if (typeof data.updatedAt === "number" && Number.isFinite(data.updatedAt)) {
        input.updatedAt = data.updatedAt;
      }
    }
    // Only a write token may overwrite an existing note.
    if (principal.kind === "token" && principal.scope === "write" && c.req.query("force") === "1") {
      input.force = true;
    }

    if (deps.hosted && isMetered((await deps.notes.getUser(principal.userId))?.plan)) {
      const existing = await deps.notes.getNote(principal.userId, id);
      if (!existing && (await deps.notes.countNotes(principal.userId)) >= NOTE_LIMIT) {
        return c.json({ error: "note_limit" }, 403);
      }
    }
    const result = await deps.notes.saveNote(principal.userId, input);
    if (!result.ok) {
      if (result.reason === "locked") return c.json({ error: "locked" }, 409);
      return c.json({ error: "conflict", note: result.conflict }, 409);
    }
    return c.json(result.note);
  });

  // Pins a note to the top of its lists, or unpins it: { pinned: boolean }. The person or a
  // write token; a locked note can be pinned too. The note's version and dates stay.
  app.put("/:id/pin", requireWritable(deps), requireWrite, async (c) => {
    const principal = c.get("principal");
    let data: unknown;
    try {
      data = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    const pinned = (data as { pinned?: unknown } | null)?.pinned;
    if (typeof pinned !== "boolean") return c.json({ error: "invalid_input" }, 400);
    const note = await deps.notes.setPinned(
      principal.userId,
      c.req.param("id"),
      pinned ? deps.now() : null,
    );
    if (!note) return c.json({ error: "not_found" }, 404);
    return c.json(note);
  });

  app.delete("/:id", requireWritable(deps), requireSession, async (c) => {
    const principal = c.get("principal");
    const id = c.req.param("id");
    await deps.notes.deleteNote(principal.userId, id, deps.now());
    return c.body(null, 204);
  });

  // Brings a note back from Recently deleted. Session only, like deleting.
  app.post("/:id/restore", requireWritable(deps), requireSession, async (c) => {
    const principal = c.get("principal");
    const id = c.req.param("id");
    const since = deps.now() - TRASH_MS;
    if (!(await deps.notes.getTrashedNote(principal.userId, id, since))) {
      return c.json({ error: "not_found" }, 404);
    }
    // Deleted notes do not count toward the limit, so bringing one back must fit under it.
    if (deps.hosted && isMetered((await deps.notes.getUser(principal.userId))?.plan)) {
      if ((await deps.notes.countNotes(principal.userId)) >= NOTE_LIMIT) {
        return c.json({ error: "note_limit" }, 403);
      }
    }
    const note = await deps.notes.restoreNote(principal.userId, id, since);
    if (!note) return c.json({ error: "not_found" }, 404);
    return c.json(note);
  });

  return app;
}

export function foldersRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  app.use("*", requireAuth(deps));
  app.get("/", async (c) => {
    const folders = await deps.notes.listFolders(c.get("principal").userId);
    return c.json({ folders });
  });
  return app;
}
