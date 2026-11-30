import type { Note } from "../server/types.js";
import { ApiError, type api, errorCode } from "./api.js";
import { clearDraft, listDrafts, saveDraft } from "./drafts.js";

export type SaveStatus = "Saving" | "Saved" | "Not saved — retrying" | "";

// Errors that retrying cannot fix; edits stay in memory (and draft if persisted) and the editor says why.
const STOP_CODES = ["note_limit", "storage_full", "locked", "too_large", "lock_required"];

function conflictCopy(body: string, server: Note): { title: string; body: string } {
  const title = `${server.title} (conflict copy)`;
  const newline = body.indexOf("\n");
  const rest = newline >= 0 ? body.slice(newline + 1) : body !== server.title ? body : "";
  return { title, body: title + (newline >= 0 || rest ? `\n${rest}` : "") };
}

export function createSaver(opts: {
  id: string;
  baseVersion: number;
  /** A folder to send with the next save (a new note started in a folder, a resumed move). */
  path?: string | null;
  /** When true, never write drafts to localStorage (used for locked notes). */
  noPersist?: boolean;
  /** True when `put` encrypts (a locked note): its conflict copies are encrypted too. */
  encrypted?: boolean;
  put: typeof api.put;
  newId: () => string;
  onStatus: (s: SaveStatus) => void;
  onConflict: (copy: { id: string; title: string }, server: Note, hasNewerEdit?: boolean) => void;
  /** The plan ended (402): saving has stopped and the draft is kept. */
  onPlanEnded?: () => void;
  /** A non-retryable error was hit (`note_limit`, `storage_full`, `locked`, `too_large`, `lock_required`). */
  onError?: (code: string) => void;
  debounceMs?: number;
  retryMs?: number[];
}): {
  edit(body: string): void;
  /** Moves the note to a folder (null: none), saved like an edit of `body`, the text on screen. */
  move(path: string | null, body: string): void;
  flush(): Promise<void>;
  waitIdle(): Promise<void>;
  isDirty(): boolean;
  getBody(): string;
  getBaseVersion(): number;
  getPendingPath(): string | null | undefined;
  clearMemory(): void;
  dispose(): void;
} {
  let baseVersion = opts.baseVersion;
  let body = "";
  // A folder change waiting to be saved; undefined when there is none.
  let moveTo = opts.path;
  let revision = 0;
  let dirty = false;
  let disposed = false;
  let ended = false;
  // A plain saver that found the note locked: edits stay in memory only, nothing is sent.
  let lockedOut = false;
  let retryIndex = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  const delays = opts.retryMs?.length ? opts.retryMs : [2000, 5000, 15000, 30000];

  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  function persist() {
    if (opts.noPersist || lockedOut) return;
    saveDraft({
      id: opts.id,
      body,
      baseVersion,
      at: Date.now(),
      ...(moveTo !== undefined ? { path: moveTo } : {}),
    });
  }

  function clearPersistedDraft() {
    if (opts.noPersist) return;
    clearDraft(opts.id);
  }

  function schedule(delay: number) {
    cancelTimer();
    if (!disposed && !ended && !lockedOut) timer = setTimeout(() => void start(), delay);
  }

  async function save() {
    while (dirty && !disposed) {
      cancelTimer();
      const sentRevision = revision;
      const sentBody = body;
      const sentMove = moveTo;
      let copying = false;
      opts.onStatus("Saving");
      try {
        const result =
          sentMove === undefined
            ? await opts.put(opts.id, sentBody, baseVersion)
            : await opts.put(opts.id, sentBody, baseVersion, sentMove);
        if (disposed) return;
        if (result.ok) {
          baseVersion = result.note.version;
          if (moveTo === sentMove) moveTo = undefined;
        } else {
          if (!opts.encrypted && result.conflict.locked !== null) {
            // Locked elsewhere (maybe deleted since): never upload a plaintext copy of it.
            throw new Error("locked");
          }
          copying = true;
          const copy = conflictCopy(sentBody, result.conflict);
          const copyId = opts.newId();
          // The copy goes where this note was going, or stays beside it.
          const copyPath = sentMove === undefined ? result.conflict.path : sentMove;
          const saved = copyPath
            ? await opts.put(copyId, copy.body, 0, copyPath)
            : await opts.put(copyId, copy.body, 0);
          if (disposed) return;
          if (!saved.ok) throw new Error("Conflict copy could not be saved");
          baseVersion = result.conflict.version;
          if (moveTo === sentMove) moveTo = undefined;
          // Preserve any edit made while either request was pending.
          if (revision === sentRevision) clearPersistedDraft();
          else persist();
          opts.onConflict(
            { id: copyId, title: copy.title },
            result.conflict,
            revision !== sentRevision,
          );
          if (disposed) return;
        }
        retryIndex = 0;
        dirty = revision !== sentRevision;
        if (dirty) {
          persist();
        } else {
          clearPersistedDraft();
          opts.onStatus("Saved");
        }
      } catch (error) {
        if (disposed) return;
        if (error instanceof ApiError && error.status === 402) {
          // The plan ended: nothing will save until it is renewed, so stop for good.
          ended = true;
          opts.onStatus("");
          opts.onPlanEnded?.();
          return;
        }
        const code =
          errorCode(error) ??
          (error instanceof Error && STOP_CODES.includes(error.message) ? error.message : null);
        if (code && STOP_CODES.includes(code)) {
          if (code === "locked" && !opts.encrypted) {
            lockedOut = true;
            cancelTimer();
            clearPersistedDraft();
          }
          opts.onStatus("");
          opts.onError?.(code);
          return;
        }
        opts.onStatus("Not saved — retrying");
        // A fresh edit is ready to send immediately, even if the older request failed.
        if (revision !== sentRevision) continue;
        const permanent =
          !copying && error instanceof ApiError && error.status >= 400 && error.status < 500;
        if (!permanent) {
          const delay = delays[Math.min(retryIndex++, delays.length - 1)] ?? 30000;
          schedule(delay);
        }
        return;
      }
    }
  }

  function start(): Promise<void> {
    cancelTimer();
    if (active) return active;
    if (disposed || ended || lockedOut || !dirty) return Promise.resolve();
    active = save().finally(() => {
      active = undefined;
    });
    return active;
  }

  return {
    edit(nextBody) {
      if (disposed) return;
      body = nextBody;
      revision++;
      dirty = true;
      retryIndex = 0;
      persist();
      schedule(opts.debounceMs ?? 1000);
    },
    move(path, currentBody) {
      if (disposed) return;
      moveTo = path;
      // A new note with nothing in it yet takes the folder when it is first saved.
      if (baseVersion === 0 && !dirty && !currentBody) return;
      body = currentBody;
      revision++;
      dirty = true;
      retryIndex = 0;
      persist();
      void start();
    },
    flush: start,
    waitIdle: () => active ?? Promise.resolve(),
    isDirty: () => dirty,
    getBody: () => body,
    getBaseVersion: () => baseVersion,
    getPendingPath: () => moveTo,
    clearMemory() {
      cancelTimer();
      body = "";
      dirty = false;
      moveTo = undefined;
      retryIndex = 0;
    },
    dispose() {
      disposed = true;
      cancelTimer();
    },
  };
}

export async function resumeDrafts(
  put: typeof api.put,
  newId: () => string,
  onConflict?: (copy: { id: string; title: string }, server: Note) => void,
  skipId?: string | null,
  lockedIds?: ReadonlySet<string>,
): Promise<void> {
  for (const draft of listDrafts()) {
    if (skipId && draft.id === skipId) continue;
    if (lockedIds?.has(draft.id)) {
      clearDraft(draft.id);
      continue;
    }
    try {
      const result =
        draft.path === undefined
          ? await put(draft.id, draft.body, draft.baseVersion)
          : await put(draft.id, draft.body, draft.baseVersion, draft.path);
      if (result.ok) {
        clearDraft(draft.id);
      } else {
        if (result.conflict.locked !== null) {
          clearDraft(draft.id);
          continue;
        }
        const copy = conflictCopy(draft.body, result.conflict);
        const copyId = newId();
        const copyPath = draft.path === undefined ? result.conflict.path : draft.path;
        const saved = copyPath
          ? await put(copyId, copy.body, 0, copyPath)
          : await put(copyId, copy.body, 0);
        if (!saved.ok) continue;
        clearDraft(draft.id);
        onConflict?.({ id: copyId, title: copy.title }, result.conflict);
      }
    } catch (err) {
      if (err instanceof ApiError && errorCode(err) === "locked") {
        clearDraft(draft.id);
      }
      // Leave other failed drafts for a future startup or manual retry.
    }
  }
}
