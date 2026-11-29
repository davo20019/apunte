import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { Note, TrashedNote } from "../../server/types.js";
import { ApiError, api, errorCode, errorText } from "../api.js";
import { setCachedNote } from "../cache.js";
import { IconBack, IconMark } from "../icons.js";
import { renderSafeMarkdown } from "../markdown.js";
import { navigate } from "../router.js";
import { daysLeft } from "../trash.js";
import { RenewBanner } from "./List.js";

interface TrashProps {
  /** The deleted note open on the right (or full screen on a phone), if any. */
  id: string | null;
  /** The plan ended: deleted notes can be read but not restored. */
  lapsed?: boolean;
  onRestored: (note: Note) => void;
}

function open(e: MouseEvent, href: string) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(href);
}

/** Recently deleted: the list of deleted notes, and the one open, read-only. */
export function Trash({ id, lapsed, onRestored }: TrashProps) {
  const [notes, setNotes] = useState<TrashedNote[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const loadingMoreRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .trash()
      .then((res) => {
        if (cancelled) return;
        setNotes(res.notes);
        setNextCursor(res.nextCursor);
      })
      .catch(() => {
        if (!cancelled) setNotes((n) => n ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    try {
      const res = await api.trash(nextCursor);
      setNotes((prev) => {
        const seen = new Set((prev ?? []).map((n) => n.id));
        return [...(prev ?? []), ...res.notes.filter((n) => !seen.has(n.id))];
      });
      setNextCursor(res.nextCursor);
    } catch {
      // Scrolling again retries.
    } finally {
      loadingMoreRef.current = false;
    }
  }, [nextCursor]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !nextCursor || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void loadMore();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [nextCursor, loadMore]);

  function handleRestored(note: Note) {
    setNotes((prev) => prev?.filter((n) => n.id !== note.id) ?? null);
    onRestored(note);
  }

  const now = Date.now();

  return (
    <>
      <aside class="pane-list" aria-label="Recently deleted">
        <header class="topbar topbar-list">
          <div class="list-header-row">
            <div class="list-title">
              <button
                type="button"
                class="icon-btn back-btn"
                aria-label="Folders"
                title="Folders"
                onClick={() => navigate("/folders")}
              >
                <IconBack />
              </button>
              <h1 class="list-heading">Recently deleted</h1>
            </div>
          </div>
        </header>
        <p class="trash-note">Notes are erased 30 days after you delete them.</p>
        {notes === null ? (
          <div class="list-empty">Loading…</div>
        ) : notes.length === 0 ? (
          <div class="list-empty">No recently deleted notes.</div>
        ) : (
          <ul class="note-list">
            {notes.map((note) => {
              const href = `/trash/${note.id}`;
              return (
                <li class="note-list-item" key={note.id}>
                  <a
                    class="note-row"
                    href={href}
                    aria-current={id === note.id ? "page" : undefined}
                    onClick={(e) => open(e, href)}
                  >
                    <div class="note-row-top">
                      <span class="note-row-title">{note.title}</span>
                      <span class="note-row-meta">{daysLeft(note.deletedAt, now)}</span>
                    </div>
                    <div class="note-row-sub">
                      {note.path ? (
                        <>
                          <span class="note-row-path">{note.path}</span>
                          {note.snippet ? ` · ${note.snippet}` : ""}
                        </>
                      ) : (
                        note.snippet || " "
                      )}
                    </div>
                  </a>
                </li>
              );
            })}
            {nextCursor && (
              <li>
                <div ref={sentinelRef} class="load-more-sentinel" />
              </li>
            )}
          </ul>
        )}
      </aside>
      {id ? (
        <DeletedNote key={id} id={id} lapsed={lapsed} onRestored={handleRestored} />
      ) : (
        <main class="pane-detail">
          <div class="detail-empty">
            <IconMark size={44} />
            <div>Select a note to read or restore it.</div>
          </div>
        </main>
      )}
    </>
  );
}

function deletedLine(deletedAt: number): string {
  const left = daysLeft(deletedAt, Date.now());
  return `Deleted · ${left === "Today" ? "erased today" : left}`;
}

function DeletedNote({
  id,
  lapsed,
  onRestored,
}: {
  id: string;
  lapsed?: boolean;
  onRestored: (note: Note) => void;
}) {
  const [note, setNote] = useState<Note | null>(null);
  const [missing, setMissing] = useState(false);
  const [html, setHtml] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [planEnded, setPlanEnded] = useState(false);
  const articleRef = useRef<HTMLElement>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .trashNote(id)
      .then(async (n) => {
        const rendered = await renderSafeMarkdown(n.body, { tasks: false });
        if (cancelled) return;
        setNote(n);
        setHtml(rendered);
      })
      .catch((err) => {
        if (!cancelled && err instanceof ApiError && err.status === 404) setMissing(true);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Links to other notes open them; nothing here can change this one.
  useEffect(() => {
    const el = articleRef.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const href = (e.target as HTMLElement | null)?.closest("a")?.getAttribute("href");
      if (href?.startsWith("/n/")) {
        e.preventDefault();
        navigate(href);
      }
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, [note]);

  async function handleRestore() {
    setError(null);
    setBusy(true);
    try {
      const restored = await api.restore(id);
      await setCachedNote(restored);
      onRestored(restored);
      navigate(`/n/${id}`, { replace: true });
    } catch (err) {
      if (errorCode(err) === "plan_ended") setPlanEnded(true);
      else setError(errorText(err, "Could not restore. Try again."));
      setBusy(false);
    }
  }

  return (
    <main class="pane-detail">
      <header class="topbar">
        <button
          type="button"
          class="icon-btn mobile-only"
          aria-label="Back to Recently deleted"
          onClick={() => navigate("/trash")}
        >
          <IconBack />
        </button>
        <div class="topbar-spacer" />
      </header>
      {lapsed || planEnded ? (
        <RenewBanner text="Your plan ended. Renew to restore notes." />
      ) : (
        note && (
          <div class="banner" role="status">
            <span>{error ?? deletedLine(note.deletedAt ?? Date.now())}</span>
            <button
              type="button"
              class="btn primary"
              disabled={busy}
              onClick={() => void handleRestore()}
            >
              Restore
            </button>
          </div>
        )
      )}
      <div class="editor-wrap">
        {missing ? (
          <div class="detail-empty">This note is no longer in Recently deleted.</div>
        ) : (
          <article
            ref={articleRef}
            class="editor-preview"
            aria-label="Deleted note"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      </div>
    </main>
  );
}
