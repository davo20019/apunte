import { del, get, set } from "idb-keyval";
import type { Note, NoteSummary } from "../server/types.js";

const listKey = "apunte:list";
const pinnedKey = "apunte:pinned";
const foldersKey = "apunte:folders";
const indexKey = "apunte:notes";
const noteKey = (id: string) => `apunte:note:${id}`;
// Serialize mutations so simultaneous saves cannot lose index entries.
let mutations: Promise<void> = Promise.resolve();

function mutate(operation: () => Promise<void>): Promise<void> {
  mutations = mutations.then(operation).catch(() => {});
  return mutations;
}

export async function getCachedList(): Promise<NoteSummary[] | null> {
  try {
    return (await get<NoteSummary[]>(listKey)) ?? null;
  } catch {
    return null;
  }
}

/** The pinned notes of All notes, kept like the list. */
export async function getCachedPinned(): Promise<NoteSummary[] | null> {
  try {
    return (await get<NoteSummary[]>(pinnedKey)) ?? null;
  } catch {
    return null;
  }
}

export function setCachedPinned(n: NoteSummary[]): Promise<void> {
  return setCachedList(n, pinnedKey);
}

export async function setCachedList(n: NoteSummary[], key = listKey): Promise<void> {
  try {
    const sanitized = n.map((s) =>
      s.locked && (s.snippet || s.preview) ? { ...s, snippet: "", preview: "" } : s,
    );
    await set(key, sanitized);
    const lockedIds = new Set(sanitized.filter((s) => s.locked).map((s) => s.id));
    if (lockedIds.size > 0) {
      await mutate(async () => {
        const ids = (await get<string[]>(indexKey)) ?? [];
        const kept: string[] = [];
        let changed = false;
        for (const id of ids) {
          if (lockedIds.has(id)) {
            const cached = await get<Note>(noteKey(id));
            if (cached && cached.locked === null) {
              await del(noteKey(id));
              changed = true;
              continue;
            }
          }
          kept.push(id);
        }
        if (changed) await set(indexKey, kept);
      });
    }
  } catch {
    // Storage is optional.
  }
}

export async function getCachedFolders(): Promise<{ path: string; count: number }[] | null> {
  try {
    return (await get<{ path: string; count: number }[]>(foldersKey)) ?? null;
  } catch {
    return null;
  }
}

export async function setCachedFolders(f: { path: string; count: number }[]): Promise<void> {
  try {
    await set(foldersKey, f);
  } catch {
    // Storage is optional.
  }
}

export async function getCachedNote(id: string): Promise<Note | null> {
  try {
    await mutations;
    return (await get<Note>(noteKey(id))) ?? null;
  } catch {
    return null;
  }
}

export function setCachedNote(n: Note): Promise<void> {
  // Never store decrypted plaintext in IndexedDB for locked notes: keep title-only body + envelope.
  const entry = n.locked !== null ? { ...n, body: n.title } : n;
  return mutate(async () => {
    const ids = ((await get<string[]>(indexKey)) ?? []).filter((id) => id !== entry.id);
    ids.push(entry.id);
    await set(noteKey(entry.id), entry);
    const evicted = ids.splice(0, Math.max(0, ids.length - 50));
    for (const id of evicted) await del(noteKey(id));
    await set(indexKey, ids);
  });
}

export function dropCachedNote(id: string): Promise<void> {
  return mutate(async () => {
    await del(noteKey(id));
    const ids = ((await get<string[]>(indexKey)) ?? []).filter((entry) => entry !== id);
    await set(indexKey, ids);
  });
}

export function clearCache(): Promise<void> {
  return mutate(async () => {
    const ids = (await get<string[]>(indexKey)) ?? [];
    for (const id of ids) await del(noteKey(id));
    await del(indexKey);
    await del(listKey);
    await del(pinnedKey);
    await del(foldersKey);
  });
}
