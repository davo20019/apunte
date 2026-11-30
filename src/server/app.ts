import { Hono } from "hono";
import { passkeyRoutes, type Verifier } from "./auth/passkeys.js";
import { tokenRoutes } from "./auth/tokens.js";
import { hostedRoutes } from "./hosted/index.js";
import { mcpRoutes } from "./mcp.js";
import { exportRoutes } from "./routes/export.js";
import { filesRoutes } from "./routes/files.js";
import { lockRoutes } from "./routes/lock.js";
import { foldersRoutes, notesRoutes } from "./routes/notes.js";
import { trashRoutes } from "./routes/trash.js";
import type { Deps, Principal } from "./types.js";

const SECURITY_HEADERS = [
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "same-origin"],
  ["X-Frame-Options", "DENY"],
] as const;

export function createApp(
  deps: Deps,
  opts?: { verifier?: Verifier },
): Hono<{ Variables: { principal: Principal } }> {
  const app = new Hono<{ Variables: { principal: Principal } }>();

  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of SECURITY_HEADERS) {
      if (!c.res.headers.has(name)) c.header(name, value);
    }
  });

  app.route("/api/auth", passkeyRoutes(deps, opts?.verifier));
  app.route("/api/tokens", tokenRoutes(deps));
  app.route("/api/notes", notesRoutes(deps));
  app.route("/api/folders", foldersRoutes(deps));
  app.route("/api/trash", trashRoutes(deps));
  app.route("/api/export", exportRoutes(deps));
  app.route("/api/lock", lockRoutes(deps));
  app.route("/", filesRoutes(deps));

  app.route("/mcp", mcpRoutes(deps));

  // Self-host leaves hosted null and none of this exists.
  if (deps.hosted) app.route("/api/hosted", hostedRoutes(deps, opts?.verifier));

  app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    // Name and message only: enough to debug from the host's logs, no request data.
    console.error(`${c.req.method} ${new URL(c.req.url).pathname}: ${err.name}: ${err.message}`);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
