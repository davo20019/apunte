import "fake-indexeddb/auto";
import { IDBDatabase } from "fake-indexeddb";
import { clear, keys } from "idb-keyval";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Note, NoteSummary } from "../../src/server/types.js";
import {
  clearCache,
  dropCachedNote,
  getCachedList,
  getCachedNote,
  setCachedList,
  setCachedNote,
} from "../../src/web/cache.js";

const note = (id: string): Note => ({
  id,
  userId: "owner",
  title: id,
  body: id,
  version: 1,
  path: null,
  source: null,
  sourceRef: null,
  updatedBy: "owner",
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
});

beforeEach(async () => {
  await clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("cache", () => {
  it("clears the cached list, notes, and note index", async () => {
    await setCachedList([
      { id: "one", title: "One", path: null, updatedAt: 1, updatedBy: "owner", snippet: "text" },
    ]);
    await Promise.all([setCachedNote(note("one")), setCachedNote(note("two"))]);
    expect(await getCachedList()).not.toBeNull();
    expect(await getCachedNote("one")).toEqual(note("one"));
    await clearCache();
    expect(await getCachedList()).toBeNull();
    expect(await getCachedNote("one")).toBeNull();
    expect(await getCachedNote("two")).toBeNull();
    expect(await keys()).toEqual([]);
  });

  it("round-trips the list", async () => {
    expect(await getCachedList()).toBeNull();
    const list: NoteSummary[] = [
      { id: "one", title: "One", path: null, updatedAt: 1, updatedBy: "owner", snippet: "text" },
    ];
    await setCachedList(list);
    expect(await getCachedList()).toEqual(list);
  });

  it("keeps the most recent 50 of 51 notes", async () => {
    await Promise.all(Array.from({ length: 51 }, (_, i) => setCachedNote(note(String(i)))));
    expect(await getCachedNote("0")).toBeNull();
    for (let i = 1; i < 51; i++) expect(await getCachedNote(String(i))).toEqual(note(String(i)));
    expect((await keys()).filter((key) => String(key).startsWith("apunte:note:"))).toHaveLength(50);
  });

  it("refreshes the eviction order when a note is set again", async () => {
    for (let i = 0; i < 50; i++) await setCachedNote(note(String(i)));
    await setCachedNote(note("0"));
    await setCachedNote(note("50"));
    expect(await getCachedNote("0")).toEqual(note("0"));
    expect(await getCachedNote("1")).toBeNull();
  });

  it("drops a note and its index entry", async () => {
    await setCachedNote(note("one"));
    await dropCachedNote("one");
    expect(await getCachedNote("one")).toBeNull();
    for (let i = 0; i < 50; i++) await setCachedNote(note(String(i)));
    expect(await getCachedNote("0")).toEqual(note("0"));
  });

  it("treats throwing IndexedDB as a cache miss for every operation", async () => {
    vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
    expect(await getCachedList()).toBeNull();
    expect(await getCachedNote("one")).toBeNull();
    await expect(setCachedList([])).resolves.toBeUndefined();
    await expect(setCachedNote(note("one"))).resolves.toBeUndefined();
    await expect(dropCachedNote("one")).resolves.toBeUndefined();
  });
});
