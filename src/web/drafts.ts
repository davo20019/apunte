export interface Draft {
  id: string;
  body: string;
  baseVersion: number;
  at: number;
  /** A folder move not yet saved: the folder, or null for none. */
  path?: string | null;
}

const prefix = "apunte:draft:";

export function saveDraft(d: Draft): void {
  try {
    localStorage.setItem(prefix + d.id, JSON.stringify(d));
  } catch {
    // Saving can still proceed when browser storage is unavailable.
  }
}

export function loadDraft(id: string): Draft | null {
  try {
    const raw = localStorage.getItem(prefix + id);
    if (!raw) return null;
    const d: unknown = JSON.parse(raw);
    if (
      typeof d !== "object" ||
      d === null ||
      !("id" in d && d.id === id) ||
      !("body" in d && typeof d.body === "string") ||
      !(
        "baseVersion" in d &&
        typeof d.baseVersion === "number" &&
        Number.isFinite(d.baseVersion)
      ) ||
      !("at" in d && typeof d.at === "number" && Number.isFinite(d.at)) ||
      ("path" in d && d.path !== null && typeof d.path !== "string")
    )
      return null;
    return d as Draft;
  } catch {
    return null;
  }
}

export function clearDraft(id: string): void {
  try {
    localStorage.removeItem(prefix + id);
  } catch {
    // Storage is optional.
  }
}

export function clearAllDrafts(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // Storage is optional.
  }
}

export function listDrafts(): Draft[] {
  try {
    const drafts: Draft[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const draft = loadDraft(key.slice(prefix.length));
      if (draft) drafts.push(draft);
    }
    return drafts;
  } catch {
    return [];
  }
}

// A note just started from + or the home-screen shortcut opens ready to type.
const started = new Set<string>();

export function markStarted(id: string): void {
  started.add(id);
}

/** True, once, for a note marked as just started. */
export function takeStarted(id: string): boolean {
  return started.delete(id);
}
