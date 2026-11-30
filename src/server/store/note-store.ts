import type { LockWrap } from "../../shared/lock.js";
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

export type AddPasskeyWrapResult =
  | { ok: true }
  | { ok: false; reason: "not_setup" | "kid_mismatch" | "invalid_credential" | "exists" };

export type ReplaceWrapResult = { ok: true } | { ok: false; reason: "not_setup" | "kid_mismatch" };

export interface NoteStore {
  // New owner rows get plan "owner", status "active"; email is stored trimmed and lowercased.
  // onlyIfMissing throws owner_exists if another setup has already created the owner.
  ensureOwner(now: number, email?: string, onlyIfMissing?: boolean): Promise<string>;
  getOwnerId(): Promise<string | null>;
  getUser(userId: string): Promise<User | null>;
  // Atomic; never below 0; returns the new total.
  addBytes(userId: string, delta: number): Promise<number>;
  // Live notes only.
  countNotes(userId: string): Promise<number>;
  listNotes(
    userId: string,
    // folder: that folder and every folder below it. preview: add each summary's card preview.
    // pinned (ignored by a search): "only" lists pinned notes, newest pin first, up to `limit`,
    // in one page; "exclude" leaves them out. Left out, every note is listed.
    opts: {
      q?: string;
      cursor?: string;
      limit: number;
      folder?: string;
      preview?: boolean;
      pinned?: "only" | "exclude";
    },
  ): Promise<{ notes: NoteSummary[]; nextCursor: string | null }>;
  // Each folder that holds live notes, with how many it holds directly.
  listFolders(userId: string): Promise<{ path: string; count: number }[]>;
  getNote(userId: string, id: string): Promise<Note | null>;
  getNoteAny(userId: string, id: string): Promise<Note | null>;
  saveNote(userId: string, input: SaveNoteInput): Promise<SaveResult>;
  // Pins a live note at `pinnedAt` (an existing pin keeps its time), or unpins it with null.
  // Version and dates stay. Null when the user has no such live note.
  setPinned(userId: string, id: string, pinnedAt: number | null): Promise<Note | null>;
  // Soft delete; pinned_at stays, so restoring brings the pin back.
  deleteNote(userId: string, id: string, now: number): Promise<boolean>;
  // Recently deleted: notes deleted after `since`, newest deleted first.
  listTrash(
    userId: string,
    opts: { since: number; cursor?: string; limit: number },
  ): Promise<{ notes: TrashedNote[]; nextCursor: string | null }>;
  countTrash(userId: string, since: number): Promise<number>;
  // A note deleted after `since`.
  getTrashedNote(userId: string, id: string, since: number): Promise<Note | null>;
  // Brings back a note deleted after `since`, with its version bumped; null when there is none.
  restoreNote(userId: string, id: string, since: number): Promise<Note | null>;
  // Erases up to `limit` notes, of any user, deleted at or before `before`. Returns how many.
  purgeTrash(before: number, limit: number): Promise<number>;
  // Erases one of the user's deleted notes, at any age; false when it is not in their trash.
  eraseTrashedNote(userId: string, id: string): Promise<boolean>;
  // Erases up to `limit` of the user's deleted notes, at any age. Returns how many.
  eraseTrash(userId: string, limit: number): Promise<number>;
  findBySourceRef(userId: string, source: string, sourceRef: string): Promise<Note | null>;
  allNotes(
    userId: string,
    cursor: string | null,
    limit: number,
  ): Promise<{ notes: Note[]; nextCursor: string | null }>;

  // Locked notes & wraps
  listLockWraps(userId: string): Promise<LockWrap[]>;
  /** Counts all locked notes for this user, including Recently deleted. */
  countLockedNotes(userId: string): Promise<number>;
  /** Atomically inserts all initial wraps only when the user has no wraps yet. False on race. */
  setupLock(userId: string, wraps: LockWrap[]): Promise<boolean>;
  /** Adds a passkey wrap for a credential owned by userId, matching the active kid. */
  addPasskeyWrap(userId: string, wrap: LockWrap): Promise<AddPasskeyWrapResult>;
  /** Atomically replaces the user's password or recovery wrap for the active kid. */
  replaceWrap(userId: string, wrap: LockWrap): Promise<ReplaceWrapResult>;
  /** Deletes a passkey wrap; refuses password/recovery wraps with "forbidden". */
  deletePasskeyWrap(userId: string, id: string): Promise<"deleted" | "not_found" | "forbidden">;
  /** Hard-deletes up to `limit` locked notes (live and trashed) for this user. */
  eraseLockedNotes(userId: string, limit: number): Promise<number>;
  /** Deletes all lock wraps for this user unless a locked note remains. True when none are left. */
  deleteAllLockWraps(userId: string): Promise<boolean>;
  /** Merges FTS5 segments so deleted plaintext tokens from newly locked notes are purged. */
  mergeNotesFts(): Promise<void>;

  addPasskey(p: Passkey): Promise<void>;
  // Atomic count check and insert, including the first-claim case (limit = 1).
  addPasskeyBelowLimit(p: Passkey, limit: number): Promise<boolean>;
  getPasskey(id: string): Promise<Passkey | null>;
  listPasskeys(userId: string): Promise<Passkey[]>;
  setPasskeyCounter(id: string, counter: number): Promise<void>;
  /** Atomically deletes the passkey and any matching passkey lock wrap. */
  deletePasskey(userId: string, id: string): Promise<boolean>;

  putChallenge(id: string, challenge: string, expiresAt: number): Promise<void>;
  takeChallenge(id: string, now: number): Promise<string | null>;

  createSession(id: string, userId: string, expiresAt: number): Promise<void>;
  getSession(id: string, now: number): Promise<{ userId: string } | null>;
  deleteSession(id: string): Promise<void>;
  deleteSessions(userId: string): Promise<void>;

  createToken(t: {
    id: string;
    userId: string;
    name: string;
    hash: string;
    scope: Scope;
    now: number;
  }): Promise<void>;
  listTokens(userId: string): Promise<TokenInfo[]>;
  findTokenByHash(hash: string): Promise<(TokenInfo & { userId: string }) | null>;
  touchToken(id: string, now: number): Promise<void>;
  revokeToken(userId: string, id: string, now: number): Promise<boolean>;
}
