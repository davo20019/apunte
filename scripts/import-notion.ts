import { pathToFileURL } from "node:url";
import { ApiClient } from "./lib/client";
import { planImport, readExport } from "./lib/notion";

const BATCH = 10;

export interface ImportOptions {
  source: string;
  client: ApiClient;
  force?: boolean;
  dryRun?: boolean;
  log?: (msg: string) => void;
}

export interface ImportResult {
  importedNotes: number;
  importedFiles: number;
  skipped: number;
  skippedLocked: number;
  failed: string[];
}

async function inBatches<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH) {
    await Promise.all(items.slice(i, i + BATCH).map(run));
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runImport(opts: ImportOptions): Promise<ImportResult> {
  const log = opts.log ?? ((msg: string) => console.log(msg));
  const plan = planImport(await readExport(opts.source));
  const result: ImportResult = {
    importedNotes: 0,
    importedFiles: 0,
    skipped: 0,
    skippedLocked: 0,
    failed: [],
  };

  for (const entry of plan.skipped) log(`Not imported: ${entry.path} (${entry.reason})`);

  if (opts.dryRun) {
    for (const file of plan.files) log(`Would upload file ${file.key}`);
    for (const note of plan.notes) {
      const title = note.body.split("\n", 1)[0]?.replace(/^# /, "") ?? "";
      log(`Would import note ${note.path ? `${note.path}/` : ""}${title} (${note.id})`);
    }
    log(`Dry run: would import ${plan.notes.length} notes, ${plan.files.length} files.`);
    return result;
  }

  await inBatches(plan.files, async (file) => {
    try {
      await opts.client.putFile(file.key, file.data, file.contentType);
      result.importedFiles++;
    } catch (error) {
      result.failed.push(`${file.key}: ${errorText(error)}`);
    }
  });

  await inBatches(plan.notes, async (note) => {
    const title = note.body.split("\n", 1)[0]?.replace(/^# /, "") ?? "";
    const label = `${note.path ? `${note.path}/` : ""}${title} (${note.id})`;
    try {
      const outcome = await opts.client.putNoteOutcome(
        note.id,
        {
          body: note.body,
          version: 0,
          path: note.path,
          source: "notion",
          sourceRef: note.sourceRef,
          ...(note.createdAt !== undefined ? { createdAt: note.createdAt } : {}),
          ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {}),
        },
        opts.force,
      );
      if (outcome === "exists") result.skipped++;
      else if (outcome === "locked") {
        result.skippedLocked++;
        log(`Skipped locked note ${label}`);
      } else result.importedNotes++;
    } catch (error) {
      result.failed.push(`${label}: ${errorText(error)}`);
    }
  });

  log(
    `Imported ${result.importedNotes} notes, ${result.importedFiles} files. ` +
      `Skipped ${result.skipped} (already there)` +
      (result.skippedLocked > 0 ? `, ${result.skippedLocked} locked` : "") +
      `. Failed ${result.failed.length}.`,
  );
  for (const failure of result.failed) log(failure);
  return result;
}

const USAGE =
  "Usage: npm run import:notion -- <zip or folder> --url <base> --token <write token> [--force] [--dry-run]";

async function main(argv: string[]): Promise<number> {
  let source: string | undefined;
  let url = process.env.APUNTE_URL;
  let token = process.env.APUNTE_TOKEN;
  let force = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--url") url = argv[++i];
    else if (arg === "--token") token = argv[++i];
    else if (arg === "--force") force = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      return 0;
    } else if (arg.startsWith("--") || source !== undefined) {
      console.error(`Unexpected argument: ${arg}\n${USAGE}`);
      return 2;
    } else source = arg;
  }
  if (!source || (!dryRun && (!url || !token))) {
    console.error(USAGE);
    return 2;
  }
  const client = new ApiClient(url ?? "http://localhost", token ?? "");
  const result = await runImport({ source, client, force, dryRun });
  return result.failed.length > 0 ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(errorText(error));
      process.exitCode = 1;
    },
  );
}
