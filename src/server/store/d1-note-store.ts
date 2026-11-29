import { plainText } from "../../shared/plain.js";
import { deriveTitle, makeSnippet } from "../title.js";
import type {
  Note,
  NoteSummary,
  Passkey,
  SaveNoteInput,
  SaveResult,
  Scope,
  TokenInfo,
  TrashedNote,
  User,
} from "../types.js";
import { toFtsQuery } from "./fts.js";
import type { NoteStore } from "./note-store.js";

export interface UserRow {
  id: string;
  email: string | null;
  plan: User["plan"];
  status: User["status"];
  paid_until: number | null;
  billing_customer_id: string | null;
  billing_sub_id: string | null;
  bytes_used: number;
  lapsed_at: number | null;
  created_at: number;
}

export function rowToUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    plan: row.plan,
    status: row.status,
    paidUntil: row.paid_until,
    billingCustomerId: row.billing_customer_id,
    billingSubId: row.billing_sub_id,
    bytesUsed: row.bytes_used,
    lapsedAt: row.lapsed_at,
    createdAt: row.created_at,
  };
}

interface PasskeyRow {
  id: string;
  user_id: string;
  public_key: Uint8Array | ArrayBuffer | number[];
  counter: number;
  name: string;
  created_at: number;
}

interface TokenRow {
  id: string;
  user_id: string;
  name: string;
  hash: string;
  scope: Scope;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

function toUint8Array(raw: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw);
}

function rowToPasskey(row: PasskeyRow): Passkey {
  return {
    id: row.id,
    userId: row.user_id,
    publicKey: toUint8Array(row.public_key),
    counter: row.counter,
    name: row.name,
    createdAt: row.created_at,
  };
}

function rowToTokenInfo(row: TokenRow): TokenInfo {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

interface NoteRow {
  id: string;
  user_id: string;
  title: string;
  body: string;
  path: string | null;
  source: string | null;
  source_ref: string | null;
  version: number;
  updated_by: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface SearchRow extends NoteRow {
  fts_snippet: string | null;
}

function rowToNote(row: NoteRow): Note {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    body: row.body,
    path: row.path,
    source: row.source,
    sourceRef: row.source_ref,
    version: row.version,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function rowToSummary(row: NoteRow, snippet?: string | null): NoteSummary {
  const cleanSnippet =
    snippet && snippet.trim().length > 0 ? plainText(snippet).slice(0, 120) : makeSnippet(row.body);
  return {
    id: row.id,
    title: row.title,
    path: row.path,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    snippet: cleanSnippet,
  };
}

function encodeBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(token: string): string | null {
  try {
    const padded =
      token.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (token.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function encodeListCursor(updatedAt: number, id: string): string {
  return encodeBase64Url(`${updatedAt}:${id}`);
}

function decodeListCursor(cursor: string): { updatedAt: number; id: string } | null {
  const decoded = decodeBase64Url(cursor);
  if (!decoded) return null;
  const idx = decoded.indexOf(":");
  if (idx === -1) return null;
  const updatedAt = Number(decoded.slice(0, idx));
  const id = decoded.slice(idx + 1);
  if (!Number.isFinite(updatedAt) || id.length === 0) return null;
  return { updatedAt, id };
}

function encodeSearchCursor(offset: number): string {
  return encodeBase64Url(`offset:${offset}`);
}

function decodeSearchCursor(cursor: string): number {
  const decoded = decodeBase64Url(cursor);
  if (!decoded?.startsWith("offset:")) return 0;
  const n = Number(decoded.slice("offset:".length));
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

// What a save reports when this user has no note under the id: a version-0
// placeholder that carries nothing from any stored note.
function absentNote(userId: string, input: SaveNoteInput): Note {
  return {
    id: input.id,
    userId,
    title: "Untitled",
    body: "",
    path: null,
    source: null,
    sourceRef: null,
    version: 0,
    updatedBy: "owner",
    createdAt: input.now,
    updatedAt: input.now,
    deletedAt: null,
  };
}

export class D1NoteStore implements NoteStore {
  constructor(private readonly db: D1Database) {}

  async ensureOwner(now: number, email?: string, onlyIfMissing = false): Promise<string> {
    const existing = await this.getOwnerId();
    if (existing) {
      if (onlyIfMissing) throw new Error("owner_exists");
      return existing;
    }
    const id = crypto.randomUUID();
    const normalized = email === undefined ? null : email.trim().toLowerCase();
    // One statement, so two first-time callers cannot both create an owner.
    const result = await this.db
      .prepare(
        `INSERT INTO users (id, created_at, email, plan, status)
         SELECT ?, ?, ?, 'owner', 'active'
         WHERE NOT EXISTS (SELECT 1 FROM users WHERE plan = 'owner')`,
      )
      .bind(id, now, normalized)
      .run();
    if (onlyIfMissing && result.meta.changes !== 1) throw new Error("owner_exists");
    return (await this.getOwnerId()) ?? id;
  }

  async getOwnerId(): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT id FROM users WHERE plan = 'owner' ORDER BY created_at ASC, id ASC LIMIT 1")
      .first<{ id: string }>();
    return row ? row.id : null;
  }

  async getUser(userId: string): Promise<User | null> {
    const row = await this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .bind(userId)
      .first<UserRow>();
    return row ? rowToUser(row) : null;
  }

  async addBytes(userId: string, delta: number): Promise<number> {
    const row = await this.db
      .prepare(
        "UPDATE users SET bytes_used = MAX(0, bytes_used + ?) WHERE id = ? RETURNING bytes_used",
      )
      .bind(delta, userId)
      .first<{ bytes_used: number }>();
    return row ? row.bytes_used : 0;
  }

  async countNotes(userId: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM notes WHERE user_id = ? AND deleted_at IS NULL")
      .bind(userId)
      .first<{ n: number }>();
    return row ? row.n : 0;
  }

  async listNotes(
    userId: string,
    opts: { q?: string; cursor?: string; limit: number; folder?: string },
  ): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
    const limit = Math.max(1, opts.limit);
    const ftsQuery = opts.q ? toFtsQuery(opts.q) : null;
    // The folder itself, or anything under "folder/". A plain prefix compare, so "%" and "_"
    // in a folder name mean nothing special, and it is case-sensitive like the folders are.
    const folder = opts.folder;
    const inFolder = (col: string) =>
      folder === undefined ? "" : ` AND (${col} = ? OR substr(${col}, 1, length(?)) = ?)`;
    const folderArgs = folder === undefined ? [] : [folder, `${folder}/`, `${folder}/`];

    if (ftsQuery) {
      const offset = opts.cursor ? decodeSearchCursor(opts.cursor) : 0;
      try {
        const { results } = await this.db
          .prepare(
            `SELECT n.*, snippet(notes_fts, 1, '', '', '…', 24) AS fts_snippet
             FROM notes_fts
             JOIN notes n ON n.rowid = notes_fts.rowid
             WHERE notes_fts MATCH ? AND n.user_id = ? AND n.deleted_at IS NULL${inFolder("n.path")}
             ORDER BY bm25(notes_fts) ASC, n.updated_at DESC, n.id DESC
             LIMIT ? OFFSET ?`,
          )
          .bind(ftsQuery, userId, ...folderArgs, limit + 1, offset)
          .all<SearchRow>();

        const hasMore = results.length > limit;
        const page = hasMore ? results.slice(0, limit) : results;
        return {
          notes: page.map((r) => rowToSummary(r, r.fts_snippet)),
          nextCursor: hasMore ? encodeSearchCursor(offset + limit) : null,
        };
      } catch {
        return { notes: [], nextCursor: null };
      }
    }

    const decoded = opts.cursor ? decodeListCursor(opts.cursor) : null;
    const stmt = decoded
      ? this.db
          .prepare(
            `SELECT * FROM notes
             WHERE user_id = ? AND deleted_at IS NULL${inFolder("path")}
               AND (updated_at < ? OR (updated_at = ? AND id < ?))
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`,
          )
          .bind(userId, ...folderArgs, decoded.updatedAt, decoded.updatedAt, decoded.id, limit + 1)
      : this.db
          .prepare(
            `SELECT * FROM notes
             WHERE user_id = ? AND deleted_at IS NULL${inFolder("path")}
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`,
          )
          .bind(userId, ...folderArgs, limit + 1);

    const { results } = await stmt.all<NoteRow>();
    const hasMore = results.length > limit;
    const page = hasMore ? results.slice(0, limit) : results;
    const last = page[page.length - 1];
    return {
      notes: page.map((r) => rowToSummary(r)),
      nextCursor: hasMore && last ? encodeListCursor(last.updated_at, last.id) : null,
    };
  }

  async listFolders(userId: string): Promise<{ path: string; count: number }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT path, COUNT(*) AS count FROM notes
         WHERE user_id = ? AND deleted_at IS NULL AND path IS NOT NULL AND path != ''
         GROUP BY path`,
      )
      .bind(userId)
      .all<{ path: string; count: number }>();
    return results.map((r) => ({ path: r.path, count: r.count }));
  }

  async getNote(userId: string, id: string): Promise<Note | null> {
    const row = await this.db
      .prepare("SELECT * FROM notes WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(id, userId)
      .first<NoteRow>();
    return row ? rowToNote(row) : null;
  }

  async getNoteAny(userId: string, id: string): Promise<Note | null> {
    const row = await this.db
      .prepare("SELECT * FROM notes WHERE id = ? AND user_id = ?")
      .bind(id, userId)
      .first<NoteRow>();
    return row ? rowToNote(row) : null;
  }

  async saveNote(userId: string, input: SaveNoteInput): Promise<SaveResult> {
    const title = deriveTitle(input.body);
    const createdAt = input.createdAt ?? input.now;
    const updatedAt = input.updatedAt ?? input.now;

    if (input.force) {
      const existing = await this.getNoteAny(userId, input.id);
      if (!existing) {
        // The id may belong to someone else: never overwrite, never throw.
        await this.db
          .prepare(
            `INSERT OR IGNORE INTO notes (id, user_id, title, body, path, source, source_ref, version, updated_by, created_at, updated_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
          )
          .bind(
            input.id,
            userId,
            title,
            input.body,
            input.path ?? null,
            input.source ?? null,
            input.sourceRef ?? null,
            input.actor,
            createdAt,
            updatedAt,
          )
          .run();
      } else {
        await this.db
          .prepare(
            `UPDATE notes
             SET title = ?,
                 body = ?,
                 path = ?,
                 source = ?,
                 source_ref = ?,
                 version = version + 1,
                 updated_by = ?,
                 created_at = ?,
                 updated_at = ?,
                 deleted_at = NULL
             WHERE id = ? AND user_id = ?`,
          )
          .bind(
            title,
            input.body,
            input.path !== undefined ? input.path : existing.path,
            input.source !== undefined ? input.source : existing.source,
            input.sourceRef !== undefined ? input.sourceRef : existing.sourceRef,
            input.actor,
            input.createdAt ?? existing.createdAt,
            updatedAt,
            input.id,
            userId,
          )
          .run();
      }
      const saved = await this.getNoteAny(userId, input.id);
      if (!saved) return { ok: false, conflict: absentNote(userId, input) };
      return { ok: true, note: saved };
    }

    if (input.baseVersion === 0) {
      const inserted = await this.db
        .prepare(
          `INSERT OR IGNORE INTO notes (id, user_id, title, body, path, source, source_ref, version, updated_by, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)
           RETURNING *`,
        )
        .bind(
          input.id,
          userId,
          title,
          input.body,
          input.path ?? null,
          input.source ?? null,
          input.sourceRef ?? null,
          input.actor,
          createdAt,
          updatedAt,
        )
        .first<NoteRow>();

      if (inserted) {
        return { ok: true, note: rowToNote(inserted) };
      }

      // An id taken by another user answers like a note that is not there.
      const conflict = await this.getNoteAny(userId, input.id);
      return { ok: false, conflict: conflict ?? absentNote(userId, input) };
    }

    const hasPath = input.path !== undefined ? 1 : 0;
    const hasSource = input.source !== undefined ? 1 : 0;
    const hasSourceRef = input.sourceRef !== undefined ? 1 : 0;
    const hasCreatedAt = input.createdAt !== undefined ? 1 : 0;

    const updated = await this.db
      .prepare(
        `UPDATE notes
         SET title = ?,
             body = ?,
             path = CASE WHEN ? = 1 THEN ? ELSE path END,
             source = CASE WHEN ? = 1 THEN ? ELSE source END,
             source_ref = CASE WHEN ? = 1 THEN ? ELSE source_ref END,
             created_at = CASE WHEN ? = 1 THEN ? ELSE created_at END,
             version = version + 1,
             updated_by = ?,
             updated_at = ?
         WHERE id = ? AND user_id = ? AND version = ? AND deleted_at IS NULL
         RETURNING *`,
      )
      .bind(
        title,
        input.body,
        hasPath,
        input.path ?? null,
        hasSource,
        input.source ?? null,
        hasSourceRef,
        input.sourceRef ?? null,
        hasCreatedAt,
        input.createdAt ?? createdAt,
        input.actor,
        updatedAt,
        input.id,
        userId,
        input.baseVersion,
      )
      .first<NoteRow>();

    if (updated) {
      return { ok: true, note: rowToNote(updated) };
    }

    const conflict = await this.getNoteAny(userId, input.id);
    return { ok: false, conflict: conflict ?? absentNote(userId, input) };
  }

  async deleteNote(userId: string, id: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        "UPDATE notes SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
      )
      .bind(now, id, userId)
      .run();
    return res.meta.changes > 0;
  }

  async listTrash(
    userId: string,
    opts: { since: number; cursor?: string; limit: number },
  ): Promise<{ notes: TrashedNote[]; nextCursor: string | null }> {
    const limit = Math.max(1, opts.limit);
    const decoded = opts.cursor ? decodeListCursor(opts.cursor) : null;
    const stmt = decoded
      ? this.db
          .prepare(
            `SELECT * FROM notes
             WHERE user_id = ? AND deleted_at > ?
               AND (deleted_at < ? OR (deleted_at = ? AND id < ?))
             ORDER BY deleted_at DESC, id DESC
             LIMIT ?`,
          )
          .bind(userId, opts.since, decoded.updatedAt, decoded.updatedAt, decoded.id, limit + 1)
      : this.db
          .prepare(
            `SELECT * FROM notes
             WHERE user_id = ? AND deleted_at > ?
             ORDER BY deleted_at DESC, id DESC
             LIMIT ?`,
          )
          .bind(userId, opts.since, limit + 1);
    const { results } = await stmt.all<NoteRow & { deleted_at: number }>();
    const hasMore = results.length > limit;
    const page = hasMore ? results.slice(0, limit) : results;
    const last = page[page.length - 1];
    return {
      notes: page.map((r) => ({ ...rowToSummary(r), deletedAt: r.deleted_at })),
      nextCursor: hasMore && last ? encodeListCursor(last.deleted_at, last.id) : null,
    };
  }

  async countTrash(userId: string, since: number): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM notes WHERE user_id = ? AND deleted_at > ?")
      .bind(userId, since)
      .first<{ n: number }>();
    return row ? row.n : 0;
  }

  async getTrashedNote(userId: string, id: string, since: number): Promise<Note | null> {
    const row = await this.db
      .prepare("SELECT * FROM notes WHERE id = ? AND user_id = ? AND deleted_at > ?")
      .bind(id, userId, since)
      .first<NoteRow>();
    return row ? rowToNote(row) : null;
  }

  async restoreNote(userId: string, id: string, since: number): Promise<Note | null> {
    const row = await this.db
      .prepare(
        `UPDATE notes SET deleted_at = NULL, version = version + 1
         WHERE id = ? AND user_id = ? AND deleted_at > ?
         RETURNING *`,
      )
      .bind(id, userId, since)
      .first<NoteRow>();
    return row ? rowToNote(row) : null;
  }

  async purgeTrash(before: number, limit: number): Promise<number> {
    // The delete trigger takes each note out of the search index too. Counted from RETURNING,
    // since the reported changes include the trigger's writes.
    const { results } = await this.db
      .prepare(
        `DELETE FROM notes WHERE rowid IN (
           SELECT rowid FROM notes WHERE deleted_at IS NOT NULL AND deleted_at <= ? LIMIT ?
         ) RETURNING id`,
      )
      .bind(before, Math.max(1, limit))
      .all<{ id: string }>();
    return results.length;
  }

  async eraseTrashedNote(userId: string, id: string): Promise<boolean> {
    const { results } = await this.db
      .prepare(
        "DELETE FROM notes WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL RETURNING id",
      )
      .bind(id, userId)
      .all<{ id: string }>();
    return results.length > 0;
  }

  async eraseTrash(userId: string, limit: number): Promise<number> {
    const { results } = await this.db
      .prepare(
        `DELETE FROM notes WHERE rowid IN (
           SELECT rowid FROM notes WHERE user_id = ? AND deleted_at IS NOT NULL LIMIT ?
         ) RETURNING id`,
      )
      .bind(userId, Math.max(1, limit))
      .all<{ id: string }>();
    return results.length;
  }

  async findBySourceRef(userId: string, source: string, sourceRef: string): Promise<Note | null> {
    const row = await this.db
      .prepare(
        "SELECT * FROM notes WHERE user_id = ? AND source = ? AND source_ref = ? AND deleted_at IS NULL LIMIT 1",
      )
      .bind(userId, source, sourceRef)
      .first<NoteRow>();
    return row ? rowToNote(row) : null;
  }

  async allNotes(
    userId: string,
    cursor: string | null,
    limit: number,
  ): Promise<{ notes: Note[]; nextCursor: string | null }> {
    const pageLimit = Math.max(1, limit);
    const decoded = cursor ? decodeListCursor(cursor) : null;
    const stmt = decoded
      ? this.db
          .prepare(
            `SELECT * FROM notes
             WHERE user_id = ? AND deleted_at IS NULL
               AND (updated_at < ? OR (updated_at = ? AND id < ?))
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`,
          )
          .bind(userId, decoded.updatedAt, decoded.updatedAt, decoded.id, pageLimit + 1)
      : this.db
          .prepare(
            `SELECT * FROM notes
             WHERE user_id = ? AND deleted_at IS NULL
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`,
          )
          .bind(userId, pageLimit + 1);

    const { results } = await stmt.all<NoteRow>();
    const hasMore = results.length > pageLimit;
    const page = hasMore ? results.slice(0, pageLimit) : results;
    const last = page[page.length - 1];
    return {
      notes: page.map(rowToNote),
      nextCursor: hasMore && last ? encodeListCursor(last.updated_at, last.id) : null,
    };
  }

  async addPasskey(p: Passkey): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO passkeys (id, user_id, public_key, counter, name, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(p.id, p.userId, p.publicKey, p.counter, p.name, p.createdAt)
      .run();
  }

  async addPasskeyBelowLimit(p: Passkey, limit: number): Promise<boolean> {
    const result = await this.db
      .prepare(
        `INSERT INTO passkeys (id, user_id, public_key, counter, name, created_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM passkeys WHERE user_id = ?) < ?`,
      )
      .bind(p.id, p.userId, p.publicKey, p.counter, p.name, p.createdAt, p.userId, limit)
      .run();
    return result.meta.changes === 1;
  }

  async getPasskey(id: string): Promise<Passkey | null> {
    const row = await this.db
      .prepare("SELECT * FROM passkeys WHERE id = ?")
      .bind(id)
      .first<PasskeyRow>();
    return row ? rowToPasskey(row) : null;
  }

  async listPasskeys(userId: string): Promise<Passkey[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at ASC")
      .bind(userId)
      .all<PasskeyRow>();
    return results.map(rowToPasskey);
  }

  async setPasskeyCounter(id: string, counter: number): Promise<void> {
    await this.db
      .prepare("UPDATE passkeys SET counter = MAX(counter, ?) WHERE id = ?")
      .bind(counter, id)
      .run();
  }

  async deletePasskey(userId: string, id: string): Promise<boolean> {
    const row = await this.db
      .prepare("DELETE FROM passkeys WHERE id = ? AND user_id = ? RETURNING id")
      .bind(id, userId)
      .first<{ id: string }>();
    return row !== null;
  }

  async putChallenge(id: string, challenge: string, expiresAt: number): Promise<void> {
    await this.db
      .prepare("INSERT INTO challenges (id, challenge, expires_at) VALUES (?, ?, ?)")
      .bind(id, challenge, expiresAt)
      .run();
  }

  async takeChallenge(id: string, now: number): Promise<string | null> {
    const row = await this.db
      .prepare("DELETE FROM challenges WHERE id = ? RETURNING challenge, expires_at")
      .bind(id)
      .first<{ challenge: string; expires_at: number }>();
    await this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now).run();
    if (!row || row.expires_at <= now) return null;
    return row.challenge;
  }

  async createSession(id: string, userId: string, expiresAt: number): Promise<void> {
    await this.db
      .prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)")
      .bind(id, userId, expiresAt)
      .run();
  }

  async getSession(id: string, now: number): Promise<{ userId: string } | null> {
    const row = await this.db
      .prepare("SELECT user_id, expires_at FROM sessions WHERE id = ?")
      .bind(id)
      .first<{ user_id: string; expires_at: number }>();
    if (!row || row.expires_at <= now) return null;
    return { userId: row.user_id };
  }

  async deleteSession(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
  }

  async deleteSessions(userId: string): Promise<void> {
    await this.db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
  }

  async createToken(t: {
    id: string;
    userId: string;
    name: string;
    hash: string;
    scope: Scope;
    now: number;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO tokens (id, user_id, name, hash, scope, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .bind(t.id, t.userId, t.name, t.hash, t.scope, t.now)
      .run();
  }

  async listTokens(userId: string): Promise<TokenInfo[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM tokens WHERE user_id = ? ORDER BY created_at DESC")
      .bind(userId)
      .all<TokenRow>();
    return results.map(rowToTokenInfo);
  }

  async findTokenByHash(hash: string): Promise<(TokenInfo & { userId: string }) | null> {
    const row = await this.db
      .prepare("SELECT * FROM tokens WHERE hash = ?")
      .bind(hash)
      .first<TokenRow>();
    if (!row) return null;
    return { ...rowToTokenInfo(row), userId: row.user_id };
  }

  async touchToken(id: string, now: number): Promise<void> {
    await this.db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(now, id).run();
  }

  async revokeToken(userId: string, id: string, now: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        "UPDATE tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL RETURNING id",
      )
      .bind(now, id, userId)
      .first<{ id: string }>();
    return row !== null;
  }
}
