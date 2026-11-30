import { describe, expect, it } from "vitest";
import type { NoteSummary } from "../../src/server/types.js";
import { placeNote, sortPinned } from "../../src/web/pins.js";

const note = (id: string, updatedAt: number, pinnedAt: number | null = null): NoteSummary => ({
  id,
  title: id,
  path: null,
  updatedAt,
  updatedBy: "owner",
  snippet: "",
  locked: false,
  pinnedAt,
});
const ids = (list: NoteSummary[]) => list.map((n) => n.id);

describe("pins", () => {
  it("orders pinned notes newest pin first, then by id like the server", () => {
    expect(ids(sortPinned([note("a", 1, 10), note("b", 1, 30), note("c", 1, 20)]))).toEqual([
      "b",
      "c",
      "a",
    ]);
    expect(ids(sortPinned([note("a", 1, 10), note("b", 1, 10)]))).toEqual(["b", "a"]);
  });

  it("moves a note up top when pinned, and back by its date when unpinned", () => {
    const lists = {
      pinned: [note("p", 1, 50)],
      notes: [note("x", 30), note("y", 20), note("z", 10)],
    };
    const pinned = placeNote(lists, note("y", 20, 60), { fits: true, hasMore: false });
    expect(ids(pinned.pinned)).toEqual(["y", "p"]);
    expect(ids(pinned.notes)).toEqual(["x", "z"]);

    const back = placeNote(pinned, note("y", 20), { fits: true, hasMore: false });
    expect(ids(back.pinned)).toEqual(["p"]);
    expect(ids(back.notes)).toEqual(["x", "y", "z"]);
  });

  it("puts a saved note first, and the same date ties by id", () => {
    const lists = { pinned: [], notes: [note("b", 20), note("a", 10)] };
    expect(ids(placeNote(lists, note("a", 99), { fits: true, hasMore: true }).notes)).toEqual([
      "a",
      "b",
    ]);
    expect(ids(placeNote(lists, note("c", 20), { fits: true, hasMore: false }).notes)).toEqual([
      "c",
      "b",
      "a",
    ]);
  });

  it("leaves an older note for its page, and drops one that left the folder", () => {
    const lists = { pinned: [note("p", 1, 5)], notes: [note("x", 30)] };
    expect(ids(placeNote(lists, note("old", 1), { fits: true, hasMore: true }).notes)).toEqual([
      "x",
    ]);
    expect(ids(placeNote(lists, note("old", 1), { fits: true, hasMore: false }).notes)).toEqual([
      "x",
      "old",
    ]);
    const gone = placeNote(lists, note("p", 1, 5), { fits: false, hasMore: false });
    expect(gone).toEqual({ pinned: [], notes: [note("x", 30)] });
  });
});
