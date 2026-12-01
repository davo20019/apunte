import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { NoteSummary } from "../../server/types.js";
import { api, errorText } from "../api.js";
import { cardSource, type PreviewLine, previewLines } from "../card-preview.js";
import { folderName, parentFolder, pathBelow } from "../folders.js";
import { IconClear, IconLock, IconPin, IconSearch, IconSparkle } from "../icons.js";
import { dismissInstallTip, install, installWay, showInstallTip } from "../install.js";
import { listLayout } from "../layout.js";
import { addPasskey, dismissPasskeyOffer, passkeyOffer } from "../passkey.js";
import { listHref, navigate } from "../router.js";
import { TEXT_SIZE_SCALES, textSize } from "../text-size.js";
import { BackButton, HeaderActions, NewNoteFab, Segments } from "./HomeHeader.js";

function parentLabel(folder: string): string {
  const parent = parentFolder(folder);
  return parent ? folderName(parent) : "Folders";
}

function parentHref(folder: string): string {
  const parent = parentFolder(folder);
  return parent ? listHref(parent) : "/folders";
}

interface ListProps {
  notes: NoteSummary[];
  /** Pinned notes, shown first under "Pinned"; empty while searching. */
  pinned: NoteSummary[];
  /** The folder on screen (with the folders below it), or null for every note. */
  folder: string | null;
  activeId: string | null;
  query: string;
  loading: boolean;
  hasMore: boolean;
  onQueryChange: (q: string) => void;
  onLoadMore: () => void;
  /** Runs the search on screen across every note, from inside a folder. */
  onSearchAll: () => void;
  /** The plan ended: notes can be read but not written. */
  lapsed?: boolean;
}

/** The notice shown once a plan has ended, with the button that starts a renewal. */
export function RenewBanner({ text }: { text?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRenew() {
    setError(null);
    setBusy(true);
    try {
      const { url } = await api.renew();
      window.location.assign(url);
    } catch (err) {
      setError(errorText(err, "Could not start the renewal. Try again."));
      setBusy(false);
    }
  }

  return (
    <div class="banner plan-banner" role="status">
      <span>{error ?? text ?? "Your plan ended. Renew to keep writing."}</span>
      <button type="button" class="btn" disabled={busy} onClick={() => void handleRenew()}>
        Renew
      </button>
    </div>
  );
}

/** Offered after a sign-in that used no passkey on this device. */
function PasskeyBanner() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleAdd() {
    setError(null);
    setBusy(true);
    try {
      await addPasskey("This device");
      passkeyOffer.value = false;
    } catch (err) {
      setError(
        errorText(err, "") ||
          (err instanceof Error && err.name === "NotAllowedError"
            ? "The passkey wasn't created. Try again."
            : "Could not add the passkey. Try again."),
      );
      setBusy(false);
    }
  }

  return (
    <div class="banner passkey-banner" role="status">
      <span>{error ?? "Sign in faster on this device."}</span>
      <span class="banner-actions">
        <button type="button" class="btn primary" disabled={busy} onClick={() => void handleAdd()}>
          Add passkey
        </button>
        <button type="button" class="btn" disabled={busy} onClick={dismissPasskeyOffer}>
          Not now
        </button>
      </span>
    </div>
  );
}

/** Shown once on a phone or tablet, until it's installed or dismissed. */
function InstallBanner() {
  const ios = installWay() === "ios";
  return (
    <div class="banner passkey-banner" role="status">
      <span>
        {ios
          ? "Add Apunte to your Home Screen: tap Share, then Add to Home Screen."
          : "Add Apunte to your home screen."}
      </span>
      <span class="banner-actions">
        {!ios && (
          <button
            type="button"
            class="btn primary"
            onClick={() => void install().then(dismissInstallTip)}
          >
            Install
          </button>
        )}
        <button type="button" class="btn" onClick={dismissInstallTip}>
          {ios ? "Got it" : "Not now"}
        </button>
      </span>
    </div>
  );
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) {
    return new Date(ts).toLocaleDateString(undefined, { weekday: "short" });
  }
  const date = new Date(ts);
  // Older than this year: the year matters ("Jun 13, 2022"), as imported notes go back years.
  return date.getFullYear() === new Date().getFullYear()
    ? date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** The note links on screen, in list order (a grid places them in columns). */
function noteLinks(root: HTMLElement | null): HTMLAnchorElement[] {
  return Array.from(root?.querySelectorAll<HTMLAnchorElement>("a[data-i]") ?? []).sort(
    (a, b) => Number(a.dataset.i) - Number(b.dataset.i),
  );
}

function openNote(id: string) {
  return (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(`/n/${id}`);
  };
}

function LockMark() {
  return (
    <span class="lock-mark" role="img" aria-label="Locked" title="Locked">
      <IconLock size={13} />
    </span>
  );
}

function PinMark() {
  return (
    <span class="pin-mark" role="img" aria-label="Pinned" title="Pinned">
      <IconPin size={13} />
    </span>
  );
}

function AgentMark() {
  return (
    <span
      class="agent-mark"
      role="img"
      title="Last edited by an agent"
      aria-label="Edited by an agent"
    >
      <IconSparkle />
    </span>
  );
}

const CARD_MIN = 220;
const CARD_GAP = 10;

/**
 * Two columns on a phone, dropping to one on very narrow screens or enlarged text so
 * card lines stay readable; wider screens fit as many ~220px columns as room allows.
 */
export function gridColumns(width: number, scale = 1): number {
  if (width > 0 && width < Math.round(350 * scale)) return 1;
  if (width <= 600) return 2;
  const min = Math.round(CARD_MIN * Math.min(scale, 1.2));
  return Math.max(2, Math.floor((width + CARD_GAP) / (min + CARD_GAP)));
}

function PreviewRow({ line }: { line: PreviewLine }) {
  if (line.kind === "task") {
    return (
      <div
        class={line.done ? "pl pl-task pl-done" : "pl pl-task"}
        data-indent={line.indent || undefined}
      >
        <span class="pl-box" aria-hidden="true" />
        <span class="pl-text">{line.text}</span>
      </div>
    );
  }
  if (line.kind === "bullet") {
    return (
      <div class="pl pl-bullet" data-indent={line.indent || undefined}>
        <span class="pl-marker" aria-hidden="true">
          {line.marker}
        </span>
        <span class="pl-text">{line.text}</span>
      </div>
    );
  }
  return <div class={line.kind === "heading" ? "pl pl-heading" : "pl"}>{line.text}</div>;
}

/** A run of notes under an optional label ("Pinned", "Others"), and its first note's index. */
interface Section {
  label: string | null;
  notes: NoteSummary[];
  offset: number;
}

/** Pinned notes first, then the rest under "Others"; one unlabelled run when nothing is pinned. */
function sectionsOf(pinned: NoteSummary[], notes: NoteSummary[]): Section[] {
  if (pinned.length === 0) return [{ label: null, notes, offset: 0 }];
  const sections: Section[] = [{ label: "Pinned", notes: pinned, offset: 0 }];
  if (notes.length > 0) sections.push({ label: "Others", notes, offset: pinned.length });
  return sections;
}

function SectionLabel({ label }: { label: string }) {
  return <h2 class="list-section-label">{label}</h2>;
}

interface NoteGridProps {
  sections: Section[];
  folder: string | null;
  activeId: string | null;
  hasMore: boolean;
  gridRef: RefObject<HTMLElement | null>;
  sentinelRef: RefObject<HTMLDivElement | null>;
  onKeyDown: (e: KeyboardEvent) => void;
}

/** The notes as cards in balanced columns, newest first along the top. */
function NoteGrid({
  sections,
  folder,
  activeId,
  hasMore,
  gridRef,
  sentinelRef,
  onKeyDown,
}: NoteGridProps) {
  const scale = TEXT_SIZE_SCALES[textSize.value];
  const [cols, setCols] = useState(2);

  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const measure = () => setCols(gridColumns(el.clientWidth, scale));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [gridRef, scale]);

  // Fade the bottom of a preview that was cut short, by lines left out or by wrapping.
  useLayoutEffect(() => {
    for (const body of gridRef.current?.querySelectorAll<HTMLElement>(".note-card-body") ?? []) {
      body.classList.toggle(
        "clipped",
        body.dataset.more !== undefined || body.scrollHeight > body.clientHeight + 1,
      );
    }
  });

  // Arrow keys move through the cards in list order, as in the rows.
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    el.addEventListener("keydown", onKeyDown);
    return () => el.removeEventListener("keydown", onKeyDown);
  }, [gridRef, onKeyDown]);

  const cards = useMemo(
    () => sections.map((sec) => sec.notes.map((note) => previewLines(cardSource(note)))),
    [sections],
  );

  return (
    <div ref={gridRef as RefObject<HTMLDivElement>} class="note-grid">
      {sections.map((sec, s) => {
        const secCards = cards[s] ?? [];
        // Each card goes to the shortest column so far, by a rough height in lines.
        const columns: number[][] = Array.from({ length: cols }, () => []);
        const heights = new Array<number>(cols).fill(0);
        secCards.forEach((card, i) => {
          let shortest = 0;
          for (let c = 1; c < cols; c++)
            if ((heights[c] ?? 0) < (heights[shortest] ?? 0)) shortest = c;
          columns[shortest]?.push(i);
          const title = sec.notes[i]?.title ?? "";
          heights[shortest] =
            (heights[shortest] ?? 0) + 3 + (title.length > 22 ? 1 : 0) + card.lines.length;
        });
        return (
          <div class="card-section" key={sec.label ?? "all"}>
            {sec.label && <SectionLabel label={sec.label} />}
            <div class="card-cols">
              {columns.map((col, c) => (
                <ul class="card-col" key={c}>
                  {col.map((i) => {
                    const note = sec.notes[i];
                    const card = secCards[i];
                    if (!note || !card) return null;
                    const path = pathBelow(note.path, folder);
                    return (
                      <li key={note.id}>
                        <a
                          class="note-card"
                          href={`/n/${note.id}`}
                          data-i={sec.offset + i}
                          aria-current={activeId === note.id ? "page" : undefined}
                          onClick={openNote(note.id)}
                        >
                          <div class="note-card-title">
                            {note.locked && <LockMark />}
                            {note.title}
                          </div>
                          {card.lines.length > 0 && (
                            <div class="note-card-body" data-more={card.more || undefined}>
                              {card.lines.map((line, n) => (
                                <PreviewRow key={n} line={line} />
                              ))}
                            </div>
                          )}
                          <div class="note-card-meta">
                            <span class="note-card-path">{path}</span>
                            {note.pinnedAt ? <PinMark /> : null}
                            {note.updatedBy !== "owner" && <AgentMark />}
                            <span>{formatRelativeTime(note.updatedAt)}</span>
                          </div>
                        </a>
                      </li>
                    );
                  })}
                </ul>
              ))}
            </div>
          </div>
        );
      })}
      {hasMore && <div ref={sentinelRef} class="load-more-sentinel" />}
    </div>
  );
}

function NoteRow({
  note,
  index,
  folder,
  activeId,
}: {
  note: NoteSummary;
  index: number;
  folder: string | null;
  activeId: string | null;
}) {
  const path = pathBelow(note.path, folder);
  const snippet = !note.locked && note.snippet ? note.snippet : "";
  // With nothing to show under it, the title may take the second line.
  const titleOnly = !path && !snippet;
  return (
    <li class="note-list-item">
      <a
        class={titleOnly ? "note-row title-only" : "note-row"}
        href={`/n/${note.id}`}
        data-i={index}
        aria-current={activeId === note.id ? "page" : undefined}
        onClick={openNote(note.id)}
      >
        <div class="note-row-top">
          <span class="note-row-title">
            {note.locked && <LockMark />}
            {note.title}
          </span>
          <span class="note-row-meta">
            {note.pinnedAt ? <PinMark /> : null}
            {note.updatedBy !== "owner" && <AgentMark />}
            <span>{formatRelativeTime(note.updatedAt)}</span>
          </span>
        </div>
        {!titleOnly && (
          <div class="note-row-sub">
            {path ? (
              <>
                <span class="note-row-path">{path}</span>
                {snippet ? ` · ${snippet}` : ""}
              </>
            ) : (
              snippet
            )}
          </div>
        )}
      </a>
    </li>
  );
}

/** A device with a mouse or trackpad, where the keyboard shortcut is worth naming. */
function hasFinePointer(): boolean {
  return (
    typeof matchMedia === "function" && matchMedia("(hover: hover) and (pointer: fine)").matches
  );
}

/** Set by the Folders screen's search field: focus search when the list shows. */
export const focusSearchNext = { value: false };

export function List({
  notes,
  pinned,
  folder,
  activeId,
  query,
  loading,
  hasMore,
  onQueryChange,
  onLoadMore,
  onSearchAll,
  lapsed,
}: ListProps) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const grid = listLayout.value === "grid";
  const sections = useMemo(() => sectionsOf(pinned, notes), [pinned, notes]);
  const empty = notes.length === 0 && pinned.length === 0;
  const searched = query.trim();

  useEffect(() => {
    if (!focusSearchNext.value) return;
    focusSearchNext.value = false;
    const input = searchRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        onLoadMore();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
    // Re-observed when the layout or the page changes: the sentinel moves, or is still in view.
  }, [hasMore, onLoadMore, grid, notes.length]);

  // Global keyboard shortcuts: Cmd/Ctrl+K or "/" focuses search; Alt+N creates a new note.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      // By key position too: on a Mac, Option+N types a dead key, not "n".
      if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        (e.code === "KeyN" || e.key.toLowerCase() === "n")
      ) {
        e.preventDefault();
        if (!lapsed) navigate("/new");
        return;
      }
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lapsed]);

  function handleSearchKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      if (query) {
        e.preventDefault();
        onQueryChange("");
      } else {
        searchRef.current?.blur();
      }
    } else if (e.key === "ArrowDown" && !empty) {
      e.preventDefault();
      noteLinks(listRef.current)[0]?.focus();
    }
  }

  function handleListKeyDown(e: KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = noteLinks(listRef.current);
    const idx = rows.indexOf(document.activeElement as HTMLAnchorElement);
    if (idx < 0) return;
    e.preventDefault();
    if (e.key === "ArrowDown") {
      rows[Math.min(idx + 1, rows.length - 1)]?.focus();
    } else if (idx === 0) {
      searchRef.current?.focus();
    } else {
      rows[idx - 1]?.focus();
    }
  }

  return (
    <aside class="pane-list" aria-label="Apuntes" data-layout={grid ? "grid" : "list"}>
      <header class="topbar topbar-list">
        {folder ? (
          <>
            <div class="list-header-row">
              <BackButton label={parentLabel(folder)} href={parentHref(folder)} />
              <HeaderActions lapsed={lapsed} layout fab />
            </div>
            <h1 class="list-heading list-heading-large" title={folder}>
              {folderName(folder)}
            </h1>
          </>
        ) : (
          <>
            <div class="list-header-row">
              <h1 class="list-heading">Apuntes</h1>
              <HeaderActions lapsed={lapsed} layout fab />
            </div>
            <Segments value="all" />
          </>
        )}
        <div class="search-wrap">
          <IconSearch class="search-icon" />
          <input
            ref={searchRef}
            class="search-input"
            type="search"
            placeholder="Search"
            aria-label="Search notes"
            value={query}
            onInput={(e) => onQueryChange(e.currentTarget.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {query ? (
            <button
              type="button"
              class="search-clear"
              aria-label="Clear search"
              onClick={() => {
                onQueryChange("");
                searchRef.current?.focus();
              }}
            >
              <IconClear />
            </button>
          ) : (
            <span class="search-kbd" aria-hidden="true">
              ⌘K
            </span>
          )}
        </div>
      </header>

      {lapsed && <RenewBanner />}
      {passkeyOffer.value ? <PasskeyBanner /> : !lapsed && showInstallTip() && <InstallBanner />}

      {empty ? (
        <div class="list-empty">
          {loading ? (
            "Loading…"
          ) : searched ? (
            <>
              <p class="list-empty-line">No notes match “{searched}”</p>
              {folder && (
                <button type="button" class="btn text-accent" onClick={onSearchAll}>
                  Search all folders
                </button>
              )}
            </>
          ) : folder ? (
            "No notes in this folder."
          ) : (
            <>
              <p class="list-empty-line">No notes yet.</p>
              {!lapsed && (
                <p class="list-empty-line list-empty-hint">
                  {hasFinePointer()
                    ? "Press + or Alt+N to write your first note."
                    : "Tap + to write your first note."}
                </p>
              )}
            </>
          )}
        </div>
      ) : grid ? (
        <NoteGrid
          sections={sections}
          folder={folder}
          activeId={activeId}
          hasMore={hasMore}
          gridRef={listRef}
          sentinelRef={sentinelRef}
          onKeyDown={handleListKeyDown}
        />
      ) : (
        <ul
          ref={listRef as RefObject<HTMLUListElement>}
          class="note-list"
          onKeyDown={handleListKeyDown}
        >
          {sections.map((sec) => [
            sec.label ? (
              <li class="list-section" key={`label-${sec.label}`}>
                <SectionLabel label={sec.label} />
              </li>
            ) : null,
            ...sec.notes.map((note, i) => (
              <NoteRow
                key={note.id}
                note={note}
                index={sec.offset + i}
                folder={folder}
                activeId={activeId}
              />
            )),
          ])}
          {hasMore && (
            <li>
              <div ref={sentinelRef} class="load-more-sentinel" />
            </li>
          )}
        </ul>
      )}
      {!lapsed && <NewNoteFab />}
    </aside>
  );
}
