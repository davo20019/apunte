import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { exportFileName } from "../src/server/routes/export.js";
import { isValidFileKey } from "../src/server/routes/files.js";
import type { Note } from "../src/server/types.js";
import { ApiClient } from "./lib/client.js";

const LINK_RE = /\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)(\s+"[^"]*")?\)/g;

export function rewriteLinks(
  body: string,
  notePath: string,
  noteFiles: Map<string, string>,
): string {
  const fromDir = posix.dirname(notePath);
  return body.replace(LINK_RE, (whole, target: string, title: string | undefined) => {
    if (target.startsWith("/files/")) {
      const key = target.slice("/files/".length);
      if (!key) return whole;
      const rel = posix.relative(fromDir, `files/${key}`);
      return `](${rel}${title ?? ""})`;
    }
    if (target.startsWith("/n/")) {
      const id = target.slice("/n/".length);
      const dest = noteFiles.get(id);
      if (!dest) return whole;
      const rel = posix.relative(fromDir, dest);
      return `](${rel}${title ?? ""})`;
    }
    return whole;
  });
}

export interface ExportOptions {
  client: ApiClient;
  outDir: string;
  log?: (msg: string) => void;
}

export async function runExport(opts: ExportOptions): Promise<{ notes: number; files: number }> {
  const log = opts.log ?? ((msg: string) => console.log(msg));

  // Collect all note summaries via cursor pagination
  const noteIds: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await opts.client.listNotes(cursor);
    for (const summary of page.notes) noteIds.push(summary.id);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  // Fetch full notes in batches of 10
  const notes: Note[] = [];
  for (let i = 0; i < noteIds.length; i += 10) {
    const batch = noteIds.slice(i, i + 10);
    const fetched = await Promise.all(batch.map((id) => opts.client.getNote(id)));
    notes.push(...fetched);
  }

  // Map every note id to its relative export path under notes/
  const noteFiles = new Map<string, string>();
  for (const note of notes) {
    noteFiles.set(note.id, `notes/${exportFileName(note)}`);
  }

  // Write notes with rewritten relative links
  for (const note of notes) {
    const relPath = noteFiles.get(note.id);
    if (!relPath) continue;
    const fullPath = join(opts.outDir, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    const body = rewriteLinks(note.body, relPath, noteFiles);
    await writeFile(fullPath, body, "utf8");
  }

  // Collect all file keys via cursor pagination
  const fileKeys: string[] = [];
  let fileCursor: string | undefined;
  do {
    const page = await opts.client.listFiles(fileCursor);
    for (const key of page.keys) fileKeys.push(key);
    fileCursor = page.nextCursor ?? undefined;
  } while (fileCursor);

  // Download and write files in batches of 10
  let writtenFiles = 0;
  for (let i = 0; i < fileKeys.length; i += 10) {
    const batch = fileKeys.slice(i, i + 10);
    await Promise.all(
      batch.map(async (key) => {
        if (!isValidFileKey(key)) return;
        const data = await opts.client.getFile(key);
        const fullPath = join(opts.outDir, "files", key);
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, data);
        writtenFiles++;
      }),
    );
  }

  log(`Exported ${notes.length} notes, ${writtenFiles} files to ${opts.outDir}.`);
  return { notes: notes.length, files: writtenFiles };
}

const USAGE = "Usage: npm run export -- --url <base> --token <token> --out <folder>";

async function main(argv: string[]): Promise<number> {
  let url = process.env.APUNTE_URL;
  let token = process.env.APUNTE_TOKEN;
  let outDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--url") url = argv[++i];
    else if (arg === "--token") token = argv[++i];
    else if (arg === "--out") outDir = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      return 0;
    } else {
      console.error(`Unexpected argument: ${arg}\n${USAGE}`);
      return 2;
    }
  }

  if (!url || !token || !outDir) {
    console.error(USAGE);
    return 2;
  }

  const client = new ApiClient(url, token);
  await runExport({ client, outDir });
  return 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
