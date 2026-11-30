import { useEffect, useRef, useState } from "preact/hooks";
import type { NoteSummary } from "../../server/types.js";
import { api, errorText } from "../api.js";
import { folderName, parentFolder, pathBelow } from "../folders.js";
import { IconClear, IconLock, IconSearch, IconSparkle } from "../icons.js";
import { dismissInstallTip, install, installWay, showInstallTip } from "../install.js";
import { addPasskey, dismissPasskeyOffer, passkeyOffer } from "../passkey.js";
import { listHref, navigate } from "../router.js";
import { BackButton, HeaderActions, Segments } from "./HomeHeader.js";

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
  /** The folder on screen (with the folders below it), or null for every note. */
  folder: string | null;
  activeId: string | null;
  query: string;
  loading: boolean;
  hasMore: boolean;
  onQueryChange: (q: string) => void;
  onLoadMore: () => void;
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

/** Set by the Folders screen's search field: focus search when the list shows. */
export const focusSearchNext = { value: false };

export function List({
  notes,
  folder,
  activeId,
  query,
  loading,
  hasMore,
  onQueryChange,
  onLoadMore,
  lapsed,
}: ListProps) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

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
  }, [hasMore, onLoadMore]);

  // Global keyboard shortcuts: Cmd/Ctrl+K or "/" focuses search; Alt+N creates a new note.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "n") {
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
    } else if (e.key === "ArrowDown" && notes.length > 0) {
      e.preventDefault();
      const firstLink = listRef.current?.querySelector<HTMLAnchorElement>(".note-row");
      firstLink?.focus();
    }
  }

  function handleListKeyDown(e: KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLAnchorElement>(".note-row") ?? [],
    );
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
    <aside class="pane-list" aria-label="Apuntes">
      <header class="topbar topbar-list">
        {folder ? (
          <>
            <div class="list-header-row">
              <BackButton label={parentLabel(folder)} href={parentHref(folder)} />
              <HeaderActions lapsed={lapsed} />
            </div>
            <h1 class="list-heading list-heading-large" title={folder}>
              {folderName(folder)}
            </h1>
          </>
        ) : (
          <>
            <div class="list-header-row">
              <h1 class="list-heading">Apuntes</h1>
              <HeaderActions lapsed={lapsed} />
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

      {notes.length === 0 ? (
        <div class="list-empty">
          {loading
            ? "Loading…"
            : query.trim()
              ? "No matching notes."
              : folder
                ? "No notes in this folder."
                : "No notes yet."}
        </div>
      ) : (
        <ul ref={listRef} class="note-list" onKeyDown={handleListKeyDown}>
          {notes.map((note) => {
            const isAgent = note.updatedBy !== "owner";
            const path = pathBelow(note.path, folder);
            return (
              <li class="note-list-item" key={note.id}>
                <a
                  class="note-row"
                  href={`/n/${note.id}`}
                  aria-current={activeId === note.id ? "page" : undefined}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigate(`/n/${note.id}`);
                  }}
                >
                  <div class="note-row-top">
                    <span class="note-row-title">
                      {note.locked && (
                        <span class="lock-mark" role="img" aria-label="Locked" title="Locked">
                          <IconLock size={13} />
                        </span>
                      )}
                      {note.title}
                    </span>
                    <span class="note-row-meta">
                      {isAgent && (
                        <span
                          class="agent-mark"
                          role="img"
                          title="Last edited by an agent"
                          aria-label="Edited by an agent"
                        >
                          <IconSparkle />
                        </span>
                      )}
                      <span>{formatRelativeTime(note.updatedAt)}</span>
                    </span>
                  </div>
                  <div class="note-row-sub">
                    {path ? (
                      <>
                        <span class="note-row-path">{path}</span>
                        {!note.locked && note.snippet ? ` · ${note.snippet}` : ""}
                      </>
                    ) : (
                      (!note.locked && note.snippet) || "\u00A0"
                    )}
                  </div>
                </a>
              </li>
            );
          })}
          {hasMore && (
            <li>
              <div ref={sentinelRef} class="load-more-sentinel" />
            </li>
          )}
        </ul>
      )}
    </aside>
  );
}
