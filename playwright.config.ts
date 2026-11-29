import { defineConfig } from "@playwright/test";

const port = process.env.E2E_PORT || "18791";

export default defineConfig({
  testDir: "./test/e2e",
  timeout: 45_000,
  retries: 0,
  use: {
    baseURL: `http://localhost:${port}`,
    channel: "chrome",
    headless: true,
    trace: "off",
    viewport: { width: 390, height: 844 },
  },
  webServer: {
    command: "node scripts/e2e-server.mjs",
    url: `http://localhost:${port}/api/auth/me`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
