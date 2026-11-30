import { defineConfig } from "@playwright/test";

// Three local workers on fresh databases: self-hosted smoke, locked-notes E2E, and hosted mode.
const selfHostPort = "18791";
const hostedPort = "18792";
const lockedPort = "18793";

export default defineConfig({
  testDir: "./test/e2e",
  timeout: 60_000,
  retries: 0,
  use: {
    channel: "chrome",
    headless: true,
    trace: "off",
    viewport: { width: 390, height: 844 },
  },
  projects: [
    {
      name: "self-host",
      testMatch: "smoke.spec.ts",
      use: { baseURL: `http://localhost:${selfHostPort}` },
    },
    {
      name: "locked",
      testMatch: "locked.spec.ts",
      use: { baseURL: `http://localhost:${lockedPort}` },
    },
    {
      name: "hosted",
      testMatch: "hosted.spec.ts",
      use: { baseURL: `http://localhost:${hostedPort}` },
    },
  ],
  webServer: [
    {
      command: "node scripts/e2e-server.mjs",
      env: { E2E_PORT: selfHostPort },
      url: `http://localhost:${selfHostPort}/api/auth/me`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: "node scripts/e2e-server.mjs",
      env: { E2E_PORT: lockedPort, E2E_STATE_DIR: ".wrangler/e2e-state-locked" },
      url: `http://localhost:${lockedPort}/api/auth/me`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: "node scripts/e2e-server.mjs",
      env: { E2E_HOSTED: "1", E2E_PORT: hostedPort },
      url: `http://localhost:${hostedPort}/api/auth/me`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
