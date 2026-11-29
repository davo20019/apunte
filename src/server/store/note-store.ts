import type { Note, NoteSummary, SaveNoteInput, SaveResult } from "../types.js";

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
}
