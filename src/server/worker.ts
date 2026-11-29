export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  SETUP_CODE?: string;
}

export default {
  async fetch(_request: Request, _env: Env): Promise<Response> {
    return new Response("Not Found", { status: 404 });
  },
};
