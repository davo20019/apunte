import type { NoteSummary } from "../server/types.js";

/** Pinned notes, newest pin first, as the server lists them. */
export function sortPinned(list: NoteSummary[]): NoteSummary[] {
  return [...list].sort(
    (a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
}

export interface Lists {
  pinned: NoteSummary[];
  notes: NoteSummary[];
}

/**
 * Puts a changed note where it now belongs: with the pinned notes, or among the rest by its
 * date (newest first, as the server pages them). It leaves both when it no longer fits, as
 * when moved out of the folder on screen. A note older than every one loaded waits for its
 * page when more are still to come.
 */
export function placeNote(
  lists: Lists,
  note: NoteSummary,
  opts: { fits: boolean; hasMore: boolean },
): Lists {
  const pinned = lists.pinned.filter((n) => n.id !== note.id);
  const notes = lists.notes.filter((n) => n.id !== note.id);
  if (!opts.fits) return { pinned, notes };
  if (note.pinnedAt) return { pinned: sortPinned([note, ...pinned]), notes };
  const at = notes.findIndex(
    (n) => n.updatedAt < note.updatedAt || (n.updatedAt === note.updatedAt && n.id < note.id),
  );
  if (at === -1) return { pinned, notes: opts.hasMore ? notes : [...notes, note] };
  return { pinned, notes: [...notes.slice(0, at), note, ...notes.slice(at)] };
}
