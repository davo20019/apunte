import { signal } from "@preact/signals";
import type { LockStateResponse } from "../shared/lock.js";
import { deriveTitle, validateLockedTitle } from "../shared/title.js";
import { api, setOnUnauthorized } from "./api.js";

// Lightweight first-load lock session manager.
// IMPORTANT: Never statically import `./lock-crypto.js` here so WebCrypto helpers stay in a lazy chunk.

export const IDLE_LOCK_MS = 5 * 60 * 1000;

const PASSKEY_HINT_KEY = "apunte:lock-cred";
const CHANNEL_NAME = "apunte:lock";
const ACTIVITY_THROTTLE_MS = 1000;

export const lockMeta = signal<LockStateResponse | null>(null);
export const lockUnlocked = signal(false);
export const lockVersion = signal(0);

export interface EncryptedDirtyEntry {
  noteId: string;
  envelopeJson: string;
  title: string;
  baseVersion: number;
  path?: string | null;
}

// In-memory only: never persisted to localStorage, sessionStorage, or IndexedDB.
let currentKey: CryptoKey | null = null;
let currentKid: string | null = null;
let currentUserId: string | null = null;
let lastActivityAt = 0;
let lastTouchAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let pauseCount = 0;
let activeLock: Promise<void> | null = null;
let initialized = false;
let channel: BroadcastChannel | null = null;

/** What a beforeLock hook gets. */
export interface BeforeLockContext {
  /**
   * True on pagehide: the key is dropped as soon as the hooks return, so a hook must do its
   * work synchronously (no awaiting the network) and only start `encrypt`.
   */
  immediate: boolean;
  /** Encrypts with the key being dropped; keeps working after the session has locked. */
  encrypt(plaintext: string, noteId: string): Promise<{ title: string; locked: string }>;
}

type BeforeLockHook = (ctx: BeforeLockContext) => Promise<void> | void;

const beforeLockHooks = new Set<BeforeLockHook>();
const encryptedDirty = new Map<string, EncryptedDirtyEntry>();

/** Reads the non-sensitive local passkey credential hint for this browser. */
export function getLocalPasskeyHint(): string | null {
  try {
    return localStorage.getItem(PASSKEY_HINT_KEY) || null;
  } catch {
    return null;
  }
}

/** Stores the non-sensitive local passkey credential hint for this browser. */
export function setLocalPasskeyHint(credId: string): void {
  try {
    localStorage.setItem(PASSKEY_HINT_KEY, credId);
  } catch {
    // Storage is optional.
  }
}

/** Clears the local passkey credential hint for this browser. */
export function clearLocalPasskeyHint(): void {
  try {
    localStorage.removeItem(PASSKEY_HINT_KEY);
  } catch {
    // Storage is optional.
  }
}

/** True when this browser's passkey hint matches an enrolled passkey wrap on the account. */
export function hasMatchingLocalPasskey(meta: LockStateResponse | null = lockMeta.value): boolean {
  const hint = getLocalPasskeyHint();
  if (!hint || !meta) return false;
  return meta.wraps.some((w) => w.kind === "passkey" && w.credentialId === hint);
}

/** Registers a hook called BEFORE the active CryptoKey is dropped on lock. Returns unsubscribe. */
export function registerBeforeLock(fn: BeforeLockHook): () => void {
  beforeLockHooks.add(fn);
  return () => {
    beforeLockHooks.delete(fn);
  };
}

/** Stashes an already-encrypted dirty note buffer in memory (survives lock until unlock in this tab). */
export function stashEncryptedDirty(entry: EncryptedDirtyEntry): void {
  encryptedDirty.set(entry.noteId, entry);
}

/** Retrieves and removes an in-memory encrypted dirty buffer for `noteId`. */
export function takeEncryptedDirty(noteId: string): EncryptedDirtyEntry | null {
  const entry = encryptedDirty.get(noteId) ?? null;
  if (entry) encryptedDirty.delete(noteId);
  return entry;
}

/** True when an in-memory encrypted dirty buffer exists for `noteId`. */
export function hasEncryptedDirty(noteId: string): boolean {
  return encryptedDirty.has(noteId);
}

/** Clears one or all in-memory encrypted dirty buffers. */
export function clearEncryptedDirty(noteId?: string): void {
  if (noteId === undefined) encryptedDirty.clear();
  else encryptedDirty.delete(noteId);
}

function clearIdleTimer(): void {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

function scheduleIdleTimer(): void {
  clearIdleTimer();
  if (!currentKey || pauseCount > 0) return;
  const elapsed = Date.now() - lastActivityAt;
  const remaining = Math.max(0, IDLE_LOCK_MS - elapsed);
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (!currentKey || pauseCount > 0) return;
    if (Date.now() - lastActivityAt >= IDLE_LOCK_MS) {
      void lockNow({ broadcast: false });
    } else {
      scheduleIdleTimer();
    }
  }, remaining);
}

/** Resets the wall-clock idle timer while unlocked. */
export function touchLockActivity(): void {
  if (!currentKey) return;
  lastActivityAt = Date.now();
  scheduleIdleTimer();
}

/** Pauses automatic idle locking (e.g., while building a plaintext export). */
export function pauseAutoLock(): void {
  pauseCount++;
  clearIdleTimer();
}

/** Resumes automatic idle locking and extends the idle window from now. */
export function resumeAutoLock(): void {
  if (pauseCount > 0) pauseCount--;
  if (pauseCount === 0 && currentKey) {
    lastActivityAt = Date.now();
    scheduleIdleTimer();
  }
}

function ensureChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.addEventListener("message", onChannelMessage);
    return channel;
  } catch {
    return null;
  }
}

function postLockBroadcast(): void {
  try {
    ensureChannel()?.postMessage({ type: "lock" });
  } catch {
    // BroadcastChannel is best-effort.
  }
}

function onChannelMessage(event: MessageEvent): void {
  const data = event.data as { type?: unknown } | null;
  if (data?.type === "lock") {
    void lockNow({ broadcast: false });
  }
}

function encryptWith(active: {
  key: CryptoKey;
  kid: string;
  userId: string;
}): BeforeLockContext["encrypt"] {
  return async (plaintext, noteId) => {
    const { encryptNoteBody } = await import("./lock-crypto.js");
    const locked = await encryptNoteBody(active.key, plaintext, active.userId, noteId, active.kid);
    return { title: deriveTitle(plaintext), locked };
  };
}

function dropKey(): void {
  const wasUnlocked = currentKey !== null || lockUnlocked.value;
  currentKey = null;
  currentKid = null;
  currentUserId = null;
  if (wasUnlocked) {
    lockUnlocked.value = false;
    lockVersion.value++;
  }
}

// The page may go into the back/forward cache: forget the key before returning, so it comes
// back locked. Hooks stash unsaved edits (encrypted with the old key) without the network.
function onPageHide(): void {
  clearIdleTimer();
  const active = getActiveLockKey();
  if (active) {
    const ctx: BeforeLockContext = { immediate: true, encrypt: encryptWith(active) };
    for (const fn of [...beforeLockHooks]) {
      try {
        void Promise.resolve(fn(ctx)).catch(() => {});
      } catch {
        // A failing hook must not keep the key loaded.
      }
    }
  }
  dropKey();
}

function onVisibilityChange(): void {
  if (typeof document === "undefined" || document.visibilityState !== "visible") return;
  if (!currentKey || pauseCount > 0) return;
  if (Date.now() - lastActivityAt >= IDLE_LOCK_MS) {
    void lockNow({ broadcast: false });
  } else {
    scheduleIdleTimer();
  }
}

function onUserActivity(): void {
  if (!currentKey) return;
  const now = Date.now();
  if (now - lastTouchAt < ACTIVITY_THROTTLE_MS) return;
  lastTouchAt = now;
  touchLockActivity();
}

/** Installs global pagehide, visibilitychange, activity, 401, and BroadcastChannel listeners. Idempotent. */
export function initLockLifecycle(): void {
  setOnUnauthorized(() => {
    void clearLockSession({ broadcast: false });
  });
  if (initialized) return;
  initialized = true;
  ensureChannel();
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pointerdown", onUserActivity, { passive: true });
    window.addEventListener("keydown", onUserActivity, { passive: true });
    window.addEventListener("input", onUserActivity, { passive: true });
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
}

// Always clear lock state on any 401 response even before explicit lifecycle init.
setOnUnauthorized(() => {
  void clearLockSession({ broadcast: false });
});

/** Fetches `GET /api/lock`, updates `lockMeta`, and locks immediately if the account's `kid` changed. */
export async function refreshLockState(): Promise<LockStateResponse | null> {
  try {
    const state = await api.getLock();
    lockMeta.value = state;
    if (currentKid !== null && state.kid !== currentKid) {
      await lockNow({ broadcast: false });
    }
    return state;
  } catch {
    return null;
  }
}

/** Stores the unlocked non-extractable session key in memory and starts the idle lock timer. */
export function setUnlockedKey(key: CryptoKey, kid: string, userId: string): void {
  currentKey = key;
  currentKid = kid;
  currentUserId = userId;
  lastActivityAt = Date.now();
  lastTouchAt = 0;
  lockUnlocked.value = true;
  lockVersion.value++;
  scheduleIdleTimer();
}

/** Returns the active in-memory lock key and metadata, or null while locked. */
export function getActiveLockKey(): { key: CryptoKey; kid: string; userId: string } | null {
  if (!currentKey || !currentKid || !currentUserId) return null;
  return { key: currentKey, kid: currentKid, userId: currentUserId };
}

/**
 * Locks the session: runs all `beforeLock` hooks while LK is still loaded, drops LK from memory,
 * clears the idle timer, updates signals, and optionally broadcasts to sibling tabs.
 */
export async function lockNow(opts?: { broadcast?: boolean }): Promise<void> {
  clearIdleTimer();
  if (activeLock) {
    await activeLock;
    if (opts?.broadcast) postLockBroadcast();
    return;
  }
  if (currentKey) {
    if (beforeLockHooks.size === 0) {
      dropKey();
    } else {
      const active = getActiveLockKey();
      const run = (async () => {
        const hooks = [...beforeLockHooks];
        if (active) {
          const ctx: BeforeLockContext = { immediate: false, encrypt: encryptWith(active) };
          await Promise.allSettled(
            hooks.map(async (fn) => {
              await fn(ctx);
            }),
          );
        }
        dropKey();
      })();
      activeLock = run;
      try {
        await run;
      } finally {
        activeLock = null;
      }
    }
  } else if (lockUnlocked.value) {
    lockUnlocked.value = false;
    lockVersion.value++;
  }
  if (opts?.broadcast) {
    postLockBroadcast();
  }
}

/** Locks the session and clears cached lock metadata, encrypted dirty stash, and optionally passkey hint. */
export async function clearLockSession(opts?: {
  broadcast?: boolean;
  clearHint?: boolean;
}): Promise<void> {
  await lockNow({ broadcast: opts?.broadcast });
  lockMeta.value = null;
  encryptedDirty.clear();
  if (opts?.clearHint) clearLocalPasskeyHint();
}

/** Encrypts plaintext for `noteId` using the active session key (lazy-loads `lock-crypto`). */
export async function encryptNoteForSession(
  plaintext: string,
  noteId: string,
  overrideTitle?: string,
): Promise<{ title: string; locked: string }> {
  const active = getActiveLockKey();
  if (!active) throw new Error("lock_required");
  const { encryptNoteBody } = await import("./lock-crypto.js");
  const locked = await encryptNoteBody(active.key, plaintext, active.userId, noteId, active.kid);
  const title =
    overrideTitle !== undefined
      ? (validateLockedTitle(overrideTitle) ?? deriveTitle(overrideTitle))
      : deriveTitle(plaintext);
  return { title, locked };
}

/** Decrypts an envelope for `noteId` using the active session key (lazy-loads `lock-crypto`). */
export async function decryptNoteForSession(envelopeJson: string, noteId: string): Promise<string> {
  const active = getActiveLockKey();
  if (!active) throw new Error("lock_required");
  const { decryptNoteBody } = await import("./lock-crypto.js");
  return decryptNoteBody(active.key, envelopeJson, active.userId, noteId);
}

/** Resets all in-memory state, listeners, timers, and BroadcastChannel. For unit tests only. */
export function resetLockSessionForTests(): void {
  clearIdleTimer();
  if (initialized) {
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pointerdown", onUserActivity);
      window.removeEventListener("keydown", onUserActivity);
      window.removeEventListener("input", onUserActivity);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    initialized = false;
  }
  if (channel) {
    channel.removeEventListener("message", onChannelMessage);
    channel.close();
    channel = null;
  }
  currentKey = null;
  currentKid = null;
  currentUserId = null;
  lastActivityAt = 0;
  lastTouchAt = 0;
  pauseCount = 0;
  activeLock = null;
  beforeLockHooks.clear();
  encryptedDirty.clear();
  lockMeta.value = null;
  lockUnlocked.value = false;
  lockVersion.value = 0;
  setOnUnauthorized(() => {
    void clearLockSession({ broadcast: false });
  });
}
