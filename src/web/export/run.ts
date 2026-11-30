import { strToU8, Zip, ZipDeflate, ZipPassThrough } from "fflate";
import type { Note, NoteSummary } from "../../server/types.js";
import { exportPaths, formatExportedLockedNote, rewriteLinks } from "../../shared/export";
import { isValidFileKey } from "../../shared/file-key";
import {
  type ExportedLockWraps,
  LOCK_WRAPS_FILE_NAME,
  LOCKED_NOTES_README_NAME,
  LOCKED_NOTES_README_TEXT,
  type LockStateResponse,
} from "../../shared/lock.js";
import { ApiError, api } from "../api";
import { decryptNoteForSession, pauseAutoLock, resumeAutoLock } from "../lock-session.js";

// The full export, built in the browser: every note and every attached file in one zip, with the
// same layout and relative links as the command-line export (scripts/export.ts). Loaded only
// when the person asks for it.

export interface ExportSource {
  listNotes(cursor?: string): Promise<{ notes: NoteSummary[]; nextCursor: string | null }>;
  getNote(id: string): Promise<Note>;
  listFiles(cursor?: string): Promise<{ keys: string[]; nextCursor: string | null }>;
  getFile(key: string): Promise<Uint8Array>;
  getLock?: () => Promise<LockStateResponse>;
  decryptNote?: (envelopeJson: string, noteId: string) => Promise<string>;
}

/** `total` is 0 until the notes and files have been listed. */
export interface ExportProgress {
  done: number;
  total: number;
}

export interface ExportResult {
  blob: Blob;
  notes: number;
  files: number;
  /** Files that could not be downloaded and were left out. */
  skipped: number;
}

const NOTE_BATCH = 10;
const FILE_BATCH = 4;
const ZIP_EPOCH = Date.UTC(1980, 0, 2);

async function listAll<T>(
  page: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const result = await page(cursor);
    all.push(...result.items);
    cursor = result.nextCursor ?? undefined;
  } while (cursor);
  return all;
}

export async function buildExport(
  source: ExportSource,
  onProgress: (progress: ExportProgress) => void = () => {},
  opts?: { includeLockedPlaintext?: boolean },
): Promise<ExportResult> {
  onProgress({ done: 0, total: 0 });
  const summaries = await listAll(async (cursor) => {
    const page = await source.listNotes(cursor);
    return { items: page.notes, nextCursor: page.nextCursor };
  });
  const keys = (
    await listAll(async (cursor) => {
      const page = await source.listFiles(cursor);
      return { items: page.keys, nextCursor: page.nextCursor };
    })
  ).filter(isValidFileKey);

  const total = summaries.length + keys.length;
  let done = 0;
  onProgress({ done, total });

  const parts: Uint8Array[] = [];
  let zipError: Error | null = null;
  let finished = false;
  const zip = new Zip((err, chunk, final) => {
    if (err) zipError = err;
    else parts.push(chunk);
    if (final) finished = true;
  });

  const decryptLocked = Boolean(opts?.includeLockedPlaintext && source.decryptNote);
  // Paths come from the list, so a note can link to one that has not been fetched yet.
  const noteFiles = exportPaths(summaries, { plain: decryptLocked });
  let notes = 0;
  let encryptedCount = 0;
  for (let i = 0; i < summaries.length; i += NOTE_BATCH) {
    const batch = summaries.slice(i, i + NOTE_BATCH);
    const fetched = await Promise.all(
      batch.map((summary) =>
        source.getNote(summary.id).catch((err: unknown) => {
          // Deleted since the list was made.
          if (err instanceof ApiError && err.status === 404) return null;
          throw err;
        }),
      ),
    );
    for (const note of fetched) {
      done++;
      const listedPath = note && noteFiles.get(note.id);
      if (!note || !listedPath) continue;
      let path = listedPath;
      let content: string;
      if (note.locked !== null) {
        if (decryptLocked && source.decryptNote) {
          const plaintext = await source.decryptNote(note.locked, note.id);
          content = rewriteLinks(plaintext, path, noteFiles);
        } else {
          if (path.endsWith(".md")) path = `${path.slice(0, -3)}.locked.json`;
          content = formatExportedLockedNote(note);
          encryptedCount++;
        }
      } else {
        content = rewriteLinks(note.body, path, noteFiles);
      }
      const entry = new ZipDeflate(path, { level: 6 });
      // Zip dates start in 1980; older (test) timestamps keep fflate's default.
      if (note.updatedAt >= ZIP_EPOCH) entry.mtime = note.updatedAt;
      zip.add(entry);
      entry.push(strToU8(content), true);
      notes++;
    }
    onProgress({ done, total });
  }

  let files = 0;
  let skipped = 0;
  for (let i = 0; i < keys.length; i += FILE_BATCH) {
    const batch = keys.slice(i, i + FILE_BATCH);
    const fetched = await Promise.all(batch.map((key) => source.getFile(key).catch(() => null)));
    batch.forEach((key, j) => {
      done++;
      const data = fetched[j];
      if (!data) {
        skipped++;
        return;
      }
      // Stored, not compressed: attachments are mostly images and PDFs already.
      const entry = new ZipPassThrough(`files/${key}`);
      zip.add(entry);
      entry.push(data, true);
      files++;
    });
    onProgress({ done, total });
  }

  if (encryptedCount > 0) {
    const readme = new ZipDeflate(LOCKED_NOTES_README_NAME, { level: 6 });
    zip.add(readme);
    readme.push(strToU8(LOCKED_NOTES_README_TEXT), true);

    if (source.getLock) {
      const lock = await source.getLock();
      if (lock.kid) {
        const wrapsPayload: ExportedLockWraps = {
          v: 1,
          userId: lock.userId,
          kid: lock.kid,
          wraps: lock.wraps.filter((w) => w.kind === "password" || w.kind === "recovery"),
        };
        const wrapsEntry = new ZipDeflate(LOCK_WRAPS_FILE_NAME, { level: 6 });
        zip.add(wrapsEntry);
        wrapsEntry.push(strToU8(`${JSON.stringify(wrapsPayload, null, 2)}\n`), true);
      }
    }
  }

  zip.end();
  if (zipError) throw zipError;
  if (!finished) throw new Error("The zip did not finish.");
  const blob = new Blob(parts as Uint8Array<ArrayBuffer>[], { type: "application/zip" });
  return { blob, notes, files, skipped };
}

const appSource: ExportSource = {
  listNotes: (cursor) => api.list(undefined, cursor),
  getNote: (id) => api.get(id),
  listFiles: (cursor) => api.listFiles(cursor),
  getFile: (key) => api.getFile(key),
  getLock: () => api.getLock(),
  decryptNote: (env, id) => decryptNoteForSession(env, id),
};

/** Builds the full export from the signed-in account and saves it as apunte-export.zip. */
export async function downloadExport(
  onProgress?: (progress: ExportProgress) => void,
  opts?: { includeLockedPlaintext?: boolean },
): Promise<Omit<ExportResult, "blob">> {
  pauseAutoLock();
  try {
    const { blob, ...result } = await buildExport(appSource, onProgress, opts);
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "apunte-export.zip";
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Some browsers read the blob after click() returns; give them time before letting it go.
    setTimeout(() => URL.revokeObjectURL(url), 40_000);
    return result;
  } finally {
    resumeAutoLock();
  }
}
