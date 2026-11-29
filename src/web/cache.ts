import { del, get, set } from "idb-keyval";
import type { Note, NoteSummary } from "../server/types.js";

const listKey = "apunte:list";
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

export async function setCachedList(n: NoteSummary[]): Promise<void> {
  try {
    await set(listKey, n);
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
  return mutate(async () => {
    const ids = ((await get<string[]>(indexKey)) ?? []).filter((id) => id !== n.id);
    ids.push(n.id);
    await set(noteKey(n.id), n);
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
    await del(foldersKey);
  });
}
