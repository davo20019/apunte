import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const LIMIT_BYTES = 60 * 1024;
const distDir = path.resolve(process.cwd(), "dist/web");
const htmlPath = path.join(distDir, "index.html");

if (!fs.existsSync(htmlPath)) {
  console.error("Missing dist/web/index.html. Run `npm run build` first.");
  process.exit(1);
}

const html = fs.readFileSync(htmlPath, "utf8");
const refs = new Set();

for (const match of html.matchAll(/<script[^>]+src="([^"]+)"/g)) {
  if (match[1]?.endsWith(".js")) refs.add(match[1]);
}
for (const match of html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)) {
  if (match[1]?.endsWith(".js")) refs.add(match[1]);
}

let totalGzip = 0;
for (const ref of refs) {
  const filePath = path.join(distDir, ref.replace(/^\//, ""));
  if (!fs.existsSync(filePath)) {
    console.error(`Referenced JS file not found: ${filePath}`);
    process.exit(1);
  }
  const raw = fs.readFileSync(filePath);
  const gz = zlib.gzipSync(raw, { level: 9 }).byteLength;
  totalGzip += gz;
  console.log(`  ${ref}: ${(gz / 1024).toFixed(2)} KB gzip`);
}

console.log(
  `First-load JS total: ${(totalGzip / 1024).toFixed(2)} KB gzip (budget: ${(LIMIT_BYTES / 1024).toFixed(0)} KB)`,
);

if (totalGzip > LIMIT_BYTES) {
  console.error("Exceeded 60 KB gzipped first-load JS budget.");
  process.exit(1);
}
