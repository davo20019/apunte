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
  getCachedPinned,
  setCachedList,
  setCachedNote,
  setCachedPinned,
} from "../../src/web/cache.js";

const note = (id: string, locked: string | null = null): Note => ({
  id,
  userId: "owner",
  title: id,
  body: id,
  locked,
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
  it("keeps the pinned list apart from the main list, without locked previews", async () => {
    const summary: NoteSummary = {
      id: "pin",
      title: "Pin",
      path: null,
      updatedAt: 1,
      updatedBy: "owner",
      snippet: "leak",
      preview: "leak",
      locked: true,
      pinnedAt: 5,
    };
    await setCachedPinned([summary]);
    expect(await getCachedPinned()).toEqual([{ ...summary, snippet: "", preview: "" }]);
    expect(await getCachedList()).toBeNull();
    await clearCache();
    expect(await getCachedPinned()).toBeNull();
  });

  it("clears the cached list, notes, and note index", async () => {
    await setCachedList([
      {
        id: "one",
        title: "One",
        path: null,
        updatedAt: 1,
        updatedBy: "owner",
        snippet: "text",
        locked: false,
      },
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
      {
        id: "one",
        title: "One",
        path: null,
        updatedAt: 1,
        updatedBy: "owner",
        snippet: "text",
        locked: false,
      },
    ];
    await setCachedList(list);
    expect(await getCachedList()).toEqual(list);
  });

  it("keeps card previews, but never a locked note's", async () => {
    const base = { path: null, updatedAt: 1, updatedBy: "owner" };
    await setCachedList([
      { ...base, id: "a", title: "A", snippet: "Milk", preview: "- [ ] Milk", locked: false },
      { ...base, id: "b", title: "B", snippet: "x", preview: "secret", locked: true },
    ]);
    const cached = await getCachedList();
    expect(cached?.[0]?.preview).toBe("- [ ] Milk");
    expect(cached?.[1]).toMatchObject({ snippet: "", preview: "" });
  });

  it("stores envelope-only for locked notes and drops stale plain cached notes on list refresh", async () => {
    const env =
      '{"v":1,"kid":"kid-12345678","iv":"AAAAAAAAAAAAAAAA","ct":"AAAAAAAAAAAAAAAAAAAAAA=="}';
    // Even if a caller passes decrypted body on a locked note, cache strips it to title-only.
    await setCachedNote({ ...note("sec", env), title: "Bank", body: "# Bank\nsecret pin 1234" });
    const stored = await getCachedNote("sec");
    expect(stored?.body).toBe("Bank");
    expect(stored?.locked).toBe(env);

    // A previously plain cached note is dropped when list refresh reports it as locked.
    await setCachedNote({ ...note("newly-locked"), body: "old plaintext" });
    await setCachedList([
      {
        id: "newly-locked",
        title: "Newly locked",
        path: null,
        updatedAt: 2,
        updatedBy: "owner",
        snippet: "should be stripped",
        locked: true,
      },
      {
        id: "sec",
        title: "Bank",
        path: null,
        updatedAt: 2,
        updatedBy: "owner",
        snippet: "",
        locked: true,
      },
    ]);
    expect(await getCachedNote("newly-locked")).toBeNull();
    expect(await getCachedNote("sec")).not.toBeNull();
    const cachedList = await getCachedList();
    expect(cachedList?.[0]?.snippet).toBe("");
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
