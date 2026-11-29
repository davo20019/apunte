import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";

function copyStaticPwaFiles() {
  return {
    name: "copy-pwa-files",
    closeBundle() {
      const srcDir = path.resolve(__dirname, "src/web");
      const outDir = path.resolve(__dirname, "dist/web");
      for (const rel of ["manifest.webmanifest", "sw.js", "icons", "_headers"]) {
        const from = path.join(srcDir, rel);
        const to = path.join(outDir, rel);
        if (fs.existsSync(from)) {
          fs.cpSync(from, to, { recursive: true });
        }
      }
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, "src/web"),
  publicDir: false,
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "preact",
  },
  build: {
    outDir: path.resolve(__dirname, "dist/web"),
    emptyOutDir: true,
    target: "es2022",
  },
  server: {
    proxy: {
      "/api/": "http://127.0.0.1:8787",
      "/files/": "http://127.0.0.1:8787",
      "/mcp": "http://127.0.0.1:8787",
    },
  },
  plugins: [copyStaticPwaFiles()],
});
