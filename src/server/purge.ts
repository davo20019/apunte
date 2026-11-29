import { TRASH_MS } from "../shared/trash.js";
import type { NoteStore } from "./store/note-store.js";

// How many notes one run erases at most; a larger backlog drains over the next runs.
export const PURGE_BATCH = 500;

/** Erases notes deleted more than 30 days ago. Runs from the cron trigger in both modes. */
export function purgeTrash(notes: NoteStore, now: number, limit = PURGE_BATCH): Promise<number> {
  return notes.purgeTrash(now - TRASH_MS, limit);
}
