import fs from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrationsPath = path.join(__dirname, "migrations");
  const migrations = fs.existsSync(migrationsPath) ? await readD1Migrations(migrationsPath) : [];

  return {
    test: {
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.example.jsonc" },
              miniflare: {
                bindings: {
                  TEST_MIGRATIONS: migrations,
                },
              },
            }),
          ],
          test: {
            name: "server",
            include: ["test/server/**/*.test.ts"],
          },
        },
        {
          test: {
            name: "web",
            environment: "happy-dom",
            include: ["test/web/**/*.test.ts"],
          },
        },
        {
          test: {
            name: "scripts",
            environment: "node",
            include: ["test/scripts/**/*.test.ts"],
          },
        },
      ],
    },
  };
});
