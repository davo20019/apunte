import { createApp } from "./app.js";
import { D1NoteStore } from "./store/d1-note-store.js";
import { R2FileStore } from "./store/r2-file-store.js";

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  SETUP_CODE?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const app = createApp({
      notes: new D1NoteStore(env.DB),
      files: new R2FileStore(env.FILES),
      setupCode: env.SETUP_CODE ?? null,
      now: () => Date.now(),
      hosted: null,
    });
    return app.fetch(request);
  },
};
