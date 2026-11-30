import { strToU8, zipSync } from "fflate";
import { Hono } from "hono";
import { exportPaths, formatExportedLockedNote } from "../../shared/export.js";
import {
  type ExportedLockWraps,
  LOCK_WRAPS_FILE_NAME,
  LOCKED_NOTES_README_NAME,
  LOCKED_NOTES_README_TEXT,
} from "../../shared/lock.js";
import { requireAuth } from "../auth/principal.js";
import type { Deps, Note, Principal } from "../types.js";

export function exportRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();

  app.get("/", requireAuth(deps), async (c) => {
    const principal = c.get("principal");
    const notes: Note[] = [];
    let cursor: string | null = null;
    do {
      const page = await deps.notes.allNotes(principal.userId, cursor, 100);
      notes.push(...page.notes);
      cursor = page.nextCursor;
    } while (cursor);

    // Notes-only zip: names without the `notes/` folder the full export uses.
    const paths = exportPaths(notes);
    const files: Record<string, Uint8Array> = {};
    let lockedCount = 0;
    for (const note of notes) {
      const name = (paths.get(note.id) ?? "").slice("notes/".length);
      if (note.locked !== null) {
        lockedCount++;
        files[name] = strToU8(formatExportedLockedNote(note));
      } else {
        files[name] = strToU8(note.body);
      }
    }

    if (lockedCount > 0) {
      files[LOCKED_NOTES_README_NAME] = strToU8(LOCKED_NOTES_README_TEXT);
      // Only the person gets the password and recovery wraps; agents must never get material
      // to crack offline. Passkey wraps are useless off this site, so they stay out.
      if (principal.kind === "session") {
        const wraps = await deps.notes.listLockWraps(principal.userId);
        const kid = wraps[0]?.kid;
        if (kid !== undefined) {
          const payload: ExportedLockWraps = {
            v: 1,
            userId: principal.userId,
            kid,
            wraps: wraps
              .filter((w) => w.kind === "password" || w.kind === "recovery")
              .map(({ userId: _owner, ...pub }) => pub),
          };
          files[LOCK_WRAPS_FILE_NAME] = strToU8(`${JSON.stringify(payload, null, 2)}\n`);
        }
      }
    }

    // Store-only: compression is the CPU cost that matters on Workers.
    const zipped = zipSync(files, { level: 0 });
    return new Response(new Uint8Array(zipped), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="apunte-export.zip"',
      },
    });
  });

  return app;
}
