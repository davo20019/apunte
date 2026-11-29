import type {
  Note,
  NoteSummary,
  Passkey,
  SaveNoteInput,
  SaveResult,
  Scope,
  TokenInfo,
} from "../types.js";

export interface NoteStore {
  ensureOwner(now: number): Promise<string>;
  getOwnerId(): Promise<string | null>;
  listNotes(
    userId: string,
    opts: { q?: string; cursor?: string; limit: number },
  ): Promise<{ notes: NoteSummary[]; nextCursor: string | null }>;
  getNote(userId: string, id: string): Promise<Note | null>;
  getNoteAny(userId: string, id: string): Promise<Note | null>;
  saveNote(userId: string, input: SaveNoteInput): Promise<SaveResult>;
  deleteNote(userId: string, id: string, now: number): Promise<boolean>;
  findBySourceRef(userId: string, source: string, sourceRef: string): Promise<Note | null>;
  allNotes(
    userId: string,
    cursor: string | null,
    limit: number,
  ): Promise<{ notes: Note[]; nextCursor: string | null }>;

  addPasskey(p: Passkey): Promise<void>;
  getPasskey(id: string): Promise<Passkey | null>;
  listPasskeys(userId: string): Promise<Passkey[]>;
  setPasskeyCounter(id: string, counter: number): Promise<void>;
  deletePasskey(userId: string, id: string): Promise<boolean>;

  putChallenge(id: string, challenge: string, expiresAt: number): Promise<void>;
  takeChallenge(id: string, now: number): Promise<string | null>;

  createSession(id: string, userId: string, expiresAt: number): Promise<void>;
  getSession(id: string, now: number): Promise<{ userId: string } | null>;
  deleteSession(id: string): Promise<void>;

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
