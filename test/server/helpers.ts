import { applyD1Migrations, env, reset } from "cloudflare:test";

export async function freshDb(): Promise<D1Database> {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  return env.DB;
}
