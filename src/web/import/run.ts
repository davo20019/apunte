import type { ImportPlan, PlannedNote } from "../../shared/import/common";
import { detectSource, type ImportSource } from "../../shared/import/detect";
import { planEvernoteImport } from "../../shared/import/evernote";
import { planKeepImport } from "../../shared/import/keep";
import { planImport as planNotionImport } from "../../shared/import/notion";
import { ApiError, errorCode } from "../api";

export interface ChosenExport {
  name: string;
  entries: Map<string, Uint8Array>;
}

export interface SourcePlan {
  source: ImportSource;
  plan: ImportPlan;
}

/**
 * Detects each chosen file's app and plans every app once, over all its files together: Notion
 * splits big exports into parts that link to each other, and Keep Takeout can come in parts too.
 */
export function planChosen(chosen: ChosenExport[]): { plans: SourcePlan[]; unknown: string[] } {
  const groups = new Map<ImportSource, Map<string, Uint8Array>>();
  const unknown: string[] = [];
  for (const file of chosen) {
    const source = detectSource(file.entries);
    if (!source) {
      unknown.push(file.name);
      continue;
    }
    const merged = groups.get(source) ?? new Map<string, Uint8Array>();
    for (const [path, data] of file.entries) merged.set(path, data);
    groups.set(source, merged);
  }
  const plans: SourcePlan[] = [];
  for (const [source, entries] of groups) {
    const plan =
      source === "notion"
        ? planNotionImport(entries)
        : source === "evernote"
          ? planEvernoteImport(entries)
          : planKeepImport(entries);
    plans.push({ source, plan });
  }
  return { plans, unknown };
}

export interface ImportTarget {
  /** "exists" when the note is already there (the server answers 409). */
  putNote(
    id: string,
    input: {
      body: string;
      version: 0;
      path: string | null;
      source: string;
      sourceRef: string;
      createdAt?: number;
      updatedAt?: number;
    },
  ): Promise<"created" | "exists">;
  putFile(key: string, data: Uint8Array, contentType: string): Promise<void>;
  /**
   * What the account already has, so a second run skips it without sending anything. Note ids
   * and file keys come from the content, so the same export maps to the same ones every time.
   */
  existing?(): Promise<{ notes: Set<string>; files: Set<string> }>;
}

export type StopReason = "plan_ended" | "note_limit" | "storage_full" | "network";

export interface ImportProgress {
  notesTotal: number;
  notesDone: number;
  filesTotal: number;
  filesDone: number;
  imported: number;
  existing: number;
  failed: { label: string; reason: string }[];
}

export interface ImportOutcome extends ImportProgress {
  stopped: StopReason | null;
}

const CONCURRENCY = 3;

// A phone's connection drops now and then; over thousands of uploads one failure is likely.
// Uploads are safe to repeat (a note already there answers 409), so wait and try again
// before giving up: 1 + 2 + 4 + 8 + 15 seconds, about half a minute in all.
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry<T>(call: () => Promise<T>, delays: number[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined || stopReason(error) !== "network") throw error;
      await sleep(delay);
    }
  }
}

class Stop extends Error {
  constructor(readonly reason: StopReason) {
    super(reason);
  }
}

/** A failure that ends the whole import, or null when only this one item failed. */
function stopReason(error: unknown): StopReason | null {
  if (!(error instanceof ApiError)) return "network";
  if (error.status === 402) return "plan_ended";
  const code = errorCode(error);
  if (code === "note_limit") return "note_limit";
  if (code === "storage_full") return "storage_full";
  if (error.status === 429 || error.status >= 500) return "network";
  return null;
}

function itemReason(error: unknown, kind: "note" | "file"): string {
  if (errorCode(error) === "too_large") {
    return kind === "file" ? "File is over 25 MB" : "Note is over 2 MB";
  }
  return error instanceof ApiError ? `Not accepted (${error.status})` : "Could not upload";
}

function noteLabel(note: PlannedNote): string {
  const title = note.body.split("\n", 1)[0]?.replace(/^# /, "").trim() || "Untitled";
  return note.path ? `${note.path}/${title}` : title;
}

async function pool<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let stop: Stop | null = null;
  const worker = async () => {
    while (!stop && next < items.length) {
      const item = items[next++] as T;
      try {
        await run(item);
      } catch (error) {
        if (error instanceof Stop) stop ??= error;
        else throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  if (stop) throw stop;
}

/**
 * Uploads the plans a few items at a time: each app's files first (so a note never links to a
 * missing file), then its notes. Notes already there are counted, not overwritten, so running it
 * again picks up where it stopped. Stops at the first answer that retrying cannot fix.
 */
export async function runImport(
  plans: SourcePlan[],
  target: ImportTarget,
  onProgress: (p: ImportProgress) => void = () => {},
  retryDelays: number[] = RETRY_DELAYS_MS,
): Promise<ImportOutcome> {
  const progress: ImportProgress = {
    notesTotal: plans.reduce((n, p) => n + p.plan.notes.length, 0),
    notesDone: 0,
    filesTotal: plans.reduce((n, p) => n + p.plan.files.length, 0),
    filesDone: 0,
    imported: 0,
    existing: 0,
    failed: [],
  };
  const report = () => onProgress({ ...progress, failed: [...progress.failed] });
  report();

  // Optional: if the lists can't be read, every item is still sent and the server sorts it out.
  const have = await target.existing?.().catch(() => null);

  try {
    for (const { source, plan } of plans) {
      await pool(plan.files, async (file) => {
        if (have?.files.has(file.key)) {
          progress.filesDone++;
          report();
          return;
        }
        try {
          await withRetry(() => target.putFile(file.key, file.data, file.contentType), retryDelays);
        } catch (error) {
          const reason = stopReason(error);
          if (reason) throw new Stop(reason);
          progress.failed.push({
            label: file.key.split("/").pop() ?? file.key,
            reason: itemReason(error, "file"),
          });
        }
        progress.filesDone++;
        report();
      });
      await pool(plan.notes, async (note) => {
        if (have?.notes.has(note.id)) {
          progress.existing++;
          progress.notesDone++;
          report();
          return;
        }
        try {
          const outcome = await withRetry(
            () =>
              target.putNote(note.id, {
                body: note.body,
                version: 0,
                path: note.path,
                source,
                sourceRef: note.sourceRef,
                ...(note.createdAt !== undefined ? { createdAt: note.createdAt } : {}),
                ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {}),
              }),
            retryDelays,
          );
          if (outcome === "exists") progress.existing++;
          else progress.imported++;
        } catch (error) {
          const reason = stopReason(error);
          if (reason) throw new Stop(reason);
          progress.failed.push({ label: noteLabel(note), reason: itemReason(error, "note") });
        }
        progress.notesDone++;
        report();
      });
    }
  } catch (error) {
    if (error instanceof Stop) return { ...progress, stopped: error.reason };
    throw error;
  }
  return { ...progress, stopped: null };
}
