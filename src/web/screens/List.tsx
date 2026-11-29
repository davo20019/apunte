import { useEffect, useRef } from "preact/hooks";
import type { NoteSummary } from "../../server/types.js";
import { navigate } from "../router.js";

interface ListProps {
  notes: NoteSummary[];
  activeId: string | null;
  query: string;
  loading: boolean;
  hasMore: boolean;
  onQueryChange: (q: string) => void;
  onLoadMore: () => void;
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
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function List({
  notes,
  activeId,
  query,
  loading,
  hasMore,
  onQueryChange,
  onLoadMore,
}: ListProps) {
  const sentinelRef = useRef<HTMLDivElement>(null);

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

  return (
    <aside class="pane-list" aria-label="Notes">
      <header class="topbar">
        <input
          class="search-input"
          type="search"
          placeholder="Search"
          aria-label="Search notes"
          value={query}
          onInput={(e) => onQueryChange(e.currentTarget.value)}
        />
        <button
          type="button"
          class="icon-btn"
          aria-label="Settings"
          title="Settings"
          onClick={() => navigate("/settings")}
        >
          ⚙
        </button>
        <button
          type="button"
          class="icon-btn accent"
          aria-label="New note"
          title="New note"
          onClick={() => navigate("/new")}
        >
          +
        </button>
      </header>

      {notes.length === 0 ? (
        <div class="list-empty">
          {loading ? "Loading…" : query.trim() ? "No matching notes." : "No notes yet."}
        </div>
      ) : (
        <ul class="note-list">
          {notes.map((note) => {
            const isAgent = note.updatedBy !== "owner";
            const subText = note.path ?? note.snippet;
            return (
              <li key={note.id}>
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
                    <span class="note-row-title">{note.title}</span>
                    {isAgent && (
                      <span
                        class="agent-mark"
                        role="img"
                        title="Last edited by an agent"
                        aria-label="Edited by an agent"
                      >
                        ✦
                      </span>
                    )}
                  </div>
                  <div class="note-row-sub">
                    <span class="note-row-snippet">{subText || "\u00A0"}</span>
                    <span class="note-row-time">{formatRelativeTime(note.updatedAt)}</span>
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
