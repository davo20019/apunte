import { readdir, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  addEntry,
  addZip,
  errorText,
  type ImportPlan,
  type PlannedNote,
  type ReadState,
} from "../../src/shared/import/common";
import type { ApiClient } from "./client";

// The Node side of the import scripts: reading an export from disk, sending a plan to the API,
// and argument parsing. Planning and the helpers it uses live in src/shared/import/ so the web
// app imports with exactly the same ids and keys.

export * from "../../src/shared/import/common";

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
  /** Notes already there and locked: never overwritten, even with --force. */
  skippedLocked: number;
  failed: string[];
}

async function addDir(state: ReadState, dir: string, prefix: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__MACOSX") await addDir(state, full, `${prefix}${entry.name}/`);
    } else if (entry.isFile()) {
      addEntry(state, prefix + entry.name, new Uint8Array(await readFile(full)), 0);
    }
  }
}

/**
 * Reads an export into relative path -> bytes. A folder is read recursively, a .zip is unpacked,
 * and any other file (.enex, .json, ...) comes back as a single entry under its base name.
 * Inner .zip files are unpacked in place unless `unpackInnerZips` is false.
 */
export async function readExportSource(
  sourcePath: string,
  opts?: { unpackInnerZips?: boolean },
): Promise<Map<string, Uint8Array>> {
  const state: ReadState = { out: new Map(), unpackInnerZips: opts?.unpackInnerZips ?? true };
  const info = await stat(sourcePath);
  if (info.isDirectory()) {
    await addDir(state, sourcePath, "");
  } else if (/\.zip$/i.test(sourcePath)) {
    addZip(state, "", new Uint8Array(await readFile(sourcePath)), 0);
  } else {
    const name = posix.basename(sourcePath.replace(/\\/g, "/"));
    state.out.set(name, new Uint8Array(await readFile(sourcePath)));
  }
  return state.out;
}

const BATCH = 10;

async function inBatches<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH) {
    await Promise.all(items.slice(i, i + BATCH).map(run));
  }
}

function noteLabel(note: PlannedNote): string {
  const title = note.body.split("\n", 1)[0]?.replace(/^# /, "") ?? "";
  return `${note.path ? `${note.path}/` : ""}${title} (${note.id})`;
}

/** Uploads a plan: files first (so notes never link to missing files), then notes. */
export async function executeImportPlan(
  plan: ImportPlan,
  opts: {
    sourceName: string;
    client: ApiClient;
    force?: boolean;
    dryRun?: boolean;
    log?: (msg: string) => void;
  },
): Promise<ImportResult> {
  const log = opts.log ?? ((msg: string) => console.log(msg));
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
    for (const note of plan.notes) log(`Would import note ${noteLabel(note)}`);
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
    try {
      const outcome = await opts.client.putNoteOutcome(
        note.id,
        {
          body: note.body,
          version: 0,
          path: note.path,
          source: opts.sourceName,
          sourceRef: note.sourceRef,
          ...(note.createdAt !== undefined ? { createdAt: note.createdAt } : {}),
          ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {}),
        },
        opts.force,
      );
      if (outcome === "exists") result.skipped++;
      else if (outcome === "locked") {
        result.skippedLocked++;
        log(`Skipped locked note ${noteLabel(note)}`);
      } else result.importedNotes++;
    } catch (error) {
      result.failed.push(`${noteLabel(note)}: ${errorText(error)}`);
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

export type ParsedImportArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "ok";
      source: string;
      url: string;
      token: string;
      force: boolean;
      dryRun: boolean;
      /** Every flag in `extraBoolFlags`, keyed exactly as listed (e.g. "--include-trashed"). */
      flags: Record<string, boolean>;
    };

/**
 * Parses `<source> [--url <base>] [--token <token>] [--force] [--dry-run] [extra flags]`.
 * `--url` and `--token` fall back to APUNTE_URL and APUNTE_TOKEN; both are needed unless
 * `--dry-run` is given. `--url=<base>` and `--token=<token>` work too.
 */
export function parseImportArgs(
  argv: string[],
  usage: string,
  extraBoolFlags: readonly string[] = [],
): ParsedImportArgs {
  let source: string | undefined;
  let url = process.env.APUNTE_URL || undefined;
  let token = process.env.APUNTE_TOKEN || undefined;
  let force = false;
  let dryRun = false;
  const flags: Record<string, boolean> = {};
  for (const flag of extraBoolFlags) flags[flag] = false;
  const error = (problem: string): ParsedImportArgs => ({
    kind: "error",
    message: `${problem}\n${usage}`,
  });

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name === "--url" || name === "--token") {
      let value: string | undefined;
      if (eq !== -1) value = arg.slice(eq + 1);
      else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          value = next;
          i++;
        }
      }
      if (!value) return error(`Missing value for ${name}`);
      if (name === "--url") url = value;
      else token = value;
    } else if (arg === "--force") force = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") return { kind: "help" };
    else if (Object.hasOwn(flags, arg)) flags[arg] = true;
    else if (arg.startsWith("-") || source !== undefined) {
      return error(`Unexpected argument: ${arg}`);
    } else source = arg;
  }

  if (!source) return error("Missing <source>");
  if (!dryRun && !url) return error("Missing --url (or APUNTE_URL)");
  if (!dryRun && !token) return error("Missing --token (or APUNTE_TOKEN)");
  return {
    kind: "ok",
    source,
    url: url ?? "http://localhost",
    token: token ?? "",
    force,
    dryRun,
    flags,
  };
}
