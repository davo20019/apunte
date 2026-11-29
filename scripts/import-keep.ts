import { pathToFileURL } from "node:url";
import { ApiClient } from "./lib/client";
import {
  executeImportPlan,
  type ImportOptions,
  type ImportResult,
  parseImportArgs,
} from "./lib/import-common";
import { planKeepImport, readKeepExport } from "./lib/keep";

export interface KeepImportOptions extends ImportOptions {
  includeTrashed?: boolean;
}

export async function runKeepImport(opts: KeepImportOptions): Promise<ImportResult> {
  const plan = planKeepImport(await readKeepExport(opts.source), {
    includeTrashed: opts.includeTrashed,
  });
  return executeImportPlan(plan, {
    sourceName: "keep",
    client: opts.client,
    force: opts.force,
    dryRun: opts.dryRun,
    log: opts.log,
  });
}

const USAGE =
  "Usage: npm run import:keep -- <takeout zip or folder> --url <base> --token <write token> [--force] [--dry-run] [--include-trashed]";

async function main(argv: string[]): Promise<number> {
  const parsed = parseImportArgs(argv, USAGE, ["--include-trashed"]);
  if (parsed.kind === "help") {
    console.log(USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    console.error(parsed.message);
    return 2;
  }
  const client = new ApiClient(parsed.url, parsed.token);
  const result = await runKeepImport({
    source: parsed.source,
    client,
    force: parsed.force,
    dryRun: parsed.dryRun,
    includeTrashed: Boolean(parsed.flags["--include-trashed"]),
  });
  return result.failed.length > 0 ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
