import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Note } from "../../server/types.js";
import { ApiError, api, errorText } from "../api.js";
import { dropCachedNote, getCachedNote, setCachedNote } from "../cache.js";
import {
  blockAt,
  blockForLine,
  caretTop,
  isTap,
  lineOf,
  lineStart,
  type Press,
  tapCaret,
  topLine,
} from "../caret.js";
import { clearDraft, loadDraft, takeStarted } from "../drafts.js";
import { folderName, newNoteFolder } from "../folders.js";
import {
  applyToTextarea,
  continueList,
  type Edit,
  insertLink,
  linkOnPaste,
  toggleBold,
  toggleBullets,
  toggleChecklist,
  toggleHeading,
} from "../format.js";
import {
  IconBack,
  IconBold,
  IconChecklist,
  IconEdit,
  IconFolder,
  IconHeading,
  IconLink,
  IconList,
  IconMore,
  IconSparkle,
  IconTrash,
} from "../icons.js";
import { noteDates } from "../note-dates.js";
import { listFolder, listHref, navigate } from "../router.js";
import { createSaver, type SaveStatus } from "../saver.js";
import { toggleTask } from "../tasks.js";
import { RenewBanner } from "./List.js";

interface EditorProps {
  id: string;
  onSaved: (note: Note) => void;
  onDeleted: (id: string) => void;
  onConflictCreated: (noteId: string) => void;
  /** The plan ended: the note can be read but not changed or deleted. */
  readOnly?: boolean;
  onPlanEnded?: () => void;
}

type Format = (value: string, start: number, end: number) => Edit;
type MoveScreen = typeof import("./MoveDialog.js").MoveDialog;

const FORMATS: { label: string; run: Format; Icon: typeof IconBold }[] = [
  { label: "Heading", run: toggleHeading, Icon: IconHeading },
  { label: "Bullet list", run: toggleBullets, Icon: IconList },
  { label: "Checklist", run: toggleChecklist, Icon: IconChecklist },
  { label: "Bold", run: toggleBold, Icon: IconBold },
  { label: "Link", run: insertLink, Icon: IconLink },
];

// The renderer and its markdown parser load when a note is first shown, not with the app.
const renderSafeMarkdown = (markdown: string, opts: { tasks: boolean }) =>
  import("../markdown.js").then((m) => m.renderSafeMarkdown(markdown, opts));

function previewTitle(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const stripped = line.replace(/^[#\s]+/, "").trim();
    return stripped ? stripped.slice(0, 60) : "Untitled";
  }
  return "Untitled";
}

export function Editor({
  id,
  onSaved,
  onDeleted,
  onConflictCreated,
  readOnly,
  onPlanEnded,
}: EditorProps) {
  const [body, setBody] = useState("");
  const [status, setStatus] = useState<SaveStatus>("");
  const [limit, setLimit] = useState<string | null>(null);
  // Notes open formatted; a tap on the text, or Edit, switches to the editor.
  const [editing, setEditing] = useState(false);
  const [previewHtml, setPreviewHtml] = useState("");
  const [conflict, setConflict] = useState<{ id: string; title: string } | null>(null);
  const [agentTag, setAgentTag] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [moving, setMoving] = useState(false);
  const [MoveView, setMoveView] = useState<MoveScreen | null>(null);

  const saverRef = useRef<ReturnType<typeof createSaver> | null>(null);
  const latestVersionRef = useRef(0);
  // The note's folder as last seen from the server, or the one it is moving to.
  const pathRef = useRef<string | null>(null);
  // The same folder, for the label in the top bar.
  const [folder, setFolder] = useState<string | null>(null);
  const [dates, setDates] = useState<{ created: number; updated: number } | null>(null);
  const setPath = (path: string | null) => {
    pathRef.current = path;
    setFolder(path);
  };
  const deletingRef = useRef(false);
  const pressRef = useRef<Press | null>(null);
  // Where the formatted view should put a line on screen after Done: px from its top.
  const anchorRef = useRef<{ line: number; y: number } | null>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [writing, setWriting] = useState(false);
  const [keyboardInset, setKeyboardInset] = useState(0);

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onConflictCreatedRef = useRef(onConflictCreated);
  onConflictCreatedRef.current = onConflictCreated;
  const onPlanEndedRef = useRef(onPlanEnded);
  onPlanEndedRef.current = onPlanEnded;

  function buildSaver(noteId: string, baseVersion: number, path?: string | null) {
    saverRef.current?.dispose();
    const saver = createSaver({
      id: noteId,
      baseVersion,
      // A new note started in a folder goes there.
      path: path !== undefined ? path : baseVersion === 0 ? newNoteFolder(noteId) : undefined,
      put: async (targetId, nextBody, version, nextPath) => {
        const res = await api.put(targetId, nextBody, version, nextPath);
        if (res.ok) {
          void setCachedNote(res.note);
          if (targetId === noteId && !deletingRef.current) {
            latestVersionRef.current = Math.max(latestVersionRef.current, res.note.version);
            setPath(res.note.path);
            setAgentTag(res.note.updatedBy !== "owner" ? res.note.updatedBy : null);
            setDates({ created: res.note.createdAt, updated: res.note.updatedAt });
            onSavedRef.current(res.note);
          } else if (targetId !== noteId) {
            onConflictCreatedRef.current(targetId);
          }
        }
        return res;
      },
      newId: () => crypto.randomUUID(),
      onStatus: (s) => {
        setStatus(s);
        if (s) setLimit(null);
      },
      onPlanEnded: () => onPlanEndedRef.current?.(),
      onError: (code) => setLimit(errorText(code, "")),
      onConflict: (copy, server, hasNewerEdit) => {
        if (server.deletedAt !== null) {
          void dropCachedNote(noteId);
          onConflictCreatedRef.current(copy.id);
          navigate(`/n/${copy.id}`, { replace: true });
          return;
        }
        latestVersionRef.current = Math.max(latestVersionRef.current, server.version);
        setPath(server.path);
        void setCachedNote(server);
        if (!hasNewerEdit) {
          setBody(server.body);
        }
        setAgentTag(server.updatedBy !== "owner" ? server.updatedBy : null);
        setDates({ created: server.createdAt, updated: server.updatedAt });
        setConflict(copy);
        onSavedRef.current(server);
      },
    });
    saverRef.current = saver;
    return saver;
  }

  // Before paint, so the saver exists by the time the first keystroke can land.
  useLayoutEffect(() => {
    let cancelled = false;
    deletingRef.current = false;
    latestVersionRef.current = 0;
    setPath(newNoteFolder(id) ?? null);
    setMoving(false);
    anchorRef.current = null;
    setPreviewHtml("");
    setConflict(null);
    setStatus("");
    setLimit(null);
    setAgentTag(null);
    setDates(null);

    const draft = loadDraft(id);
    // A note just started, or one never saved yet, opens ready to type.
    setEditing(!readOnly && (takeStarted(id) || draft?.baseVersion === 0));
    if (draft) {
      latestVersionRef.current = draft.baseVersion;
      setBody(draft.body);
      if (draft.path !== undefined) setPath(draft.path);
      const saver = buildSaver(id, draft.baseVersion, draft.path);
      saver.edit(draft.body);
      void saver.flush();
    } else {
      setBody("");
      buildSaver(id, 0);
    }

    async function load() {
      if (!draft) {
        const cached = await getCachedNote(id);
        if (!cancelled && cached && !loadDraft(id) && cached.version >= latestVersionRef.current) {
          latestVersionRef.current = cached.version;
          setPath(cached.path);
          setBody(cached.body);
          if (!cached.body.trim()) setEditing(true);
          setAgentTag(cached.updatedBy !== "owner" ? cached.updatedBy : null);
          setDates({ created: cached.createdAt, updated: cached.updatedAt });
          buildSaver(id, cached.version);
        }
      }
      try {
        const remote = await api.get(id);
        if (cancelled) return;
        if (remote.version >= latestVersionRef.current) {
          void setCachedNote(remote);
          setAgentTag(remote.updatedBy !== "owner" ? remote.updatedBy : null);
          setDates({ created: remote.createdAt, updated: remote.updatedAt });
        }
        if (!loadDraft(id) && remote.version >= latestVersionRef.current) {
          latestVersionRef.current = remote.version;
          setPath(remote.path);
          setBody(remote.body);
          if (!remote.body.trim()) setEditing(true);
          buildSaver(id, remote.version);
        }
      } catch (err) {
        if (cancelled) return;
        if (
          err instanceof ApiError &&
          err.status === 404 &&
          !loadDraft(id) &&
          latestVersionRef.current === 0
        ) {
          buildSaver(id, 0);
          setEditing(true);
        }
      }
    }

    void load();

    const handleOnline = () => {
      void saverRef.current?.flush();
    };
    window.addEventListener("online", handleOnline);

    return () => {
      cancelled = true;
      window.removeEventListener("online", handleOnline);
      const current = saverRef.current;
      saverRef.current = null;
      if (current) {
        void current.flush().finally(() => current.dispose());
      }
    };
  }, [id]);

  const editingNow = editing && !readOnly;

  // Cmd/Ctrl+Shift+P switches between the formatted note and the editor.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        if (editingNow) finishEditing();
        else editFromView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  /**
   * Shows the editor with the caret at `pos`, its line `y` px below the top of the view.
   * It runs inside the tap or key press itself: phones open the keyboard only for a focus
   * made while handling the person's own touch, so nothing here waits for a render.
   */
  function enterEditing(pos: number, y: number) {
    const ta = textareaRef.current;
    if (!ta || readOnly) return;
    if (previewRef.current) previewRef.current.hidden = true;
    ta.hidden = false;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
    ta.scrollTop = Math.max(0, caretTop(ta, pos) - y);
    anchorRef.current = null;
    setEditing(true);
  }

  /** Edit without a tap on the text: the caret goes to the first line in view, which stays put. */
  function editFromView() {
    const el = previewRef.current;
    if (!el || readOnly) return;
    const top = el.getBoundingClientRect().top;
    const block = blockAt(el, top);
    const text = bodyRef.current;
    if (!block) return enterEditing(text.length, 0);
    enterEditing(
      lineStart(text, Number(block.dataset.line)),
      block.getBoundingClientRect().top - top,
    );
  }

  // Only a real tap edits: not the end of a scroll or drag, a long press, or a text selection.
  function handleViewClick(e: MouseEvent) {
    const el = previewRef.current;
    const target = e.target as HTMLElement | null;
    if (!el || !target) return;
    const link = target.closest("a");
    if (link) {
      const href = link.getAttribute("href");
      if (href?.startsWith("/n/")) {
        e.preventDefault();
        navigate(href);
      }
      return;
    }
    const press = pressRef.current;
    pressRef.current = null;
    if (readOnly || target.closest("input, label, img, button")) return;
    if (!isTap(press, e.clientX, e.clientY, performance.now(), el.scrollTop)) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && el.contains(selection.anchorNode)) return;
    const pos = tapCaret(el, target, bodyRef.current, e.clientX, e.clientY);
    // Keep the tapped line where the finger was.
    enterEditing(pos, e.clientY - el.getBoundingClientRect().top - 12);
  }

  /** Back to the formatted note, with the keyboard closed and the same text in view. */
  function finishEditing() {
    const ta = textareaRef.current;
    let anchor: { line: number; y: number } | null = null;
    if (ta) {
      const caret = caretTop(ta, ta.selectionStart) - ta.scrollTop;
      if (caret >= 0 && caret < ta.clientHeight) {
        anchor = { line: lineOf(ta.value, ta.selectionStart), y: caret };
      } else {
        const line = topLine(ta);
        anchor = { line, y: caretTop(ta, lineStart(ta.value, line)) - ta.scrollTop };
      }
      ta.blur();
    }
    // Render first so the formatted view never shows old text, then switch.
    void renderSafeMarkdown(bodyRef.current, { tasks: !readOnly }).then((html) => {
      anchorRef.current = anchor;
      setPreviewHtml(html);
      setEditing(false);
    });
  }

  useLayoutEffect(() => {
    const el = previewRef.current;
    const anchor = anchorRef.current;
    if (editingNow || !el || !anchor || !previewHtml) return;
    anchorRef.current = null;
    const block = blockForLine(el, anchor.line);
    if (!block) return;
    el.scrollTop += block.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.y;
  }, [editingNow, previewHtml]);

  // The note opens ready to type when it is new or empty.
  useEffect(() => {
    const ta = textareaRef.current;
    if (editingNow && ta && document.activeElement !== ta) ta.focus();
  }, [editingNow]);

  useEffect(() => {
    if (editingNow) return;
    let cancelled = false;
    void renderSafeMarkdown(body, { tasks: !readOnly }).then((html) => {
      if (!cancelled) setPreviewHtml(html);
    });
    return () => {
      cancelled = true;
    };
  }, [editingNow, body, readOnly]);

  // Ticking a checklist box changes that one line and saves it like typing would.
  const bodyRef = useRef(body);
  bodyRef.current = body;
  useEffect(() => {
    const el = previewRef.current;
    if (editingNow || !el || readOnly) return;
    const onChange = (e: Event) => {
      const box = e.target as HTMLInputElement | null;
      const index = Number(box?.dataset.task);
      if (!box || !Number.isInteger(index)) return;
      const next = toggleTask(bodyRef.current, index);
      if (next === null) return;
      bodyRef.current = next;
      setBody(next);
      saverRef.current?.edit(next);
    };
    el.addEventListener("change", onChange);
    return () => el.removeEventListener("change", onChange);
  }, [editingNow, readOnly]);

  // Fallback positioning for browsers without CSS Anchor Positioning
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const onToggle = (e: Event) => {
      const te = e as ToggleEvent;
      if (te.newState !== "open") return;
      if (typeof CSS !== "undefined" && CSS.supports("position-area: block-end")) return;
      const btn = menuBtnRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const menuW = menu.offsetWidth || 184;
      const left = Math.max(8, Math.min(r.right - menuW, window.innerWidth - menuW - 8));
      menu.style.left = `${left}px`;
      menu.style.top = `${r.bottom + 6}px`;
    };
    menu.addEventListener("toggle", onToggle);
    return () => menu.removeEventListener("toggle", onToggle);
  }, [readOnly]);

  function closeMenu() {
    const menu = menuRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (menu?.hidePopover) {
      try {
        menu.hidePopover();
      } catch {
        // Already closed
      }
    }
  }

  function handleMenuKeyDown(e: KeyboardEvent) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const container = e.currentTarget as HTMLElement;
    const items = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    );
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = 0;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "ArrowDown") next = idx < 0 ? 0 : (idx + 1) % items.length;
    else if (e.key === "ArrowUp")
      next = idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
    e.preventDefault();
    items[next]?.focus();
  }

  function openMove() {
    closeMenu();
    setMoving(true);
    if (!MoveView) void import("./MoveDialog.js").then((m) => setMoveView(() => m.MoveDialog));
  }

  function handleMove(path: string | null) {
    if (path === pathRef.current) return;
    setPath(path);
    saverRef.current?.move(path, bodyRef.current);
  }

  function openDeleteConfirm() {
    closeMenu();
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }

  async function handleDialogClose() {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const choice = dialog.returnValue;
    dialog.returnValue = "";
    if (choice !== "delete" || deleting) return;
    deletingRef.current = true;
    setDeleting(true);
    try {
      const saver = saverRef.current;
      saverRef.current = null;
      saver?.dispose();
      await saver?.waitIdle();
      try {
        await api.remove(id);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
      clearDraft(id);
      await dropCachedNote(id);
      onDeleted(id);
      navigate(listHref(listFolder.value));
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  }

  const showBar = writing && editingNow;

  // Where the on-screen keyboard covers the page without resizing it (iOS, older Android),
  // lift the bar by that much so it sits just above the keys.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!showBar || !vv) return;
    const update = () =>
      setKeyboardInset(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      setKeyboardInset(0);
    };
  }, [showBar]);

  // The note gets shorter when the keyboard opens; keep the caret above it.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!keyboardInset || !ta || document.activeElement !== ta) return;
    const below = caretTop(ta, ta.selectionEnd) - ta.scrollTop - (ta.clientHeight - 48);
    if (below > 0) ta.scrollTop += below;
  }, [keyboardInset]);

  function runFormat(format: Format) {
    const ta = textareaRef.current;
    if (!ta || readOnly) return;
    applyToTextarea(ta, format(ta.value, ta.selectionStart, ta.selectionEnd));
  }

  function handleKeyDown(e: KeyboardEvent) {
    const ta = e.currentTarget as HTMLTextAreaElement;
    if (e.key === "Escape" && !e.isComposing) {
      e.preventDefault();
      finishEditing();
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.isComposing || e.keyCode === 229 || ta.selectionStart !== ta.selectionEnd) return;
    const edit = continueList(ta.value, ta.selectionStart);
    if (!edit) return;
    e.preventDefault();
    applyToTextarea(ta, edit);
  }

  function handlePaste(e: ClipboardEvent) {
    const ta = e.currentTarget as HTMLTextAreaElement;
    const pasted = e.clipboardData?.getData("text/plain") ?? "";
    const edit = linkOnPaste(ta.value, ta.selectionStart, ta.selectionEnd, pasted);
    if (!edit) return;
    e.preventDefault();
    applyToTextarea(ta, edit);
  }

  function handleFocusOut(e: FocusEvent) {
    const next = e.relatedTarget as Node | null;
    if (next && (barRef.current?.contains(next) || next === textareaRef.current)) return;
    setWriting(false);
  }

  const statusText = limit || status;
  const statusState =
    limit || status === "Not saved — retrying" ? "error" : status === "Saving" ? "saving" : "saved";
  const noteTitle = previewTitle(body);

  return (
    <main class="pane-detail">
      <header class="topbar">
        <button
          type="button"
          class="icon-btn mobile-only"
          aria-label="Back to list"
          onClick={() => navigate(listHref(listFolder.value))}
        >
          <IconBack />
        </button>
        {agentTag && (
          <span class="editor-pill">
            <IconSparkle size={12} class="agent-mark" />
            Edited by agent
          </span>
        )}
        <div class="topbar-spacer" />
        {!readOnly &&
          (editingNow ? (
            <button type="button" class="editor-pill-btn" onClick={finishEditing}>
              Done
            </button>
          ) : (
            <button type="button" class="editor-pill-btn" onClick={editFromView}>
              <IconEdit size={15} />
              Edit
            </button>
          ))}
        {!readOnly && (
          <>
            <button
              ref={menuBtnRef}
              id="editor-menu-trigger"
              type="button"
              class="icon-btn"
              aria-label="More actions"
              aria-haspopup="menu"
              popovertarget="editor-menu"
            >
              <IconMore />
            </button>
            <div ref={menuRef} id="editor-menu" popover="auto" class="menu-popover">
              <div
                class="menu-list"
                role="menu"
                aria-labelledby="editor-menu-trigger"
                onKeyDown={handleMenuKeyDown}
              >
                <button type="button" role="menuitem" class="menu-item" onClick={openMove}>
                  <IconFolder />
                  <span>Move to folder</span>
                </button>
                <hr class="menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  class="menu-item danger"
                  onClick={openDeleteConfirm}
                >
                  <IconTrash />
                  <span>Delete</span>
                </button>
              </div>
            </div>
          </>
        )}
      </header>

      {readOnly && <RenewBanner />}

      {conflict && (
        <div class="banner" role="status">
          <span>
            Edited elsewhere — your copy was saved as{" "}
            <a
              href={`/n/${conflict.id}`}
              onClick={(e) => {
                e.preventDefault();
                navigate(`/n/${conflict.id}`);
              }}
            >
              {conflict.title}
            </a>
            .
          </span>
          <button type="button" class="btn ghost" onClick={() => setConflict(null)}>
            Dismiss
          </button>
        </div>
      )}

      {(folder || dates) && (
        <div class="note-meta">
          {folder && (
            <button
              type="button"
              class="note-meta-folder"
              title={folder}
              aria-label={`In folder ${folder}. Open folder`}
              onClick={() => navigate(listHref(folder))}
            >
              <IconFolder size={13} />
              <span>{folderName(folder)}</span>
            </button>
          )}
          {dates && <span>{noteDates(dates.created, dates.updated)}</span>}
        </div>
      )}
      <div class="editor-wrap">
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: Edit and Cmd/Ctrl+Shift+P are the keyboard way in. */}
        <article
          ref={previewRef}
          class="editor-preview"
          hidden={editingNow}
          onPointerDown={(e) => {
            pressRef.current = e.isPrimary
              ? {
                  x: e.clientX,
                  y: e.clientY,
                  at: performance.now(),
                  scrollTop: e.currentTarget.scrollTop,
                }
              : null;
          }}
          onPointerCancel={() => {
            pressRef.current = null;
          }}
          onClick={handleViewClick}
          dangerouslySetInnerHTML={{ __html: previewHtml }}
        />
        {/* Always in the page, so a tap can focus it at once and open the phone keyboard. */}
        <textarea
          ref={textareaRef}
          class="editor-textarea"
          hidden={!editingNow}
          aria-label="Note content"
          placeholder={"Title\nStart writing…"}
          readOnly={readOnly}
          value={body}
          onFocus={() => setWriting(true)}
          onBlur={handleFocusOut}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onInput={(e) => {
            const next = e.currentTarget.value;
            setBody(next);
            saverRef.current?.edit(next);
          }}
        />
        <div class="save-status" data-state={statusState} aria-live="polite">
          {statusText && (
            <>
              <span class="status-dot" aria-hidden="true" />
              <span>{statusText}</span>
            </>
          )}
        </div>
      </div>

      {showBar && (
        <div
          ref={barRef}
          class="format-bar"
          role="toolbar"
          aria-label="Formatting"
          style={keyboardInset ? { marginBottom: `${keyboardInset}px` } : undefined}
        >
          {FORMATS.map(({ label, run, Icon }) => (
            <button
              key={label}
              type="button"
              class="icon-btn"
              aria-label={label}
              // Keep focus (and the phone keyboard) in the note while tapping.
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onBlur={handleFocusOut}
              onClick={() => runFormat(run)}
            >
              <Icon />
            </button>
          ))}
        </div>
      )}

      {moving && MoveView && (
        <MoveView current={pathRef.current} onPick={handleMove} onClose={() => setMoving(false)} />
      )}

      <dialog ref={dialogRef} aria-labelledby="delete-dialog-title" onClose={handleDialogClose}>
        <h1 id="delete-dialog-title" class="dialog-title">
          Delete “{noteTitle}”?
        </h1>
        <p class="dialog-body">This removes the note from your list.</p>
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
