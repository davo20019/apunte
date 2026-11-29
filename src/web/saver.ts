import type { Note } from "../server/types.js";
import { ApiError, type api, errorCode } from "./api.js";
import { clearDraft, listDrafts, saveDraft } from "./drafts.js";

export type SaveStatus = "Saving" | "Saved" | "Not saved — retrying" | "";

// Limits that retrying cannot fix; the draft stays and the editor says why.
const LIMIT_CODES = ["note_limit", "storage_full"];

function conflictCopy(body: string, server: Note): { title: string; body: string } {
  const title = `${server.title} (conflict copy)`;
  const newline = body.indexOf("\n");
  const rest = newline >= 0 ? body.slice(newline + 1) : body !== server.title ? body : "";
  return { title, body: title + (newline >= 0 || rest ? `\n${rest}` : "") };
}

export function createSaver(opts: {
  id: string;
  baseVersion: number;
  put: typeof api.put;
  newId: () => string;
  onStatus: (s: SaveStatus) => void;
  onConflict: (copy: { id: string; title: string }, server: Note, hasNewerEdit?: boolean) => void;
  /** The plan ended (402): saving has stopped and the draft is kept. */
  onPlanEnded?: () => void;
  /** A limit was hit (`note_limit`, `storage_full`): not retried, the draft is kept. */
  onError?: (code: string) => void;
  debounceMs?: number;
  retryMs?: number[];
}): {
  edit(body: string): void;
  flush(): Promise<void>;
  waitIdle(): Promise<void>;
  dispose(): void;
} {
  let baseVersion = opts.baseVersion;
  let body = "";
  let revision = 0;
  let dirty = false;
  let disposed = false;
  let ended = false;
  let retryIndex = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  const delays = opts.retryMs?.length ? opts.retryMs : [2000, 5000, 15000, 30000];

  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  function persist() {
    saveDraft({ id: opts.id, body, baseVersion, at: Date.now() });
  }

  function schedule(delay: number) {
    cancelTimer();
    if (!disposed && !ended) timer = setTimeout(() => void start(), delay);
  }

  async function save() {
    while (dirty && !disposed) {
      cancelTimer();
      const sentRevision = revision;
      const sentBody = body;
      let copying = false;
      opts.onStatus("Saving");
      try {
        const result = await opts.put(opts.id, sentBody, baseVersion);
        if (disposed) return;
        if (result.ok) {
          baseVersion = result.note.version;
        } else {
          copying = true;
          const copy = conflictCopy(sentBody, result.conflict);
          const copyId = opts.newId();
          const saved = await opts.put(copyId, copy.body, 0);
          if (disposed) return;
          if (!saved.ok) throw new Error("Conflict copy could not be saved");
          baseVersion = result.conflict.version;
          // Preserve any edit made while either request was pending.
          if (revision === sentRevision) clearDraft(opts.id);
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
          clearDraft(opts.id);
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
        const code = errorCode(error);
        if (code && LIMIT_CODES.includes(code)) {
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
    if (disposed || ended || !dirty) return Promise.resolve();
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
    flush: start,
    waitIdle: () => active ?? Promise.resolve(),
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
): Promise<void> {
  for (const draft of listDrafts()) {
    if (skipId && draft.id === skipId) continue;
    try {
      const result = await put(draft.id, draft.body, draft.baseVersion);
      if (result.ok) {
        clearDraft(draft.id);
      } else {
        const copy = conflictCopy(draft.body, result.conflict);
        const copyId = newId();
        const saved = await put(copyId, copy.body, 0);
        if (!saved.ok) continue;
        clearDraft(draft.id);
        onConflict?.({ id: copyId, title: copy.title }, result.conflict);
      }
    } catch {
      // Leave the draft for a future startup or manual retry.
    }
  }
}
