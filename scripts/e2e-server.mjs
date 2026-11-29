import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const stateDir = path.join(root, ".wrangler", "e2e-state");

fs.rmSync(stateDir, { recursive: true, force: true });

execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
execFileSync(
  "npx",
  [
    "wrangler",
    "d1",
    "migrations",
    "apply",
    "apunte",
    "--local",
    "--config",
    "wrangler.example.jsonc",
    "--persist-to",
    stateDir,
  ],
  { cwd: root, stdio: "inherit" },
);

const port = process.env.E2E_PORT || "18791";
const wranglerBin = path.join(root, "node_modules", ".bin", "wrangler");
const child = spawn(
  wranglerBin,
  [
    "dev",
    "--local",
    "--config",
    "wrangler.example.jsonc",
    "--persist-to",
    stateDir,
    "--port",
    port,
    "--ip",
    "127.0.0.1",
    "--show-interactive-dev-session=false",
    "--var",
    "SETUP_CODE:test-setup",
  ],
  { cwd: root, stdio: "inherit" },
);

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    child.kill(sig);
    process.exit(0);
  });
}

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
