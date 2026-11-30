import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Note } from "../src/server/types.js";
import { exportPaths, formatExportedLockedNote, rewriteLinks } from "../src/shared/export.js";
import { isValidFileKey } from "../src/shared/file-key.js";
import { LOCKED_NOTES_README_NAME, LOCKED_NOTES_README_TEXT } from "../src/shared/lock.js";
import { ApiClient } from "./lib/client.js";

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
  const noteFiles = exportPaths(notes);

  // Write notes with rewritten relative links. Locked notes go out as their encrypted
  // envelope; a token export never includes the lock wraps (see LOCKED-NOTES.txt).
  let locked = 0;
  for (const note of notes) {
    const relPath = noteFiles.get(note.id);
    if (!relPath) continue;
    const fullPath = join(opts.outDir, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    if (note.locked) {
      locked++;
      await writeFile(fullPath, formatExportedLockedNote(note), "utf8");
      continue;
    }
    const body = rewriteLinks(note.body, relPath, noteFiles);
    await writeFile(fullPath, body, "utf8");
  }
  if (locked > 0) {
    await mkdir(opts.outDir, { recursive: true });
    await writeFile(join(opts.outDir, LOCKED_NOTES_README_NAME), LOCKED_NOTES_README_TEXT, "utf8");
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
