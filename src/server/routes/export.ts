import { strToU8, zipSync } from "fflate";
import { Hono } from "hono";
import { exportFileName, uniqueName } from "../../shared/export.js";
import { requireAuth } from "../auth/principal.js";
import type { Deps, Principal } from "../types.js";

export function exportRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();

  app.get("/", requireAuth(deps), async (c) => {
    const principal = c.get("principal");
    const files: Record<string, Uint8Array> = {};
    const taken = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await deps.notes.allNotes(principal.userId, cursor, 100);
      for (const note of page.notes) {
        const name = uniqueName(taken, exportFileName(note));
        taken.add(name);
        files[name] = strToU8(note.body);
      }
      cursor = page.nextCursor;
    } while (cursor);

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
