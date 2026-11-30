import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Note } from "../../src/server/types.js";
import type { LockStateResponse } from "../../src/shared/lock.js";
import { ApiError, api, errorCode, errorText } from "../../src/web/api.js";
import { generateLockKey } from "../../src/web/lock-crypto.js";
import {
  clearEncryptedDirty,
  clearLocalPasskeyHint,
  clearLockSession,
  decryptNoteForSession,
  encryptNoteForSession,
  getActiveLockKey,
  getLocalPasskeyHint,
  hasEncryptedDirty,
  hasMatchingLocalPasskey,
  IDLE_LOCK_MS,
  initLockLifecycle,
  lockMeta,
  lockNow,
  lockUnlocked,
  lockVersion,
  pauseAutoLock,
  refreshLockState,
  registerBeforeLock,
  resetLockSessionForTests,
  resumeAutoLock,
  setLocalPasskeyHint,
  setUnlockedKey,
  stashEncryptedDirty,
  takeEncryptedDirty,
  touchLockActivity,
} from "../../src/web/lock-session.js";

const USER_ID = "user-1";
const NOTE_ID = "11111111-1111-4111-8111-111111111111";

class FakeBroadcastChannel {
  static instances = new Set<FakeBroadcastChannel>();
  readonly name: string;
  private listeners = new Set<(event: MessageEvent) => void>();
  closed = false;

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.add(this);
  }

  addEventListener(_type: string, fn: (event: MessageEvent) => void) {
    this.listeners.add(fn);
  }

  removeEventListener(_type: string, fn: (event: MessageEvent) => void) {
    this.listeners.delete(fn);
  }

  postMessage(data: unknown) {
    for (const peer of FakeBroadcastChannel.instances) {
      if (peer === this || peer.closed || peer.name !== this.name) continue;
      for (const fn of peer.listeners) {
        fn({ data } as MessageEvent);
      }
    }
  }

  close() {
    this.closed = true;
    FakeBroadcastChannel.instances.delete(this);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T12:00:00Z"));
  localStorage.clear();
  FakeBroadcastChannel.instances.clear();
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  resetLockSessionForTests();
});

afterEach(() => {
  resetLockSessionForTests();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("lock-session core state and crypto delegation", () => {
  it("encrypts and decrypts only while unlocked and respects overrideTitle", async () => {
    await expect(encryptNoteForSession("secret", NOTE_ID)).rejects.toThrow("lock_required");
    await expect(decryptNoteForSession("{}", NOTE_ID)).rejects.toThrow("lock_required");

    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);
    expect(lockUnlocked.value).toBe(true);
    expect(getActiveLockKey()).toEqual({ key, kid, userId: USER_ID });

    const { title, locked } = await encryptNoteForSession("# Secret Title\n\nBody text", NOTE_ID);
    expect(title).toBe("Secret Title");
    expect(await decryptNoteForSession(locked, NOTE_ID)).toBe("# Secret Title\n\nBody text");

    const custom = await encryptNoteForSession("# Raw Secret Key\nvalue", NOTE_ID, "  Safe Title ");
    expect(custom.title).toBe("Safe Title");

    await lockNow();
    expect(lockUnlocked.value).toBe(false);
    expect(getActiveLockKey()).toBeNull();
    await expect(decryptNoteForSession(locked, NOTE_ID)).rejects.toThrow("lock_required");
  });

  it("runs beforeLock hooks while LK is still active so dirty edits can be encrypted and stashed", async () => {
    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);
    const versionBefore = lockVersion.value;

    const unsub = registerBeforeLock(async () => {
      expect(getActiveLockKey()).not.toBeNull();
      const { title, locked } = await encryptNoteForSession("# Unsaved\nsecret", NOTE_ID);
      stashEncryptedDirty({ noteId: NOTE_ID, envelopeJson: locked, title, baseVersion: 3 });
    });
    // Failing hook must not block locking or other hooks.
    registerBeforeLock(() => {
      throw new Error("boom");
    });

    await lockNow();
    expect(lockUnlocked.value).toBe(false);
    expect(getActiveLockKey()).toBeNull();
    expect(lockVersion.value).toBe(versionBefore + 1);
    expect(hasEncryptedDirty(NOTE_ID)).toBe(true);

    const stashed = takeEncryptedDirty(NOTE_ID);
    expect(stashed).toMatchObject({ noteId: NOTE_ID, title: "Unsaved", baseVersion: 3 });
    expect(hasEncryptedDirty(NOTE_ID)).toBe(false);

    // Unlock and decrypt the stashed buffer.
    setUnlockedKey(key, kid, USER_ID);
    expect(stashed).not.toBeNull();
    if (stashed) {
      expect(await decryptNoteForSession(stashed.envelopeJson, NOTE_ID)).toBe("# Unsaved\nsecret");
    }

    unsub();
    stashEncryptedDirty({ noteId: "n2", envelopeJson: "{}", title: "T", baseVersion: 1 });
    clearEncryptedDirty("n2");
    expect(hasEncryptedDirty("n2")).toBe(false);
  });

  it("tracks local passkey hint and matches against lockMeta", () => {
    expect(getLocalPasskeyHint()).toBeNull();
    expect(hasMatchingLocalPasskey()).toBe(false);

    setLocalPasskeyHint("cred-1");
    expect(getLocalPasskeyHint()).toBe("cred-1");

    const meta: LockStateResponse = {
      userId: USER_ID,
      kid: "kid-12345678",
      lockedCount: 1,
      wraps: [
        {
          id: "w1",
          kid: "kid-12345678",
          kind: "passkey",
          credentialId: "cred-1",
          salt: "AAAAAAAAAAAAAAAAAAAAAA==",
          params: null,
          wrapped: "{}",
          createdAt: 1,
        },
      ],
    };
    lockMeta.value = meta;
    expect(hasMatchingLocalPasskey()).toBe(true);
    expect(hasMatchingLocalPasskey({ ...meta, wraps: [] })).toBe(false);

    clearLocalPasskeyHint();
    expect(getLocalPasskeyHint()).toBeNull();
    expect(hasMatchingLocalPasskey()).toBe(false);
  });
});

describe("lock-session timers, lifecycle events, and BroadcastChannel", () => {
  it("auto-locks after 5 minutes of idle time and extends on user activity", async () => {
    initLockLifecycle();
    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);

    await vi.advanceTimersByTimeAsync(IDLE_LOCK_MS - 10_000);
    expect(lockUnlocked.value).toBe(true);

    // User activity resets the 5-minute countdown.
    window.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(IDLE_LOCK_MS - 10_000);
    expect(lockUnlocked.value).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(lockUnlocked.value).toBe(false);
  });

  it("pauses auto-lock during long operations and extends on resume", async () => {
    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);

    pauseAutoLock();
    await vi.advanceTimersByTimeAsync(IDLE_LOCK_MS * 2);
    expect(lockUnlocked.value).toBe(true);

    resumeAutoLock();
    await vi.advanceTimersByTimeAsync(IDLE_LOCK_MS - 1000);
    expect(lockUnlocked.value).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(lockUnlocked.value).toBe(false);
  });

  it("locks on pagehide and checks wall-clock elapsed time on visibilitychange -> visible", async () => {
    initLockLifecycle();
    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);

    window.dispatchEvent(new Event("pagehide"));
    await Promise.resolve();
    expect(lockUnlocked.value).toBe(false);

    // Re-unlock and simulate tab suspended in background beyond IDLE_LOCK_MS.
    setUnlockedKey(key, kid, USER_ID);
    const now = Date.now();
    vi.setSystemTime(now + IDLE_LOCK_MS + 5000);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(lockUnlocked.value).toBe(false);

    // Re-unlock, advance less than IDLE_LOCK_MS, visibilitychange keeps unlocked and reschedules.
    setUnlockedKey(key, kid, USER_ID);
    touchLockActivity();
    vi.setSystemTime(Date.now() + 60_000);
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(lockUnlocked.value).toBe(true);
  });

  it("forgets the key synchronously on pagehide, stashing unsaved edits encrypted", async () => {
    initLockLifecycle();
    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);
    const versionBefore = lockVersion.value;
    let flushed = false;
    registerBeforeLock(async (ctx) => {
      // A normal lock may flush over the network; pagehide must not wait for that.
      if (!ctx.immediate) {
        await new Promise<void>(() => {});
        flushed = true;
      }
      const { title, locked } = await ctx.encrypt("# Unsaved\nsecret", NOTE_ID);
      stashEncryptedDirty({ noteId: NOTE_ID, envelopeJson: locked, title, baseVersion: 4 });
    });

    window.dispatchEvent(new Event("pagehide"));
    // No awaiting: a page frozen into the back/forward cache right now comes back locked.
    expect(lockUnlocked.value).toBe(false);
    expect(getActiveLockKey()).toBeNull();
    expect(lockVersion.value).toBe(versionBefore + 1);
    expect(flushed).toBe(false);

    // The edit, encrypted with the dropped key, is restored after unlocking again.
    await vi.waitFor(() => expect(hasEncryptedDirty(NOTE_ID)).toBe(true));
    const stashed = takeEncryptedDirty(NOTE_ID);
    expect(stashed).toMatchObject({ title: "Unsaved", baseVersion: 4 });
    setUnlockedKey(key, kid, USER_ID);
    expect(await decryptNoteForSession(stashed?.envelopeJson ?? "", NOTE_ID)).toBe(
      "# Unsaved\nsecret",
    );
  });

  it("broadcasts lock across sibling tabs via BroadcastChannel", async () => {
    initLockLifecycle();
    const sibling = new FakeBroadcastChannel("apunte:lock");
    const received: unknown[] = [];
    sibling.addEventListener("message", (e) => received.push(e.data));

    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);
    await lockNow({ broadcast: true });
    expect(received).toEqual([{ type: "lock" }]);

    // Receiving a broadcast from another tab locks this tab.
    setUnlockedKey(key, kid, USER_ID);
    expect(lockUnlocked.value).toBe(true);
    sibling.postMessage({ type: "lock" });
    await Promise.resolve();
    expect(lockUnlocked.value).toBe(false);

    // clearLockSession clears metadata, dirty stash, and optionally passkey hint.
    setLocalPasskeyHint("cred-xyz");
    stashEncryptedDirty({ noteId: NOTE_ID, envelopeJson: "{}", title: "T", baseVersion: 1 });
    await clearLockSession({ broadcast: true, clearHint: true });
    expect(lockMeta.value).toBeNull();
    expect(hasEncryptedDirty(NOTE_ID)).toBe(false);
    expect(getLocalPasskeyHint()).toBeNull();
    expect(received).toEqual([{ type: "lock" }, { type: "lock" }]);
    sibling.close();
  });

  it("locks immediately if refreshLockState observes a changed kid", async () => {
    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);

    vi.spyOn(api, "getLock").mockResolvedValueOnce({
      userId: USER_ID,
      kid,
      wraps: [],
      lockedCount: 0,
    });
    await refreshLockState();
    expect(lockUnlocked.value).toBe(true);

    vi.spyOn(api, "getLock").mockResolvedValueOnce({
      userId: USER_ID,
      kid: "new-kid-after-reset",
      wraps: [],
      lockedCount: 0,
    });
    await refreshLockState();
    expect(lockUnlocked.value).toBe(false);
    expect(lockMeta.value?.kid).toBe("new-kid-after-reset");
  });

  it("clears lock session on any 401 API response", async () => {
    const { key, kid } = await generateLockKey();
    setUnlockedKey(key, kid, USER_ID);
    lockMeta.value = { userId: USER_ID, kid, wraps: [], lockedCount: 1 };

    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
        ),
    );
    await expect(api.get(NOTE_ID)).rejects.toBeInstanceOf(ApiError);
    await Promise.resolve();
    expect(lockUnlocked.value).toBe(false);
    expect(lockMeta.value).toBeNull();
  });
});

describe("api lock endpoints and 409 discrimination", () => {
  const sampleNote: Note = {
    id: NOTE_ID,
    userId: USER_ID,
    title: "T",
    body: "T",
    locked: null,
    path: null,
    source: null,
    sourceRef: null,
    version: 2,
    updatedBy: "owner",
    createdAt: 1,
    updatedAt: 2,
    deletedAt: null,
  };

  it("distinguishes 409 conflict from 409 locked / stale_kid / lock_not_setup", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Standard conflict returns { ok: false, conflict }
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "conflict", note: sampleNote }), { status: 409 }),
    );
    const conflict = await api.put(NOTE_ID, "hello", 1);
    expect(conflict).toEqual({ ok: false, conflict: sampleNote });

    // 409 locked throws ApiError(409)
    for (const code of ["locked", "stale_kid", "lock_not_setup"]) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: code }), { status: 409 }),
      );
      await expect(api.put(NOTE_ID, "hello", 1)).rejects.toSatisfy(
        (err: unknown) => err instanceof ApiError && err.status === 409 && errorCode(err) === code,
      );
      expect(errorText(code, "")).not.toBe("");
    }
  });

  it("sends unlock: true on api.put and title+locked on api.putLocked", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => {
      return new Response(JSON.stringify(sampleNote), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await api.put(NOTE_ID, "plain", 2, null, { unlock: true });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      body: "plain",
      version: 2,
      path: null,
      unlock: true,
    });

    await api.putLocked(NOTE_ID, {
      title: "Secret",
      locked: '{"v":1}',
      version: 2,
      path: "Work",
    });
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string)).toEqual({
      title: "Secret",
      locked: '{"v":1}',
      version: 2,
      path: "Work",
    });
  });

  it("calls all /api/lock endpoints with expected methods and paths", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await api.getLock();
    await api.setupLock({ kid: "kid-12345678", wraps: [] });
    await api.addLockWrap({
      id: "w1",
      kid: "kid-12345678",
      kind: "passkey",
      credentialId: "c1",
      salt: "s",
      wrapped: "{}",
    });
    await api.replacePasswordWrap({
      id: "w2",
      kid: "kid-12345678",
      salt: "s",
      params: { kdf: "pbkdf2-sha256", iterations: 600_000 },
      wrapped: "{}",
    });
    await api.replaceRecoveryWrap({ id: "w3", kid: "kid-12345678", salt: "s", wrapped: "{}" });
    await api.deleteLockWrap("w1");
    await api.resetLock("RESET");

    expect(fetchMock.mock.calls.map(([url, init]) => [init?.method, url])).toEqual([
      ["GET", "/api/lock"],
      ["POST", "/api/lock/setup"],
      ["POST", "/api/lock/wraps"],
      ["PUT", "/api/lock/wraps/password"],
      ["PUT", "/api/lock/wraps/recovery"],
      ["DELETE", "/api/lock/wraps/w1"],
      ["POST", "/api/lock/reset"],
    ]);
  });
});
