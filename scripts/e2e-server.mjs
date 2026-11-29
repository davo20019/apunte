import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Starts a local worker for the end-to-end tests on a fresh database.
// E2E_HOSTED=1 starts it in hosted mode with the in-memory billing and mail fakes.
const root = process.cwd();
const hosted = process.env.E2E_HOSTED === "1";
const stateDir =
  process.env.E2E_STATE_DIR ||
  path.join(root, ".wrangler", hosted ? "e2e-state-hosted" : "e2e-state");
const port = process.env.E2E_PORT || (hosted ? "18792" : "18791");

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Playwright may start both servers at once, and two builds would write over each
// other in dist/web. Whoever takes the lock builds; the other waits and uses that build.
function buildOnce() {
  const lock = path.join(root, ".wrangler", "e2e-build.lock");
  const pidFile = path.join(lock, "pid");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
    } catch {
      let owner = Number.NaN;
      try {
        owner = Number(fs.readFileSync(pidFile, "utf8"));
      } catch {
        // The owner has not written its pid yet, or has just finished.
      }
      if (Number.isInteger(owner) && !alive(owner)) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error("Timed out waiting for the other build.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      if (!fs.existsSync(lock) && fs.existsSync(path.join(root, "dist", "web", "index.html"))) {
        return;
      }
      continue;
    }
    try {
      fs.writeFileSync(pidFile, String(process.pid));
      execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
    return;
  }
}

fs.rmSync(stateDir, { recursive: true, force: true });

if (process.env.E2E_SKIP_BUILD !== "1") buildOnce();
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

const vars = ["SETUP_CODE:test-setup"];
if (hosted) {
  vars.push(
    "HOSTED:1",
    "HOSTED_FAKE:1",
    `APP_URL:http://localhost:${port}`,
    "PRICE_LABEL:$12 a year",
  );
}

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
    ...vars.flatMap((v) => ["--var", v]),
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
