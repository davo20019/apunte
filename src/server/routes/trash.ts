import { Hono } from "hono";
import { TRASH_MS } from "../../shared/trash.js";
import { requireAuth, requireSession } from "../auth/principal.js";
import type { Deps, Principal } from "../types.js";

const PAGE_SIZE = 50;

// Recently deleted. Session only: agents never see or restore what was deleted.
export function trashRoutes(deps: Deps): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  app.use("*", requireAuth(deps), requireSession);

  app.get("/", async (c) => {
    const result = await deps.notes.listTrash(c.get("principal").userId, {
      since: deps.now() - TRASH_MS,
      cursor: c.req.query("cursor") || undefined,
      limit: PAGE_SIZE,
    });
    return c.json(result);
  });

  app.get("/count", async (c) => {
    const count = await deps.notes.countTrash(c.get("principal").userId, deps.now() - TRASH_MS);
    return c.json({ count });
  });

  app.get("/:id", async (c) => {
    const note = await deps.notes.getTrashedNote(
      c.get("principal").userId,
      c.req.param("id"),
      deps.now() - TRASH_MS,
    );
    if (!note) return c.json({ error: "not_found" }, 404);
    return c.json(note);
  });

  return app;
}
