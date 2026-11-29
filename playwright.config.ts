import { defineConfig } from "@playwright/test";

// Two local workers on fresh databases: one self-hosted, one in hosted mode with fakes.
const selfHostPort = "18791";
const hostedPort = "18792";

export default defineConfig({
  testDir: "./test/e2e",
  timeout: 45_000,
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
      env: { E2E_HOSTED: "1", E2E_PORT: hostedPort },
      url: `http://localhost:${hostedPort}/api/auth/me`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
