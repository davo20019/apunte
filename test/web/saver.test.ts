import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Note } from "../../src/server/types.js";
import { ApiError, type api } from "../../src/web/api.js";
import { loadDraft, saveDraft } from "../../src/web/drafts.js";
import { createSaver, resumeDrafts } from "../../src/web/saver.js";

const note = (body = "Title", version = 2, locked: string | null = null): Note => ({
  id: "note",
  userId: "owner",
  title: "Title",
  body,
  locked,
  version,
  path: null,
  source: null,
  sourceRef: null,
  updatedBy: "owner",
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
});

function setup(put = vi.fn<typeof api.put>().mockResolvedValue({ ok: true, note: note() })) {
  const onStatus = vi.fn();
  const onConflict = vi.fn();
  const saver = createSaver({
    id: "note",
    baseVersion: 1,
    put,
    newId: () => "copy",
    onStatus,
    onConflict,
  });
  return { saver, put, onStatus, onConflict };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("saver", () => {
  it("debounces five edits into the latest body", async () => {
    const { saver, put } = setup();
    for (const body of ["a", "b", "c", "d", "last"]) saver.edit(body);
    await vi.advanceTimersByTimeAsync(999);
    expect(put).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(put).toHaveBeenCalledExactlyOnceWith("note", "last", 1);
  });

  it("writes a draft immediately and clears it after saving", async () => {
    const { saver } = setup();
    saver.edit("local");
    expect(loadDraft("note")).toMatchObject({ body: "local", baseVersion: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(loadDraft("note")).toBeNull();
  });

  it("reports Saving then Saved", async () => {
    const { saver, onStatus } = setup();
    saver.edit("local");
    await saver.flush();
    expect(onStatus.mock.calls).toEqual([["Saving"], ["Saved"]]);
  });

  it("retains failed drafts and retries after 2000 ms", async () => {
    const { saver, put, onStatus } = setup();
    put.mockRejectedValueOnce(new Error("offline"));
    saver.edit("local");
    await saver.flush();
    expect(onStatus).toHaveBeenLastCalledWith("Not saved — retrying");
    expect(loadDraft("note")?.body).toBe("local");
    await vi.advanceTimersByTimeAsync(1999);
    expect(put).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(put).toHaveBeenCalledTimes(2);
    expect(loadDraft("note")).toBeNull();
  });

  it("sends a mid-request edit with the bumped version and flush waits for it", async () => {
    const { saver, put } = setup();
    let resolve!: (value: Awaited<ReturnType<typeof api.put>>) => void;
    put.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    saver.edit("first");
    const flushed = saver.flush();
    saver.edit("second");
    expect(put).toHaveBeenCalledTimes(1);
    resolve({ ok: true, note: note("first", 4) });
    await flushed;
    expect(put).toHaveBeenNthCalledWith(2, "note", "second", 4);
    expect(loadDraft("note")).toBeNull();
  });

  it("flush sends without waiting for debounce", async () => {
    const { saver, put } = setup();
    saver.edit("local");
    await saver.flush();
    expect(put).toHaveBeenCalledExactlyOnceWith("note", "local", 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("retains a draft on 413 too_large without automatic retries and reports onError", async () => {
    const put = vi
      .fn<typeof api.put>()
      .mockRejectedValue(new ApiError(413, { error: "too_large" }));
    const onStatus = vi.fn();
    const onError = vi.fn();
    const saver = createSaver({
      id: "note",
      baseVersion: 1,
      put,
      newId: () => "copy",
      onStatus,
      onConflict: vi.fn(),
      onError,
    });
    saver.edit("local");
    await saver.flush();
    await vi.advanceTimersByTimeAsync(100000);
    expect(put).toHaveBeenCalledTimes(1);
    expect(loadDraft("note")?.body).toBe("local");
    expect(onError).toHaveBeenCalledExactlyOnceWith("too_large");
    expect(onStatus).toHaveBeenLastCalledWith("");
  });

  it("stops on 402, keeps the draft and reports the plan ended once", async () => {
    const put = vi.fn<typeof api.put>().mockRejectedValue(new ApiError(402, { error: "lapsed" }));
    const onStatus = vi.fn();
    const onPlanEnded = vi.fn();
    const saver = createSaver({
      id: "note",
      baseVersion: 1,
      put,
      newId: () => "copy",
      onStatus,
      onConflict: vi.fn(),
      onPlanEnded,
    });
    saver.edit("local");
    await saver.flush();
    await vi.advanceTimersByTimeAsync(100000);
    expect(put).toHaveBeenCalledTimes(1);
    expect(onPlanEnded).toHaveBeenCalledTimes(1);
    expect(loadDraft("note")?.body).toBe("local");
    expect(vi.getTimerCount()).toBe(0);
    expect(onStatus).not.toHaveBeenCalledWith("Not saved — retrying");
    expect(onStatus).toHaveBeenLastCalledWith("");
  });

  it("reports note_limit through onError without retrying", async () => {
    const put = vi
      .fn<typeof api.put>()
      .mockRejectedValue(new ApiError(403, { error: "note_limit" }));
    const onStatus = vi.fn();
    const onError = vi.fn();
    const saver = createSaver({
      id: "note",
      baseVersion: 0,
      put,
      newId: () => "copy",
      onStatus,
      onConflict: vi.fn(),
      onError,
    });
    saver.edit("local");
    await saver.flush();
    await vi.advanceTimersByTimeAsync(100000);
    expect(put).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith("note_limit");
    expect(loadDraft("note")?.body).toBe("local");
    expect(onStatus).not.toHaveBeenCalledWith("Not saved — retrying");
  });

  it("keeps and retries the draft when creating a conflict copy fails", async () => {
    const { saver, put, onConflict } = setup();
    put.mockResolvedValueOnce({ ok: false, conflict: note() });
    put.mockRejectedValueOnce(new ApiError(413, null));
    saver.edit("local text");
    await saver.flush();
    expect(put).toHaveBeenNthCalledWith(2, "copy", "Title (conflict copy)\nlocal text", 0);
    expect(loadDraft("note")?.body).toBe("local text");
    expect(onConflict).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(put).toHaveBeenCalledTimes(3);
  });

  it("preserves newer edits during conflict handling", async () => {
    const { saver, put, onConflict } = setup();
    let resolve!: (value: Awaited<ReturnType<typeof api.put>>) => void;
    put.mockResolvedValueOnce({ ok: false, conflict: note("server", 7) });
    put.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    saver.edit("# Local\nkeep this");
    const flushed = saver.flush();
    await Promise.resolve();
    saver.edit("newer text");
    resolve({ ok: true, note: note() });
    await flushed;
    expect(put).toHaveBeenNthCalledWith(2, "copy", "Title (conflict copy)\nkeep this", 0);
    expect(put).toHaveBeenNthCalledWith(3, "note", "newer text", 7);
    expect(onConflict).toHaveBeenCalledOnce();
    expect(onConflict).toHaveBeenCalledWith(
      { id: "copy", title: "Title (conflict copy)" },
      note("server", 7),
      true,
    );
    expect(loadDraft("note")).toBeNull();
    expect(put).toHaveBeenCalledTimes(3);
  });

  it("waitIdle does not start a pending save", async () => {
    const { saver, put } = setup();
    saver.edit("local");
    await saver.waitIdle();
    expect(put).not.toHaveBeenCalled();
    await saver.flush();
    expect(put).toHaveBeenCalledOnce();
  });

  it.each(["conflict", "success", "failure"])(
    "waits for a disposed in-flight PUT and ignores its %s result",
    async (outcome) => {
      const { saver, put, onStatus, onConflict } = setup();
      let resolve!: (value: Awaited<ReturnType<typeof api.put>>) => void;
      let reject!: (error: Error) => void;
      put.mockImplementationOnce(
        () =>
          new Promise((done, fail) => {
            resolve = done;
            reject = fail;
          }),
      );
      saver.edit("local");
      const flushed = saver.flush();
      saver.dispose();
      const idle = vi.fn();
      const waiting = saver.waitIdle().then(idle);
      await Promise.resolve();
      expect(idle).not.toHaveBeenCalled();
      if (outcome === "failure") reject(new Error("offline"));
      else if (outcome === "conflict") resolve({ ok: false, conflict: note() });
      else resolve({ ok: true, note: note() });
      await waiting;
      await flushed;
      await vi.advanceTimersByTimeAsync(100000);
      expect(idle).toHaveBeenCalledOnce();
      expect(put).toHaveBeenCalledOnce();
      expect(onConflict).not.toHaveBeenCalled();
      expect(onStatus.mock.calls).toEqual([["Saving"]]);
      expect(loadDraft("note")?.body).toBe("local");
    },
  );

  it("ignores a conflict copy result after disposal", async () => {
    const { saver, put, onConflict, onStatus } = setup();
    let resolve!: (value: Awaited<ReturnType<typeof api.put>>) => void;
    put.mockResolvedValueOnce({ ok: false, conflict: note() });
    put.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    saver.edit("local");
    const flushed = saver.flush();
    await Promise.resolve();
    expect(put).toHaveBeenCalledTimes(2);
    saver.dispose();
    resolve({ ok: true, note: note() });
    await saver.waitIdle();
    await flushed;
    expect(onConflict).not.toHaveBeenCalled();
    expect(onStatus.mock.calls).toEqual([["Saving"]]);
    expect(loadDraft("note")?.body).toBe("local");
  });

  it("dispose cancels pending saves and retries", async () => {
    const { saver, put } = setup();
    saver.edit("local");
    saver.dispose();
    await vi.advanceTimersByTimeAsync(100000);
    await saver.flush();
    expect(put).not.toHaveBeenCalled();
    expect(loadDraft("note")?.body).toBe("local");
  });
});

describe("saver: moving to a folder", () => {
  it("sends the folder right away with the text on screen, once", async () => {
    const { saver, put } = setup();
    saver.move("Work/Ideas", "Title\nbody");
    expect(loadDraft("note")).toMatchObject({ body: "Title\nbody", path: "Work/Ideas" });
    await saver.waitIdle();
    expect(put).toHaveBeenCalledExactlyOnceWith("note", "Title\nbody", 1, "Work/Ideas");
    expect(loadDraft("note")).toBeNull();
    saver.edit("Title\nmore");
    await saver.flush();
    expect(put).toHaveBeenLastCalledWith("note", "Title\nmore", 2);
  });

  it("sends null to take a note out of its folder", async () => {
    const { saver, put } = setup();
    saver.move(null, "Title");
    await saver.waitIdle();
    expect(put).toHaveBeenCalledExactlyOnceWith("note", "Title", 1, null);
  });

  it("waits behind a save in flight and keeps a later edit", async () => {
    const { saver, put } = setup();
    let resolve!: (value: Awaited<ReturnType<typeof api.put>>) => void;
    put.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    saver.edit("first");
    const flushed = saver.flush();
    saver.move("Home", "first");
    saver.edit("first and more");
    expect(put).toHaveBeenCalledTimes(1);
    resolve({ ok: true, note: note("first", 4) });
    await flushed;
    expect(put).toHaveBeenNthCalledWith(2, "note", "first and more", 4, "Home");
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("keeps the move in the draft while offline and resumes it", async () => {
    const { saver, put } = setup();
    put.mockRejectedValueOnce(new Error("offline"));
    saver.move("Home", "Title");
    await saver.waitIdle();
    expect(loadDraft("note")).toMatchObject({ path: "Home" });
    saver.dispose();
    const resume = vi.fn<typeof api.put>().mockResolvedValue({ ok: true, note: note() });
    await resumeDrafts(resume, () => "copy");
    expect(resume).toHaveBeenCalledExactlyOnceWith("note", "Title", 1, "Home");
  });

  it("holds the folder of an empty new note until its first save", async () => {
    const put = vi.fn<typeof api.put>().mockResolvedValue({ ok: true, note: note("Hi", 1) });
    const saver = createSaver({
      id: "note",
      baseVersion: 0,
      path: "Work",
      put,
      newId: () => "copy",
      onStatus: vi.fn(),
      onConflict: vi.fn(),
    });
    saver.move("Home", "");
    await saver.flush();
    expect(put).not.toHaveBeenCalled();
    saver.edit("Hi");
    expect(loadDraft("note")).toMatchObject({ path: "Home" });
    await saver.flush();
    expect(put).toHaveBeenCalledExactlyOnceWith("note", "Hi", 0, "Home");
  });

  it("puts a conflict copy where the note was going", async () => {
    const { saver, put } = setup();
    put.mockResolvedValueOnce({ ok: false, conflict: { ...note(), path: "Old" } });
    saver.move("New", "Title\nmine");
    await saver.waitIdle();
    expect(put.mock.calls[1]?.[0]).toBe("copy");
    expect(put.mock.calls[1]?.[3]).toBe("New");
  });

  it("puts a conflict copy beside the note when nothing moved", async () => {
    const { saver, put } = setup();
    put.mockResolvedValueOnce({ ok: false, conflict: { ...note(), path: "Old" } });
    saver.edit("Title\nmine");
    await saver.flush();
    expect(put.mock.calls[1]?.[3]).toBe("Old");
  });
});

describe("resumeDrafts", () => {
  it("recovers a stored draft as a conflict copy preserving local text", async () => {
    saveDraft({ id: "note", body: "unique local text", baseVersion: 1, at: 1 });
    const { put, onConflict } = setup();
    put.mockResolvedValueOnce({ ok: false, conflict: note() });
    await resumeDrafts(put, () => "copy", onConflict);
    expect(put).toHaveBeenNthCalledWith(1, "note", "unique local text", 1);
    const body = put.mock.calls[1]?.[1];
    expect(body?.split("\n")[0]?.endsWith(" (conflict copy)")).toBe(true);
    expect(body).toContain("unique local text");
    expect(put.mock.calls[1]?.[2]).toBe(0);
    expect(loadDraft("note")).toBeNull();
    expect(onConflict).toHaveBeenCalledWith({ id: "copy", title: "Title (conflict copy)" }, note());
  });

  it("keeps failed drafts and continues recovering other drafts", async () => {
    saveDraft({ id: "note", body: "local", baseVersion: 1, at: 1 });
    saveDraft({ id: "other", body: "other", baseVersion: 1, at: 1 });
    const { put } = setup();
    put.mockRejectedValueOnce(new Error("offline"));
    await resumeDrafts(put, () => "copy");
    expect(loadDraft("note")).not.toBeNull();
    expect(loadDraft("other")).toBeNull();
  });

  it("drops stale drafts for notes in lockedIds without calling put", async () => {
    saveDraft({ id: "locked-note", body: "stale plain", baseVersion: 1, at: 1 });
    saveDraft({ id: "plain-note", body: "ok plain", baseVersion: 1, at: 1 });
    const { put } = setup();
    await resumeDrafts(put, () => "copy", undefined, null, new Set(["locked-note"]));
    expect(put).toHaveBeenCalledExactlyOnceWith("plain-note", "ok plain", 1);
    expect(loadDraft("locked-note")).toBeNull();
    expect(loadDraft("plain-note")).toBeNull();
  });

  it("drops stale drafts on 409 locked without creating a plaintext conflict copy", async () => {
    saveDraft({ id: "note", body: "stale plain", baseVersion: 1, at: 1 });
    const { put, onConflict } = setup();
    put.mockRejectedValueOnce(new ApiError(409, { error: "locked" }));
    await resumeDrafts(put, () => "copy", onConflict);
    expect(put).toHaveBeenCalledTimes(1);
    expect(loadDraft("note")).toBeNull();
    expect(onConflict).not.toHaveBeenCalled();
  });
});

describe("saver: locked notes (noPersist, stop codes, memory helpers)", () => {
  it("never writes to localStorage in noPersist mode and exposes memory state helpers", async () => {
    const put = vi.fn<typeof api.put>().mockRejectedValueOnce(new Error("offline"));
    const saver = createSaver({
      id: "locked-1",
      baseVersion: 2,
      path: "Vault",
      noPersist: true,
      put,
      newId: () => "copy-1",
      onStatus: vi.fn(),
      onConflict: vi.fn(),
    });
    expect(saver.isDirty()).toBe(false);
    expect(saver.getBaseVersion()).toBe(2);
    expect(saver.getPendingPath()).toBe("Vault");

    saver.edit("secret body");
    expect(localStorage.length).toBe(0);
    expect(saver.isDirty()).toBe(true);
    expect(saver.getBody()).toBe("secret body");

    await saver.flush();
    expect(localStorage.length).toBe(0);
    expect(saver.isDirty()).toBe(true);

    saver.clearMemory();
    expect(saver.isDirty()).toBe(false);
    expect(saver.getBody()).toBe("");
    expect(saver.getPendingPath()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops retrying on 409 locked and lock_required without creating a plaintext conflict copy", async () => {
    for (const err of [new ApiError(409, { error: "locked" }), new Error("lock_required")]) {
      const put = vi.fn<typeof api.put>().mockRejectedValue(err);
      const onError = vi.fn();
      const onConflict = vi.fn();
      const onStatus = vi.fn();
      const saver = createSaver({
        id: "note",
        baseVersion: 1,
        noPersist: true,
        put,
        newId: () => "copy",
        onStatus,
        onConflict,
        onError,
      });
      saver.edit("sensitive text");
      await saver.flush();
      await vi.advanceTimersByTimeAsync(100000);
      expect(put).toHaveBeenCalledTimes(1);
      expect(onConflict).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledOnce();
      expect(saver.isDirty()).toBe(true);
      expect(saver.getBody()).toBe("sensitive text");
      expect(localStorage.length).toBe(0);
    }
  });

  it("saves conflict copy via the custom encrypted put callback with copyId and zero localStorage writes", async () => {
    const serverLocked = note(
      "Title",
      5,
      '{"v":1,"kid":"k1","iv":"AAAAAAAAAAAAAAAA","ct":"AAAAAAAAAAAAAAAAAAAAAA=="}',
    );
    const seenIds: string[] = [];
    const put = vi.fn<typeof api.put>().mockImplementation(async (targetId, nextBody, version) => {
      seenIds.push(targetId);
      if (targetId === "note") return { ok: false, conflict: serverLocked };
      return {
        ok: true,
        note: { ...serverLocked, id: targetId, body: nextBody, version: version + 1 },
      };
    });
    const onConflict = vi.fn();
    const saver = createSaver({
      id: "note",
      baseVersion: 1,
      noPersist: true,
      encrypted: true,
      put,
      newId: () => "copy-encrypted-id",
      onStatus: vi.fn(),
      onConflict,
    });
    saver.edit("# Title\nlocal secret");
    await saver.flush();
    expect(seenIds).toEqual(["note", "copy-encrypted-id"]);
    expect(onConflict).toHaveBeenCalledWith(
      { id: "copy-encrypted-id", title: "Title (conflict copy)" },
      serverLocked,
      false,
    );
    expect(localStorage.length).toBe(0);
  });
});

describe("saver: a plain draft over a note locked elsewhere", () => {
  const ENVELOPE = '{"v":1,"kid":"k1","iv":"AAAAAAAAAAAAAAAA","ct":"AAAAAAAAAAAAAAAAAAAAAA=="}';

  for (const [label, server] of [
    ["locked", note("Title", 5, ENVELOPE)],
    ["locked and then deleted", { ...note("Title", 6, ENVELOPE), deletedAt: 3 }],
  ] as const) {
    it(`never uploads a plaintext conflict copy when the note is ${label}`, async () => {
      const put = vi
        .fn<typeof api.put>()
        .mockImplementation(async (targetId, nextBody, version) =>
          targetId === "note"
            ? { ok: false, conflict: server }
            : { ok: true, note: { ...note(nextBody, version + 1), id: targetId } },
        );
      const onError = vi.fn();
      const onConflict = vi.fn();
      const saver = createSaver({
        id: "note",
        baseVersion: 1,
        put,
        newId: () => "copy",
        onStatus: vi.fn(),
        onConflict,
        onError,
      });
      saver.edit("# Title\nplain secret");
      expect(loadDraft("note")).not.toBeNull();
      await saver.flush();
      expect(put).toHaveBeenCalledExactlyOnceWith("note", "# Title\nplain secret", 1);
      expect(onConflict).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledExactlyOnceWith("locked");
      // The text stays in memory only.
      expect(saver.isDirty()).toBe(true);
      expect(saver.getBody()).toBe("# Title\nplain secret");
      expect(loadDraft("note")).toBeNull();
      // Later edits neither send nor persist plaintext.
      saver.edit("# Title\nmore secret");
      await vi.advanceTimersByTimeAsync(100000);
      await saver.flush();
      expect(put).toHaveBeenCalledOnce();
      expect(loadDraft("note")).toBeNull();
      expect(saver.getBody()).toBe("# Title\nmore secret");
    });
  }
});
