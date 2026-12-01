import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Note } from "../../server/types.js";
import { deriveTitle, withVisibleTitle } from "../../shared/title.js";
import { ApiError, api, errorText } from "../api.js";
import { useBusyGuard } from "../busy.js";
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
  IconLock,
  IconMore,
  IconPin,
  IconSparkle,
  IconTrash,
  IconUnlock,
  IconUnpin,
} from "../icons.js";
import {
  clearEncryptedDirty,
  decryptNoteForSession,
  encryptNoteForSession,
  getActiveLockKey,
  lockMeta,
  lockNow,
  lockUnlocked,
  lockVersion,
  refreshLockState,
  registerBeforeLock,
  stashEncryptedDirty,
  takeEncryptedDirty,
} from "../lock-session.js";
import { noteDates } from "../note-dates.js";
import {
  joinNoteParts,
  mapSourceOffset,
  type NoteParts,
  previewMarkdown,
  sourceOffsetFromField,
  splitNoteParts,
} from "../note-parts.js";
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
type LockDialogsModule = typeof import("./LockDialogs.js");
type LockModal = null | "setup" | "unlock" | "lock" | "remove";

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

export function Editor({
  id,
  onSaved,
  onDeleted,
  onConflictCreated,
  readOnly,
  onPlanEnded,
}: EditorProps) {
  const [body, setBody] = useState("");
  const [titleText, setTitleText] = useState("");
  const [contentText, setContentText] = useState("");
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

  // Locked note state
  const [noteLocked, setNoteLocked] = useState(false);
  const [decrypted, setDecrypted] = useState(false);
  const [lockedTitle, setLockedTitle] = useState("Untitled");
  const [decryptError, setDecryptError] = useState<string | null>(null);
  const [dirtyLocked, setDirtyLocked] = useState(false);
  const [lockModal, setLockModal] = useState<LockModal>(null);
  const [afterLockAuth, setAfterLockAuth] = useState<null | "lock" | "remove">(null);
  const [lockUi, setLockUi] = useState<LockDialogsModule | null>(null);
  const [dirtyPrompt, setDirtyPrompt] = useState<null | "back" | "lock">(null);
  // The plain saver, stopped while a note is being locked so no plaintext save can fire.
  const pausedPlainRef = useRef<{ dirty: boolean; path: string | null | undefined } | null>(null);

  const sessionUnlocked = lockUnlocked.value;
  const lv = lockVersion.value;

  const saverRef = useRef<ReturnType<typeof createSaver> | null>(null);
  const latestVersionRef = useRef(0);
  const envelopeRef = useRef<string | null>(null);
  const noteLockedRef = useRef(false);
  noteLockedRef.current = noteLocked;
  const decryptedRef = useRef(false);
  decryptedRef.current = decrypted;
  const lockedTitleRef = useRef(lockedTitle);
  lockedTitleRef.current = lockedTitle;
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const titleTextRef = useRef(titleText);
  titleTextRef.current = titleText;
  const contentTextRef = useRef(contentText);
  contentTextRef.current = contentText;
  const partsMetaRef = useRef<NoteParts>(splitNoteParts(""));

  // The note's folder as last seen from the server, or the one it is moving to.
  const pathRef = useRef<string | null>(null);
  // The same folder, for the label in the top bar.
  const [folder, setFolder] = useState<string | null>(null);
  const [dates, setDates] = useState<{ created: number; updated: number } | null>(null);
  const [pinnedAt, setPinnedAt] = useState<number | null>(null);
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
  const dirtyDialogRef = useRef<HTMLDialogElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [writing, setWriting] = useState(false);
  const [keyboardInset, setKeyboardInset] = useState(0);

  function syncFieldsFromBody(markdown: string) {
    const parts = splitNoteParts(markdown);
    partsMetaRef.current = parts;
    bodyRef.current = markdown;
    titleTextRef.current = parts.title;
    contentTextRef.current = parts.content;
    setBody(markdown);
    setTitleText(parts.title);
    setContentText(parts.content);
  }

  function applyFields(nextTitle: string, nextContent: string, titleEdited: boolean) {
    const cleanTitle = nextTitle.replace(/\r?\n/g, " ");
    const nextBody = joinNoteParts(partsMetaRef.current, cleanTitle, nextContent, titleEdited);
    const prev = partsMetaRef.current;
    const prefix = prev.hasTitle && !titleEdited ? prev.prefix : "# ";
    const separator =
      cleanTitle.length > 0 && nextContent.length > 0
        ? prev.hasTitle && prev.separator
          ? prev.separator
          : "\n\n"
        : "";
    partsMetaRef.current = {
      title: cleanTitle,
      content: nextContent,
      hasTitle: cleanTitle.length > 0,
      prefix,
      separator,
      titleOffset: cleanTitle.length > 0 ? prefix.length : 0,
      contentOffset:
        cleanTitle.length > 0 ? prefix.length + cleanTitle.length + separator.length : 0,
    };
    bodyRef.current = nextBody;
    titleTextRef.current = cleanTitle;
    contentTextRef.current = nextContent;
    setBody(nextBody);
    setTitleText(cleanTitle);
    setContentText(nextContent);
    saverRef.current?.edit(nextBody);
    if (noteLockedRef.current) setDirtyLocked(true);
  }

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onConflictCreatedRef = useRef(onConflictCreated);
  onConflictCreatedRef.current = onConflictCreated;
  const onPlanEndedRef = useRef(onPlanEnded);
  onPlanEndedRef.current = onPlanEnded;

  // Warn on tab close when a locked note has unsaved in-memory edits.
  useBusyGuard(noteLocked && dirtyLocked);

  function ensureLockUi() {
    if (!lockUi) {
      void import("./LockDialogs.js").then((m) => setLockUi(m));
    }
  }

  function clearPlaintextFromUi() {
    syncFieldsFromBody("");
    setPreviewHtml("");
    setEditing(false);
    setDecrypted(false);
    setDirtyLocked(false);
    setDecryptError(null);
    if (titleRef.current) titleRef.current.value = "";
    if (textareaRef.current) textareaRef.current.value = "";
    if (previewRef.current) previewRef.current.innerHTML = "";
  }

  function buildSaver(
    noteId: string,
    baseVersion: number,
    path?: string | null,
    lockedMode = false,
  ) {
    saverRef.current?.dispose();
    const saver = createSaver({
      id: noteId,
      baseVersion,
      noPersist: lockedMode,
      encrypted: lockedMode,
      // A new note started in a folder goes there.
      path: path !== undefined ? path : baseVersion === 0 ? newNoteFolder(noteId) : undefined,
      put: async (targetId, nextBody, version, nextPath) => {
        if (lockedMode) {
          const { title, locked } = await encryptNoteForSession(nextBody, targetId);
          const res = await api.putLocked(targetId, {
            title,
            locked,
            version,
            ...(nextPath !== undefined ? { path: nextPath } : {}),
          });
          if (res.ok) {
            void setCachedNote(res.note);
            if (targetId === noteId && !deletingRef.current) {
              latestVersionRef.current = Math.max(latestVersionRef.current, res.note.version);
              envelopeRef.current = res.note.locked;
              setLockedTitle(res.note.title);
              setPath(res.note.path);
              setAgentTag(res.note.updatedBy !== "owner" ? res.note.updatedBy : null);
              setDates({ created: res.note.createdAt, updated: res.note.updatedAt });
              setPinnedAt(res.note.pinnedAt ?? null);
              onSavedRef.current(res.note);
            } else if (targetId !== noteId) {
              onConflictCreatedRef.current(targetId);
            }
          }
          return res;
        }
        const res = await api.put(targetId, nextBody, version, nextPath);
        if (res.ok) {
          void setCachedNote(res.note);
          if (targetId === noteId && !deletingRef.current) {
            latestVersionRef.current = Math.max(latestVersionRef.current, res.note.version);
            setPath(res.note.path);
            setAgentTag(res.note.updatedBy !== "owner" ? res.note.updatedBy : null);
            setDates({ created: res.note.createdAt, updated: res.note.updatedAt });
            setPinnedAt(res.note.pinnedAt ?? null);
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
        setDirtyLocked(lockedMode && saver.isDirty());
      },
      onPlanEnded: () => onPlanEndedRef.current?.(),
      onError: (code) => {
        setLimit(errorText(code, "Could not save note."));
        setDirtyLocked(lockedMode && saver.isDirty());
      },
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
        setAgentTag(server.updatedBy !== "owner" ? server.updatedBy : null);
        setDates({ created: server.createdAt, updated: server.updatedAt });
        setPinnedAt(server.pinnedAt ?? null);
        setConflict(copy);
        onSavedRef.current(server);
        if (server.locked !== null) {
          envelopeRef.current = server.locked;
          setNoteLocked(true);
          setLockedTitle(server.title);
          if (!hasNewerEdit) {
            if (lockUnlocked.value) {
              void decryptNoteForSession(server.locked, server.id)
                .then((plain) => {
                  syncFieldsFromBody(plain);
                  setDecrypted(true);
                })
                .catch(() => {
                  clearPlaintextFromUi();
                  setDecryptError("Could not decrypt this note.");
                });
            } else {
              clearPlaintextFromUi();
            }
          }
        } else if (!hasNewerEdit) {
          if (lockedMode) {
            // Another device removed the lock; our conflict copy was already saved locked.
            envelopeRef.current = null;
            setNoteLocked(false);
            setDecrypted(false);
            setDirtyLocked(false);
            buildSaver(noteId, server.version, undefined, false);
          }
          syncFieldsFromBody(server.body);
        }
      },
    });
    saverRef.current = saver;
    return saver;
  }

  // Register beforeLock hook so auto-lock or manual Lock flushes & stashes encrypted dirty buffer
  // before LK is dropped, and wipes plaintext from memory and DOM.
  useEffect(() => {
    return registerBeforeLock(async (ctx) => {
      if (!noteLockedRef.current) return;
      setEditing(false);
      const saver = saverRef.current;
      // On pagehide nothing waits for the network: unsaved edits go straight to the stash.
      if (!ctx.immediate && saver?.isDirty()) {
        try {
          await saver.flush();
        } catch {
          // Handled below if still dirty.
        }
      }
      let stashing: Promise<void> | undefined;
      if (saver?.isDirty()) {
        const plain = saver.getBody();
        const baseVersion = saver.getBaseVersion();
        const path = saver.getPendingPath();
        stashing = ctx
          .encrypt(plain, id)
          .then(({ title, locked }) =>
            stashEncryptedDirty({ noteId: id, envelopeJson: locked, title, baseVersion, path }),
          )
          .catch(() => {
            // Nothing to stash with; plaintext is still cleared below.
          });
      }
      saver?.clearMemory();
      clearPlaintextFromUi();
      await stashing;
    });
  }, [id]);

  // If the session locks externally, make sure no plaintext remains in state or DOM.
  useEffect(() => {
    if (!sessionUnlocked && noteLocked) {
      saverRef.current?.clearMemory();
      clearPlaintextFromUi();
      ensureLockUi();
    }
  }, [sessionUnlocked, noteLocked]);

  // Decrypt locked note whenever it is open and session unlocks (or restore stashed dirty edit).
  useEffect(() => {
    let cancelled = false;
    if (!noteLocked) return;
    if (!sessionUnlocked || !getActiveLockKey()) {
      setDecryptError(null);
      ensureLockUi();
      return;
    }
    if (decrypted) return;
    const stashed = takeEncryptedDirty(id);
    const envelope = stashed?.envelopeJson ?? envelopeRef.current;
    if (!envelope) return;

    void decryptNoteForSession(envelope, id)
      .then((plain) => {
        if (cancelled || !lockUnlocked.value) return;
        setDecryptError(null);
        syncFieldsFromBody(plain);
        setDecrypted(true);
        if (stashed) {
          setLockedTitle(stashed.title);
          const saver = buildSaver(id, stashed.baseVersion, stashed.path, true);
          saver.edit(plain);
          setDirtyLocked(true);
          void saver.flush();
        } else {
          buildSaver(id, latestVersionRef.current, undefined, true);
        }
      })
      .catch((err) => {
        if (cancelled || !lockUnlocked.value) return;
        if (err instanceof Error && err.message === "lock_required") return;
        setDecryptError("Could not decrypt this note.");
        setLockModal((m) => (m === "remove" ? null : m));
      });

    return () => {
      cancelled = true;
    };
  }, [id, noteLocked, sessionUnlocked, decrypted, lv]);

  // Before paint, so the saver exists by the time the first keystroke can land.
  useLayoutEffect(() => {
    let cancelled = false;
    deletingRef.current = false;
    pausedPlainRef.current = null;
    latestVersionRef.current = 0;
    envelopeRef.current = null;
    setNoteLocked(false);
    setDecrypted(false);
    setLockedTitle("Untitled");
    setDecryptError(null);
    setDirtyLocked(false);
    setLockModal(null);
    setAfterLockAuth(null);
    setPath(newNoteFolder(id) ?? null);
    setMoving(false);
    anchorRef.current = null;
    setPreviewHtml("");
    setConflict(null);
    setStatus("");
    setLimit(null);
    setAgentTag(null);
    setDates(null);
    setPinnedAt(null);

    const draft = loadDraft(id);
    // A note just started, or one never saved yet, opens ready to type.
    setEditing(!readOnly && (takeStarted(id) || draft?.baseVersion === 0));
    if (draft) {
      latestVersionRef.current = draft.baseVersion;
      syncFieldsFromBody(draft.body);
      if (draft.path !== undefined) setPath(draft.path);
      const saver = buildSaver(id, draft.baseVersion, draft.path, false);
      saver.edit(draft.body);
      void saver.flush();
    } else {
      syncFieldsFromBody("");
      buildSaver(id, 0, undefined, false);
    }

    async function load() {
      if (!draft) {
        const cached = await getCachedNote(id);
        if (!cancelled && cached && !loadDraft(id) && cached.version >= latestVersionRef.current) {
          latestVersionRef.current = cached.version;
          setPath(cached.path);
          setAgentTag(cached.updatedBy !== "owner" ? cached.updatedBy : null);
          setDates({ created: cached.createdAt, updated: cached.updatedAt });
          setPinnedAt(cached.pinnedAt ?? null);
          if (cached.locked !== null) {
            clearDraft(id);
            envelopeRef.current = cached.locked;
            setNoteLocked(true);
            setLockedTitle(cached.title);
            setEditing(false);
            clearPlaintextFromUi();
            ensureLockUi();
          } else {
            syncFieldsFromBody(cached.body);
            if (!cached.body.trim()) setEditing(true);
            buildSaver(id, cached.version, undefined, false);
          }
        }
      }
      try {
        const remote = await api.get(id);
        if (cancelled) return;
        if (remote.version >= latestVersionRef.current) {
          void setCachedNote(remote);
          setAgentTag(remote.updatedBy !== "owner" ? remote.updatedBy : null);
          setDates({ created: remote.createdAt, updated: remote.updatedAt });
          setPinnedAt(remote.pinnedAt ?? null);
        }
        if (remote.locked !== null) {
          // Always purge stale plaintext drafts when server says note is locked.
          clearDraft(id);
          const changedEnvelope = envelopeRef.current !== remote.locked;
          latestVersionRef.current = Math.max(latestVersionRef.current, remote.version);
          envelopeRef.current = remote.locked;
          setPath(remote.path);
          setNoteLocked(true);
          setLockedTitle(remote.title);
          if (changedEnvelope || !decryptedRef.current) {
            setEditing(false);
            setDecrypted(false);
            if (!lockUnlocked.value) clearPlaintextFromUi();
          }
          ensureLockUi();
        } else if (!loadDraft(id) && remote.version >= latestVersionRef.current) {
          latestVersionRef.current = remote.version;
          envelopeRef.current = null;
          setNoteLocked(false);
          setDecrypted(false);
          setPath(remote.path);
          syncFieldsFromBody(remote.body);
          if (!remote.body.trim()) setEditing(true);
          buildSaver(id, remote.version, undefined, false);
        }
      } catch (err) {
        if (cancelled) return;
        if (
          err instanceof ApiError &&
          err.status === 404 &&
          !loadDraft(id) &&
          latestVersionRef.current === 0
        ) {
          buildSaver(id, 0, undefined, false);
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

  const lockedGate = noteLocked && !decrypted;
  const editingNow = editing && !readOnly && !lockedGate;

  // Cmd/Ctrl+Shift+P switches between the formatted note and the editor.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "p") {
        if (lockedGate) return;
        e.preventDefault();
        if (editingNow) finishEditing();
        else editFromView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function enterEditing(pos: number, y: number) {
    const surface = surfaceRef.current;
    const titleEl = titleRef.current;
    const ta = textareaRef.current;
    if (!surface || !ta || readOnly || lockedGate) return;
    if (previewRef.current) previewRef.current.hidden = true;
    surface.hidden = false;
    const mapped = mapSourceOffset(partsMetaRef.current, pos);
    const target = mapped.field === "title" && titleEl ? titleEl : ta;
    target.focus({ preventScroll: true });
    target.setSelectionRange(mapped.offset, mapped.offset);
    const targetTop =
      target.getBoundingClientRect().top - surface.getBoundingClientRect().top + surface.scrollTop;
    surface.scrollTop = Math.max(0, targetTop + caretTop(target, mapped.offset) - y);
    anchorRef.current = null;
    setEditing(true);
  }

  function editFromView() {
    const el = previewRef.current;
    if (!el || readOnly || lockedGate) return;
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
    if (!el || !target || lockedGate) return;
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
    // On wide screens the preview fills the pane so the scrollbar sits on the edge;
    // clicks in the outer blank margins (or on a classic scrollbar) shouldn't start editing.
    if (target === el) {
      const rect = el.getBoundingClientRect();
      const margin = Math.max(0, (el.clientWidth - 680) / 2);
      if (e.clientX < rect.left + margin || e.clientX > rect.left + el.clientWidth - margin) return;
    }
    // A tap on a checklist item's text ticks it, the same as a tap on its box.
    const box = target
      .closest(".task-row")
      ?.querySelector<HTMLInputElement>(".task-box input:not(:disabled)");
    if (box) {
      box.click();
      return;
    }
    const pos = tapCaret(el, target, bodyRef.current, e.clientX, e.clientY);
    // Keep the tapped line where the finger was.
    enterEditing(pos, e.clientY - el.getBoundingClientRect().top - 12);
  }

  function finishEditing() {
    const surface = surfaceRef.current;
    const titleEl = titleRef.current;
    const ta = textareaRef.current;
    let anchor: { line: number; y: number } | null = null;
    if (surface && ta) {
      const inTitle = document.activeElement === titleEl && titleEl !== null;
      const active = inTitle ? titleEl : ta;
      const srcPos = sourceOffsetFromField(
        partsMetaRef.current,
        inTitle ? "title" : "body",
        active.selectionStart,
      );
      const caret =
        active.getBoundingClientRect().top -
        surface.getBoundingClientRect().top +
        caretTop(active, active.selectionStart);
      if (caret >= 0 && caret < surface.clientHeight) {
        anchor = { line: lineOf(bodyRef.current, srcPos), y: caret };
      } else {
        const bodyTop =
          ta.getBoundingClientRect().top - surface.getBoundingClientRect().top + surface.scrollTop;
        const bodyScroll = Math.max(0, surface.scrollTop - bodyTop);
        const lineInBody = bodyScroll > 0 ? topLine(ta, bodyScroll) : 0;
        const fullPos = sourceOffsetFromField(
          partsMetaRef.current,
          "body",
          lineStart(ta.value, lineInBody),
        );
        anchor = {
          line: lineOf(bodyRef.current, fullPos),
          y: bodyTop + caretTop(ta, lineStart(ta.value, lineInBody)) - surface.scrollTop,
        };
      }
      active.blur();
    }
    syncFieldsFromBody(bodyRef.current);
    void renderSafeMarkdown(previewMarkdown(bodyRef.current), { tasks: !readOnly }).then((html) => {
      anchorRef.current = anchor;
      setPreviewHtml(html);
      setEditing(false);
    });
  }

  useLayoutEffect(() => {
    const el = previewRef.current;
    const anchor = anchorRef.current;
    if (editingNow || lockedGate || !el || !anchor || !previewHtml) return;
    anchorRef.current = null;
    const block = blockForLine(el, anchor.line);
    if (!block) return;
    el.scrollTop += block.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.y;
  }, [editingNow, lockedGate, previewHtml]);

  useEffect(() => {
    if (!editingNow) return;
    const titleEl = titleRef.current;
    const ta = textareaRef.current;
    if (document.activeElement === titleEl || document.activeElement === ta) return;
    if (!titleTextRef.current && contentTextRef.current) {
      ta?.focus();
    } else {
      (titleEl ?? ta)?.focus();
    }
  }, [editingNow]);

  useEffect(() => {
    if (editingNow || lockedGate) return;
    let cancelled = false;
    void renderSafeMarkdown(previewMarkdown(body), { tasks: !readOnly }).then((html) => {
      if (!cancelled) setPreviewHtml(html);
    });
    return () => {
      cancelled = true;
    };
  }, [editingNow, lockedGate, body, readOnly]);

  // Ticking a checklist box changes that one line and saves it like typing would.
  useEffect(() => {
    const el = previewRef.current;
    if (editingNow || lockedGate || !el || readOnly) return;
    const onChange = (e: Event) => {
      const box = e.target as HTMLInputElement | null;
      const index = Number(box?.dataset.task);
      if (!box || !Number.isInteger(index)) return;
      const next = toggleTask(bodyRef.current, index);
      if (next === null) return;
      syncFieldsFromBody(next);
      saverRef.current?.edit(next);
      if (noteLockedRef.current) setDirtyLocked(true);
    };
    el.addEventListener("change", onChange);
    return () => el.removeEventListener("change", onChange);
  }, [editingNow, lockedGate, readOnly]);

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

  // Pinning changes neither the note nor its version, so it goes on its own, even while locked.
  async function togglePin() {
    closeMenu();
    try {
      const note = await api.pin(id, pinnedAt === null);
      setPinnedAt(note.pinnedAt ?? null);
      void setCachedNote(note);
      onSavedRef.current(note);
    } catch (err) {
      setLimit(errorText(err, pinnedAt === null ? "Could not pin note." : "Could not unpin note."));
    }
  }

  async function handleMove(path: string | null) {
    if (path === pathRef.current) return;
    setPath(path);
    if (noteLocked && !decrypted && envelopeRef.current) {
      // Moving a locked note while locked re-sends its existing envelope + title + new path.
      setStatus("Saving");
      try {
        const res = await api.putLocked(id, {
          title: lockedTitleRef.current,
          locked: envelopeRef.current,
          version: latestVersionRef.current,
          path,
        });
        if (res.ok) {
          latestVersionRef.current = res.note.version;
          void setCachedNote(res.note);
          setDates({ created: res.note.createdAt, updated: res.note.updatedAt });
          setPinnedAt(res.note.pinnedAt ?? null);
          onSavedRef.current(res.note);
          setStatus("Saved");
        } else {
          setLimit("Note changed elsewhere — try moving again.");
          setStatus("");
        }
      } catch (err) {
        setLimit(errorText(err, "Could not move note."));
        setStatus("");
      }
      return;
    }
    saverRef.current?.move(path, bodyRef.current);
  }

  /**
   * Stops the plain saver before any lock dialog opens. An existing note saves its pending
   * edits first (it is plain on the server already); a new note sends nothing, so its first
   * save is the encrypted one.
   */
  async function pausePlainSaver() {
    const saver = saverRef.current;
    if (!saver || pausedPlainRef.current) return;
    saverRef.current = null;
    if (latestVersionRef.current > 0) await saver.flush();
    await saver.waitIdle();
    saver.dispose();
    pausedPlainRef.current = { dirty: saver.isDirty(), path: saver.getPendingPath() };
  }

  /** Lock was cancelled or failed: the note stays plain, and saving resumes. */
  function resumePlainSaver() {
    const paused = pausedPlainRef.current;
    if (!paused) return;
    pausedPlainRef.current = null;
    if (noteLockedRef.current) return;
    const saver = buildSaver(id, latestVersionRef.current, paused.path, false);
    if (paused.dirty) saver.edit(bodyRef.current);
  }

  function cancelLockFlow() {
    setAfterLockAuth(null);
    setLockModal(null);
    resumePlainSaver();
  }

  async function openLockNote() {
    closeMenu();
    ensureLockUi();
    await pausePlainSaver();
    const state = lockMeta.value ?? (await refreshLockState());
    if (!state?.kid) {
      setAfterLockAuth("lock");
      setLockModal("setup");
    } else if (!lockUnlocked.value) {
      setAfterLockAuth("lock");
      setLockModal("unlock");
    } else {
      setLockModal("lock");
    }
  }

  function openRemoveLock() {
    closeMenu();
    ensureLockUi();
    if (!lockUnlocked.value) {
      setAfterLockAuth("remove");
      setLockModal("unlock");
    } else if (!decryptedRef.current) {
      // Without this note's plaintext there is nothing to save in place of the envelope.
      setLimit(
        decryptError
          ? "This note could not be decrypted, so its lock cannot be removed."
          : "This note is still opening. Try again in a moment.",
      );
    } else {
      setLockModal("remove");
    }
  }

  async function handleConfirmLock(visibleTitle: string) {
    setLockModal(null);
    setLimit(null);
    setStatus("Saving");
    try {
      // Normally already paused when the dialog opened.
      await pausePlainSaver();
      const sourceBody = bodyRef.current;
      const nextBody = withVisibleTitle(sourceBody, visibleTitle);
      const { title, locked } = await encryptNoteForSession(nextBody, id, visibleTitle);
      const res = await api.putLocked(id, {
        title,
        locked,
        version: latestVersionRef.current,
        ...(pathRef.current !== null ? { path: pathRef.current } : {}),
      });
      if (!res.ok) {
        // Reload latest version so the user can retry locking without making a plain copy.
        latestVersionRef.current = res.conflict.version;
        setPath(res.conflict.path);
        void setCachedNote(res.conflict);
        pausedPlainRef.current = null;
        if (res.conflict.locked === null) {
          syncFieldsFromBody(res.conflict.body);
        }
        // Still a plain saver: over a note locked elsewhere it stops without sending (saver.ts).
        buildSaver(id, res.conflict.version, undefined, false);
        setStatus("");
        setLimit("This note changed elsewhere. Review it and lock again.");
        return;
      }
      pausedPlainRef.current = null;
      clearDraft(id);
      latestVersionRef.current = res.note.version;
      envelopeRef.current = res.note.locked;
      // Typed while encrypting: kept, and saved encrypted below.
      const typedSince =
        bodyRef.current !== sourceBody ? withVisibleTitle(bodyRef.current, visibleTitle) : null;
      syncFieldsFromBody(typedSince ?? nextBody);
      noteLockedRef.current = true;
      setNoteLocked(true);
      setLockedTitle(res.note.title);
      setDecrypted(true);
      setDirtyLocked(false);
      setDates({ created: res.note.createdAt, updated: res.note.updatedAt });
      setPinnedAt(res.note.pinnedAt ?? null);
      void setCachedNote(res.note);
      const lockedSaver = buildSaver(id, res.note.version, undefined, true);
      if (typedSince !== null) {
        lockedSaver.edit(typedSince);
        setDirtyLocked(true);
      }
      onSavedRef.current(res.note);
      void refreshLockState();
      setStatus("Saved");
    } catch (err) {
      setStatus("");
      setLimit(errorText(err, "Could not lock note."));
      resumePlainSaver();
    }
  }

  async function handleConfirmRemoveLock() {
    setLockModal(null);
    setLimit(null);
    if (!noteLockedRef.current || !decryptedRef.current) {
      setLimit("This note could not be decrypted, so its lock cannot be removed.");
      return;
    }
    setStatus("Saving");
    try {
      const saver = saverRef.current;
      await saver?.flush();
      await saver?.waitIdle();
      const res = await api.put(id, bodyRef.current, latestVersionRef.current, undefined, {
        unlock: true,
      });
      if (!res.ok) {
        setStatus("");
        setLimit("This note changed elsewhere. Reload and try removing the lock again.");
        return;
      }
      clearEncryptedDirty(id);
      latestVersionRef.current = res.note.version;
      envelopeRef.current = null;
      setNoteLocked(false);
      setDecrypted(false);
      setDirtyLocked(false);
      setDates({ created: res.note.createdAt, updated: res.note.updatedAt });
      setPinnedAt(res.note.pinnedAt ?? null);
      void setCachedNote(res.note);
      buildSaver(id, res.note.version, undefined, false);
      onSavedRef.current(res.note);
      void refreshLockState();
      setStatus("Saved");
    } catch (err) {
      setStatus("");
      setLimit(errorText(err, "Could not remove lock."));
    }
  }

  async function handleBackClick() {
    if (noteLocked && saverRef.current?.isDirty()) {
      await saverRef.current.flush();
      if (saverRef.current?.isDirty()) {
        setDirtyPrompt("back");
        dirtyDialogRef.current?.showModal();
        return;
      }
    }
    navigate(listHref(listFolder.value));
  }

  async function handleManualLockClick() {
    if (noteLocked && saverRef.current?.isDirty()) {
      await saverRef.current.flush();
      if (saverRef.current?.isDirty()) {
        setDirtyPrompt("lock");
        dirtyDialogRef.current?.showModal();
        return;
      }
    }
    await lockNow({ broadcast: true });
  }

  async function handleDirtyDialogClose() {
    const dialog = dirtyDialogRef.current;
    if (!dialog) return;
    const choice = dialog.returnValue;
    dialog.returnValue = "";
    const action = dirtyPrompt;
    setDirtyPrompt(null);
    if (choice !== "proceed") return;
    if (action === "lock") {
      await lockNow({ broadcast: true });
    } else if (action === "back") {
      navigate(listHref(listFolder.value));
    }
  }

  // Deleting moves the note to Recently deleted; the app offers Undo, so nothing asks first.
  async function handleDelete() {
    closeMenu();
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    const saver = saverRef.current;
    try {
      saverRef.current = null;
      saver?.dispose();
      await saver?.waitIdle();
      try {
        await api.remove(id);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
      clearDraft(id);
      clearEncryptedDirty(id);
      await dropCachedNote(id);
      onDeleted(id);
      void refreshLockState();
      navigate(listHref(listFolder.value));
    } catch (err) {
      setLimit(errorText(err, "Could not delete note."));
      // The note stays open, and saving picks up where it stopped.
      if (saver && !saverRef.current && (!noteLockedRef.current || decryptedRef.current)) {
        const next = buildSaver(
          id,
          saver.getBaseVersion(),
          saver.getPendingPath(),
          noteLockedRef.current,
        );
        if (saver.isDirty()) next.edit(bodyRef.current);
      }
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  }

  const showBar = writing && editingNow;

  // Where the on-screen keyboard covers the page without resizing it (iOS, older Android),
  // lift the bar by that much so it sits just above the keys. Ignore pinch-zoom changes.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!showBar || !vv) return;
    const update = () => {
      if (vv.scale > 1.01) {
        setKeyboardInset(0);
        return;
      }
      setKeyboardInset(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      setKeyboardInset(0);
    };
  }, [showBar]);

  useEffect(() => {
    const surface = surfaceRef.current;
    const active =
      document.activeElement === titleRef.current
        ? titleRef.current
        : document.activeElement === textareaRef.current
          ? textareaRef.current
          : null;
    if (!keyboardInset || !surface || !active) return;
    const lh = parseFloat(getComputedStyle(active).lineHeight) || 28;
    const clearance = Math.max(48, Math.ceil(lh * 2));
    const caretInView =
      active.getBoundingClientRect().top -
      surface.getBoundingClientRect().top +
      caretTop(active, active.selectionEnd);
    const below = caretInView - (surface.clientHeight - clearance);
    if (below > 0) surface.scrollTop += below;
  }, [keyboardInset]);

  function runFormat(format: Format) {
    const ta = textareaRef.current;
    if (!ta || readOnly || lockedGate) return;
    applyToTextarea(ta, format(ta.value, ta.selectionStart, ta.selectionEnd));
  }

  function focusBodyAt(offset: number) {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.focus({ preventScroll: true });
    const pos = Math.min(offset, ta.value.length);
    ta.setSelectionRange(pos, pos);
  }

  function handleTitleInput(e: Event) {
    const raw = (e.currentTarget as HTMLTextAreaElement).value;
    const nl = /\r?\n/.exec(raw);
    if (nl) {
      const first = raw.slice(0, nl.index);
      const rest = raw.slice(nl.index + nl[0].length);
      const nextContent = rest
        ? contentTextRef.current
          ? `${rest}\n${contentTextRef.current}`
          : rest
        : contentTextRef.current;
      applyFields(first, nextContent, true);
      requestAnimationFrame(() => focusBodyAt(rest.length));
      return;
    }
    applyFields(raw, contentTextRef.current, true);
  }

  function handleTitleKeyDown(e: KeyboardEvent) {
    const el = e.currentTarget as HTMLTextAreaElement;
    if (e.key === "Escape" && !e.isComposing) {
      e.preventDefault();
      finishEditing();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (e.isComposing || e.keyCode === 229) return;
      const before = el.value.slice(0, el.selectionStart);
      const after = el.value.slice(el.selectionEnd);
      if (after.length > 0 || el.selectionStart !== el.selectionEnd) {
        const nextContent = after
          ? contentTextRef.current
            ? `${after}\n${contentTextRef.current}`
            : after
          : contentTextRef.current;
        applyFields(before, nextContent, true);
        requestAnimationFrame(() => focusBodyAt(0));
      } else {
        focusBodyAt(0);
      }
      return;
    }
    if (
      e.key === "ArrowDown" &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.isComposing &&
      el.selectionStart === el.value.length &&
      el.selectionEnd === el.value.length
    ) {
      e.preventDefault();
      focusBodyAt(0);
    }
  }

  function handleTitlePaste(e: ClipboardEvent) {
    const pasted = e.clipboardData?.getData("text/plain") ?? "";
    const nl = /\r?\n/.exec(pasted);
    if (!nl) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLTextAreaElement;
    const first = pasted.slice(0, nl.index).replace(/^#\s+/, "");
    const rest = pasted.slice(nl.index + nl[0].length);
    const nextTitle = el.value.slice(0, el.selectionStart) + first;
    const tail = el.value.slice(el.selectionEnd);
    const insertedBody = tail ? `${rest}${tail}` : rest;
    const nextContent = contentTextRef.current
      ? `${insertedBody}\n${contentTextRef.current}`
      : insertedBody;
    applyFields(nextTitle, nextContent, true);
    requestAnimationFrame(() => focusBodyAt(insertedBody.length));
  }

  function handleKeyDown(e: KeyboardEvent) {
    const ta = e.currentTarget as HTMLTextAreaElement;
    if (e.key === "Escape" && !e.isComposing) {
      e.preventDefault();
      finishEditing();
      return;
    }
    if (
      (e.key === "Backspace" || e.key === "ArrowUp") &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.isComposing &&
      e.keyCode !== 229 &&
      ta.selectionStart === 0 &&
      ta.selectionEnd === 0
    ) {
      const titleEl = titleRef.current;
      if (titleEl) {
        e.preventDefault();
        titleEl.focus({ preventScroll: true });
        const end = titleEl.value.length;
        titleEl.setSelectionRange(end, end);
      }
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
    if (next && (barRef.current?.contains(next) || surfaceRef.current?.contains(next))) return;
    setWriting(false);
  }

  function handleSurfaceClick(e: MouseEvent) {
    const surface = surfaceRef.current;
    const ta = textareaRef.current;
    if (!surface || !ta || e.target !== surface) return;
    const rect = surface.getBoundingClientRect();
    const margin = Math.max(0, (surface.clientWidth - 680) / 2);
    if (e.clientX < rect.left + margin || e.clientX > rect.left + surface.clientWidth - margin) {
      return;
    }
    ta.focus({ preventScroll: true });
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
  }

  const statusText = limit || status;
  const statusState =
    limit || status === "Not saved — retrying" ? "error" : status === "Saving" ? "saving" : "saved";
  const noteTitle = noteLocked && !decrypted ? lockedTitle : deriveTitle(body);

  return (
    <main class="pane-detail">
      <header class="topbar">
        <button
          type="button"
          class="icon-btn mobile-only"
          aria-label="Back to list"
          onClick={() => void handleBackClick()}
        >
          <IconBack />
        </button>
        {noteLocked && (
          <span class="editor-pill">
            <IconLock size={12} />
            Locked
          </span>
        )}
        {agentTag && (
          <span class="editor-pill">
            <IconSparkle size={12} class="agent-mark" />
            Edited by agent
          </span>
        )}
        <div class="topbar-spacer" />
        {sessionUnlocked && (
          <button
            type="button"
            class="icon-btn"
            aria-label="Lock notes"
            title="Lock notes"
            onClick={() => void handleManualLockClick()}
          >
            <IconUnlock size={18} />
          </button>
        )}
        {!readOnly &&
          !lockedGate &&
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
                {dates && (
                  <button
                    type="button"
                    role="menuitem"
                    class="menu-item"
                    onClick={() => void togglePin()}
                  >
                    {pinnedAt === null ? <IconPin /> : <IconUnpin />}
                    <span>{pinnedAt === null ? "Pin to top" : "Unpin"}</span>
                  </button>
                )}
                <button type="button" role="menuitem" class="menu-item" onClick={openMove}>
                  <IconFolder />
                  <span>Move to folder</span>
                </button>
                {noteLocked ? (
                  <button type="button" role="menuitem" class="menu-item" onClick={openRemoveLock}>
                    <IconUnlock size={17} />
                    <span>Remove lock</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    class="menu-item"
                    onClick={() => void openLockNote()}
                  >
                    <IconLock size={17} />
                    <span>Lock note</span>
                  </button>
                )}
                <hr class="menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  class="menu-item danger"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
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
        {lockedGate ? (
          sessionUnlocked && decryptError ? (
            <div class="detail-empty">{decryptError}</div>
          ) : lockUi ? (
            <lockUi.UnlockPanel title={lockedTitle} />
          ) : (
            <div class="detail-empty">Locked note</div>
          )
        ) : (
          <>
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
            {/* Always in the page while unlocked, so a tap can focus it at once and open the phone keyboard. */}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: clicking empty canvas focuses the body textarea. */}
            {/* biome-ignore lint/a11y/noStaticElementInteractions: background canvas tap-to-focus helper. */}
            <div
              ref={surfaceRef}
              class="editor-surface"
              hidden={!editingNow}
              onClick={handleSurfaceClick}
            >
              <div class="editor-grow editor-title-wrap" data-replicated-value={titleText || " "}>
                <textarea
                  ref={titleRef}
                  class="editor-title"
                  rows={1}
                  aria-label="Note title"
                  placeholder="Title"
                  enterkeyhint="next"
                  readOnly={readOnly}
                  value={titleText}
                  onFocus={() => setWriting(true)}
                  onBlur={handleFocusOut}
                  onKeyDown={handleTitleKeyDown}
                  onPaste={handleTitlePaste}
                  onInput={handleTitleInput}
                />
              </div>
              <div class="editor-grow editor-body-wrap" data-replicated-value={`${contentText}\n`}>
                <textarea
                  ref={textareaRef}
                  class="editor-textarea"
                  aria-label="Note content"
                  placeholder="Start writing…"
                  readOnly={readOnly}
                  value={contentText}
                  onFocus={() => setWriting(true)}
                  onBlur={handleFocusOut}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  onInput={(e) => {
                    applyFields(titleTextRef.current, e.currentTarget.value, false);
                  }}
                />
              </div>
            </div>
          </>
        )}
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
        <MoveView
          current={pathRef.current}
          onPick={(p) => void handleMove(p)}
          onClose={() => setMoving(false)}
        />
      )}

      {lockUi && lockModal === "setup" && (
        <lockUi.LockSetupDialog
          onDone={() => {
            const next = afterLockAuth;
            setAfterLockAuth(null);
            setLockModal(next);
          }}
          onCancel={cancelLockFlow}
          onAlreadySetup={() => setLockModal("unlock")}
        />
      )}

      {lockUi && lockModal === "unlock" && (
        <lockUi.UnlockDialog
          onUnlocked={() => {
            const next = afterLockAuth;
            setAfterLockAuth(null);
            setLockModal(next);
          }}
          onCancel={cancelLockFlow}
        />
      )}

      {lockUi && lockModal === "lock" && (
        <lockUi.LockNoteDialog
          body={body}
          isExisting={latestVersionRef.current > 0}
          onConfirm={(title) => void handleConfirmLock(title)}
          onCancel={cancelLockFlow}
        />
      )}

      {lockUi && lockModal === "remove" && decrypted && (
        <lockUi.RemoveLockDialog
          title={noteTitle}
          onConfirm={() => void handleConfirmRemoveLock()}
          onCancel={() => setLockModal(null)}
        />
      )}

      <dialog
        ref={dirtyDialogRef}
        aria-labelledby="dirty-locked-title"
        onClose={() => void handleDirtyDialogClose()}
      >
        <h1 id="dirty-locked-title" class="dialog-title">
          Unsaved edits
        </h1>
        <p class="dialog-body">
          {dirtyPrompt === "lock"
            ? "Your latest edits haven’t finished saving yet. Locking will keep them encrypted in this tab until you unlock again."
            : "Your latest edits to this locked note haven’t saved yet. Leaving now may lose them if the save cannot finish."}
        </p>
        <form method="dialog" class="dialog-actions">
          <button type="submit" value="cancel" class="btn" autofocus>
            Stay
          </button>
          <button type="submit" value="proceed" class="btn primary">
            {dirtyPrompt === "lock" ? "Lock anyway" : "Leave"}
          </button>
        </form>
      </dialog>
    </main>
  );
}
