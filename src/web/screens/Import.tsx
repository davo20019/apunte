import { useState } from "preact/hooks";
import { api } from "../api.js";
import { useBusyGuard } from "../busy.js";
import { IconBack } from "../icons.js";
import { MAX_IMPORT_BYTES, readExportFile } from "../import/read.js";
import {
  type ChosenExport,
  type ImportOutcome,
  type ImportProgress,
  planChosen,
  runImport,
  type StopReason,
} from "../import/run.js";
import { navigate } from "../router.js";

// Loaded on demand from Settings: the parsers and the unzipper stay out of the first load.

const STOP_TEXT: Record<StopReason, string> = {
  plan_ended: "Your plan ended. Renew to import notes.",
  note_limit: "Import stopped at the 10,000 note limit; delete notes you no longer need first.",
  storage_full: "Import stopped because file storage is full.",
  network: "Import stopped. Run it again to continue; finished notes are skipped.",
};

type State =
  | { kind: "idle" }
  | { kind: "reading" }
  | { kind: "running"; progress: ImportProgress }
  | { kind: "done"; outcome: ImportOutcome | null };

function progressText(p: ImportProgress): string {
  if (p.filesDone < p.filesTotal && p.notesDone === 0) {
    return `Uploading files, ${p.filesDone} of ${p.filesTotal}`;
  }
  return `Imported ${p.notesDone} of ${p.notesTotal} notes`;
}

/** Every note id and file key already in the account. */
async function existingItems(): Promise<{ notes: Set<string>; files: Set<string> }> {
  const notes = new Set<string>();
  const files = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await api.list(undefined, cursor);
    for (const n of page.notes) notes.add(n.id);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  do {
    const page = await api.listFiles(cursor);
    for (const key of page.keys) files.add(key);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return { notes, files };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function Import({ onImported }: { onImported: () => void }) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const [problems, setProblems] = useState<string[]>([]);
  const busy = state.kind === "reading" || state.kind === "running";
  useBusyGuard(busy);

  async function handleFiles(list: FileList | null) {
    const files = list ? [...list] : [];
    if (files.length === 0 || busy) return;
    setProblems([]);
    const total = files.reduce((n, f) => n + f.size, 0);
    if (total > MAX_IMPORT_BYTES) {
      setState({ kind: "idle" });
      setProblems([
        "These files are over 500 MB, too big to import here; use the command-line importer described in the README.",
      ]);
      return;
    }

    setState({ kind: "reading" });
    const found: string[] = [];
    const chosen: ChosenExport[] = [];
    for (const file of files) {
      try {
        chosen.push({ name: file.name, entries: await readExportFile(file, file.name) });
      } catch {
        found.push(`Could not read ${file.name}; download the export again and retry.`);
      }
    }
    const { plans, unknown } = planChosen(chosen);
    for (const name of unknown) found.push(`${name} is not a Notion, Evernote or Keep export.`);
    setProblems(found);
    if (plans.length === 0) {
      setState({ kind: "idle" });
      return;
    }

    try {
      const outcome = await runImport(
        plans,
        { putNote: api.importNote, putFile: api.putFile, existing: existingItems },
        (progress) => setState({ kind: "running", progress }),
      );
      setState({ kind: "done", outcome });
      if (outcome.imported > 0) onImported();
    } catch {
      setState({ kind: "done", outcome: null });
    }
  }

  const outcome = state.kind === "done" ? state.outcome : null;

  return (
    <main class="pane-detail">
      <header class="topbar">
        <button
          type="button"
          class="icon-btn"
          aria-label="Back to settings"
          onClick={() => navigate("/settings")}
        >
          <IconBack />
        </button>
        <span class="topbar-title">Import notes</span>
      </header>

      <div class="settings-screen">
        <p class="import-text">
          Choose a Notion export (.zip), Evernote notebooks (.enex) or a Google Takeout .zip with
          Keep. Pick every part if your export came in several.
        </p>

        <label class={`btn primary import-pick${busy ? " is-busy" : ""}`}>
          <input
            type="file"
            multiple
            accept=".zip,.enex"
            class="import-input"
            disabled={busy}
            onChange={(e) => {
              const input = e.currentTarget;
              void handleFiles(input.files).finally(() => {
                input.value = "";
              });
            }}
          />
          {state.kind === "done" ? "Import more" : "Choose files"}
        </label>

        <div class="import-status" aria-live="polite">
          {state.kind === "reading" && <p>Reading files…</p>}
          {state.kind === "running" && (
            <>
              <p>{progressText(state.progress)}</p>
              <p class="import-muted">Keep this screen open until it finishes.</p>
            </>
          )}
          {state.kind === "done" && !outcome && <p class="error-text">{STOP_TEXT.network}</p>}
          {outcome && (
            <>
              {outcome.stopped && (
                <p class="error-text" role="alert">
                  {STOP_TEXT[outcome.stopped]}
                </p>
              )}
              <p>
                {outcome.stopped ? "So far: imported " : "Done. Imported "}
                {plural(outcome.imported, "note", "notes")}.
              </p>
              {outcome.existing > 0 && (
                <p class="import-muted">
                  Skipped {plural(outcome.existing, "note", "notes")} already in Apunte.
                </p>
              )}
              {outcome.failed.length > 0 && (
                <>
                  <p class="import-muted">
                    {plural(outcome.failed.length, "item", "items")} could not be imported:
                  </p>
                  <ul class="import-failed">
                    {outcome.failed.map((f) => (
                      <li key={f.label}>
                        {f.label}: {f.reason}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
          {problems.map((p) => (
            <p key={p} class="error-text">
              {p}
            </p>
          ))}
        </div>
      </div>
    </main>
  );
}
