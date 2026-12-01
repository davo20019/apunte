import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { Note, TrashedNote } from "../../server/types.js";
import { ApiError, api, errorCode, errorText } from "../api.js";
import { dropCachedNote, setCachedNote } from "../cache.js";
import { IconBack, IconLock, IconMark } from "../icons.js";
import { decryptNoteForSession, lockUnlocked, lockVersion } from "../lock-session.js";
import { renderSafeMarkdown } from "../markdown.js";
import { previewMarkdown } from "../note-parts.js";
import { navigate } from "../router.js";
import { daysLeft } from "../trash.js";
import { BackButton } from "./HomeHeader.js";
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
  // How many there are in all, for "Delete all" while only the first page is loaded.
  const [total, setTotal] = useState<number | null>(null);
  const [erasing, setErasing] = useState(false);
  const [eraseError, setEraseError] = useState<string | null>(null);
  const loadingMoreRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const allDialogRef = useRef<HTMLDialogElement>(null);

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
    void api
      .trashCount()
      .then((res) => {
        if (!cancelled) setTotal(res.count);
      })
      .catch(() => {
        // The loaded list is the count then.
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

  function forget(noteId: string) {
    setNotes((prev) => prev?.filter((n) => n.id !== noteId) ?? null);
    setTotal((t) => (t === null ? null : Math.max(0, t - 1)));
  }

  function handleRestored(note: Note) {
    forget(note.id);
    onRestored(note);
  }

  async function handleDeleteAll() {
    const dialog = allDialogRef.current;
    if (!dialog) return;
    const choice = dialog.returnValue;
    dialog.returnValue = "";
    if (choice !== "delete" || erasing) return;
    setEraseError(null);
    setErasing(true);
    try {
      await api.eraseTrash();
      await Promise.all((notes ?? []).map((n) => dropCachedNote(n.id)));
      setNotes([]);
      setNextCursor(null);
      setTotal(0);
      if (id) navigate("/trash", { replace: true });
    } catch (err) {
      setEraseError(errorText(err, "Could not delete. Try again."));
    } finally {
      setErasing(false);
    }
  }

  const now = Date.now();
  const count = notes ? (nextCursor ? Math.max(total ?? 0, notes.length) : notes.length) : 0;

  return (
    <>
      <aside class="pane-list" aria-label="Recently deleted">
        <header class="topbar topbar-list">
          <div class="list-header-row">
            <BackButton label="Folders" href="/folders" />
            {count > 0 && (
              <button
                type="button"
                class="btn text-danger"
                disabled={erasing}
                onClick={() => allDialogRef.current?.showModal()}
              >
                {erasing ? "Deleting…" : "Delete all"}
              </button>
            )}
          </div>
          <h1 class="list-heading list-heading-large">Recently deleted</h1>
        </header>
        <p class="trash-note" role={eraseError ? "alert" : undefined}>
          {eraseError ?? "Notes are erased 30 days after you delete them."}
        </p>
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
                      <span class="note-row-title">
                        {note.locked && (
                          <span class="lock-mark" role="img" aria-label="Locked" title="Locked">
                            <IconLock size={13} />
                          </span>
                        )}
                        {note.title}
                      </span>
                      <span class="note-row-meta">{daysLeft(note.deletedAt, now)}</span>
                    </div>
                    <div class="note-row-sub">
                      {note.path ? (
                        <>
                          <span class="note-row-path">{note.path}</span>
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
            {nextCursor && (
              <li>
                <div ref={sentinelRef} class="load-more-sentinel" />
              </li>
            )}
          </ul>
        )}
      </aside>
      {id ? (
        <DeletedNote
          key={id}
          id={id}
          lapsed={lapsed}
          onRestored={handleRestored}
          onErased={forget}
        />
      ) : (
        <main class="pane-detail">
          <div class="detail-empty">
            <IconMark size={44} />
            <div>Select a note to read or restore it.</div>
          </div>
        </main>
      )}
      <dialog ref={allDialogRef} aria-labelledby="delete-all-title" onClose={handleDeleteAll}>
        <h1 id="delete-all-title" class="dialog-title">
          {count === 1 ? "Delete 1 note?" : `Delete all ${count} notes?`}
        </h1>
        <p class="dialog-body">They will be erased now. This can’t be undone.</p>
        <form method="dialog" class="dialog-actions">
          <button type="submit" value="cancel" class="btn" autofocus>
            Cancel
          </button>
          <button type="submit" value="delete" class="btn danger-solid">
            Delete all
          </button>
        </form>
      </dialog>
    </>
  );
}

function deletedLine(deletedAt: number): string {
  const left = daysLeft(deletedAt, Date.now());
  return `Deleted · ${left === "Today" ? "erased today" : left}`;
}

type UnlockPanelView = typeof import("./LockDialogs.js").UnlockPanel;

function DeletedNote({
  id,
  lapsed,
  onRestored,
  onErased,
}: {
  id: string;
  lapsed?: boolean;
  onRestored: (note: Note) => void;
  onErased: (id: string) => void;
}) {
  const [note, setNote] = useState<Note | null>(null);
  const [missing, setMissing] = useState(false);
  const [html, setHtml] = useState("");
  const [decryptError, setDecryptError] = useState<string | null>(null);
  const [UnlockView, setUnlockView] = useState<UnlockPanelView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [planEnded, setPlanEnded] = useState(false);
  const articleRef = useRef<HTMLElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const unlocked = lockUnlocked.value;
  const lv = lockVersion.value;

  useEffect(() => {
    let cancelled = false;
    setNote(null);
    setHtml("");
    setDecryptError(null);
    setMissing(false);
    void api
      .trashNote(id)
      .then((n) => {
        if (cancelled) return;
        setNote(n);
      })
      .catch((err) => {
        if (!cancelled && err instanceof ApiError && err.status === 404) setMissing(true);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Render plain notes immediately; for locked notes, gate decryption behind lockUnlocked.
  useEffect(() => {
    let cancelled = false;
    if (!note) return;
    if (note.locked !== null) {
      if (!unlocked) {
        setHtml("");
        setDecryptError(null);
        if (!UnlockView) {
          void import("./LockDialogs.js").then((m) => setUnlockView(() => m.UnlockPanel));
        }
        return;
      }
      void decryptNoteForSession(note.locked, note.id)
        .then((plain) => renderSafeMarkdown(previewMarkdown(plain), { tasks: false }))
        .then((rendered) => {
          if (!cancelled) {
            setDecryptError(null);
            setHtml(rendered);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setHtml("");
            setDecryptError("Could not decrypt this note.");
          }
        });
      return () => {
        cancelled = true;
      };
    }
    void renderSafeMarkdown(previewMarkdown(note.body), { tasks: false }).then((rendered) => {
      if (!cancelled) setHtml(rendered);
    });
    return () => {
      cancelled = true;
    };
  }, [note, unlocked, lv, UnlockView]);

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

  async function handleErase() {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const choice = dialog.returnValue;
    dialog.returnValue = "";
    if (choice !== "delete" || busy) return;
    setError(null);
    setBusy(true);
    try {
      await api.eraseTrashed(id);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) {
        setError(errorText(err, "Could not delete. Try again."));
        setBusy(false);
        return;
      }
    }
    await dropCachedNote(id);
    onErased(id);
    navigate("/trash", { replace: true });
  }

  const canRestore = !lapsed && !planEnded;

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
      {!canRestore && <RenewBanner text="Your plan ended. Renew to restore notes." />}
      {note && (
        <div class="banner trash-banner" role="status">
          <span>{error ?? deletedLine(note.deletedAt ?? Date.now())}</span>
          <div class="banner-actions">
            <button
              type="button"
              class="btn text-danger"
              disabled={busy}
              onClick={() => dialogRef.current?.showModal()}
            >
              Delete now
            </button>
            {canRestore && (
              <button
                type="button"
                class="btn primary"
                disabled={busy}
                onClick={() => void handleRestore()}
              >
                Restore
              </button>
            )}
          </div>
        </div>
      )}
      <div class="editor-wrap">
        {missing ? (
          <div class="detail-empty">This note is no longer in Recently deleted.</div>
        ) : note?.locked && !unlocked ? (
          UnlockView ? (
            <UnlockView title={note.title} />
          ) : (
            <div class="detail-empty">Locked note</div>
          )
        ) : decryptError ? (
          <div class="detail-empty">{decryptError}</div>
        ) : (
          <article
            ref={articleRef}
            class="editor-preview"
            aria-label="Deleted note"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      </div>
      <dialog ref={dialogRef} aria-labelledby="delete-now-title" onClose={handleErase}>
        <h1 id="delete-now-title" class="dialog-title">
          Delete this note?
        </h1>
        <p class="dialog-body">It will be erased now. This can’t be undone.</p>
        <form method="dialog" class="dialog-actions">
          <button type="submit" value="cancel" class="btn" autofocus>
            Cancel
          </button>
          <button type="submit" value="delete" class="btn danger-solid">
            Delete
          </button>
        </form>
      </dialog>
    </main>
  );
}
