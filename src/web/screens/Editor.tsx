import { useEffect, useRef, useState } from "preact/hooks";
import type { Note } from "../../server/types.js";
import { ApiError, api } from "../api.js";
import { dropCachedNote, getCachedNote, setCachedNote } from "../cache.js";
import { clearDraft, loadDraft } from "../drafts.js";
import { navigate } from "../router.js";
import { createSaver, type SaveStatus } from "../saver.js";

interface EditorProps {
  id: string;
  onSaved: (note: Note) => void;
  onDeleted: (id: string) => void;
  onConflictCreated: (noteId: string) => void;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isSafeUrl(href: string | null | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim().toLowerCase();
  if (
    trimmed.startsWith("javascript:") ||
    trimmed.startsWith("vbscript:") ||
    trimmed.startsWith("data:")
  ) {
    return false;
  }
  return true;
}

async function renderSafeMarkdown(markdown: string): Promise<string> {
  const { Marked, Renderer } = await import("marked");
  const renderer = new Renderer();
  renderer.html = ({ text }) => escapeHtml(text);
  const origLink = renderer.link.bind(renderer);
  renderer.link = (token) => {
    if (!isSafeUrl(token.href)) return escapeHtml(token.text);
    return origLink(token);
  };
  const origImage = renderer.image.bind(renderer);
  renderer.image = (token) => {
    if (!isSafeUrl(token.href)) return escapeHtml(token.text);
    return origImage(token);
  };
  const instance = new Marked({ renderer, gfm: true, breaks: true });
  return await instance.parse(markdown);
}

export function Editor({ id, onSaved, onDeleted, onConflictCreated }: EditorProps) {
  const [body, setBody] = useState("");
  const [status, setStatus] = useState<SaveStatus | "">("");
  const [preview, setPreview] = useState(false);
  const [previewHtml, setPreviewHtml] = useState("");
  const [conflict, setConflict] = useState<{ id: string; title: string } | null>(null);
  const [agentTag, setAgentTag] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const saverRef = useRef<ReturnType<typeof createSaver> | null>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLElement>(null);

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onConflictCreatedRef = useRef(onConflictCreated);
  onConflictCreatedRef.current = onConflictCreated;

  function buildSaver(noteId: string, baseVersion: number) {
    saverRef.current?.dispose();
    const saver = createSaver({
      id: noteId,
      baseVersion,
      put: async (targetId, nextBody, version) => {
        const res = await api.put(targetId, nextBody, version);
        if (res.ok) {
          void setCachedNote(res.note);
          if (targetId === noteId) {
            setAgentTag(res.note.updatedBy !== "owner" ? res.note.updatedBy : null);
            onSavedRef.current(res.note);
          } else {
            onConflictCreatedRef.current(targetId);
          }
        }
        return res;
      },
      newId: () => crypto.randomUUID(),
      onStatus: (s) => setStatus(s),
      onConflict: (copy, server) => {
        void setCachedNote(server);
        setBody(server.body);
        setAgentTag(server.updatedBy !== "owner" ? server.updatedBy : null);
        setConflict(copy);
        onSavedRef.current(server);
      },
    });
    saverRef.current = saver;
    return saver;
  }

  useEffect(() => {
    let cancelled = false;
    setPreview(false);
    setPreviewHtml("");
    setConflict(null);
    setStatus("");
    setAgentTag(null);

    const draft = loadDraft(id);
    if (draft) {
      setBody(draft.body);
      const saver = buildSaver(id, draft.baseVersion);
      saver.edit(draft.body);
      void saver.flush();
    } else {
      setBody("");
      buildSaver(id, 0);
    }

    async function load() {
      if (!draft) {
        const cached = await getCachedNote(id);
        if (!cancelled && cached && !loadDraft(id)) {
          setBody(cached.body);
          setAgentTag(cached.updatedBy !== "owner" ? cached.updatedBy : null);
          buildSaver(id, cached.version);
        }
      }
      try {
        const remote = await api.get(id);
        if (cancelled) return;
        void setCachedNote(remote);
        setAgentTag(remote.updatedBy !== "owner" ? remote.updatedBy : null);
        if (!loadDraft(id)) {
          setBody(remote.body);
          buildSaver(id, remote.version);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404 && !draft) {
          buildSaver(id, 0);
          textareaRef.current?.focus();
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

  useEffect(() => {
    if (!preview) return;
    let cancelled = false;
    void renderSafeMarkdown(body).then((html) => {
      if (!cancelled) setPreviewHtml(html);
    });
    return () => {
      cancelled = true;
    };
  }, [preview, body]);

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
      const menuW = menu.offsetWidth || 168;
      const left = Math.max(8, Math.min(r.right - menuW, window.innerWidth - menuW - 8));
      menu.style.left = `${left}px`;
      menu.style.top = `${r.bottom + 6}px`;
    };
    menu.addEventListener("toggle", onToggle);
    return () => menu.removeEventListener("toggle", onToggle);
  }, []);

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
    setDeleting(true);
    try {
      saverRef.current?.dispose();
      saverRef.current = null;
      clearDraft(id);
      await dropCachedNote(id);
      try {
        await api.remove(id);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
      onDeleted(id);
      navigate("/");
    } finally {
      setDeleting(false);
    }
  }

  useEffect(() => {
    const el = previewRef.current;
    if (!preview || !el) return;
    const onClick = (e: MouseEvent) => {
      const target = (e.target as HTMLElement | null)?.closest("a");
      if (!target) return;
      const href = target.getAttribute("href");
      if (href?.startsWith("/n/")) {
        e.preventDefault();
        navigate(href);
      }
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, [preview]);

  return (
    <main class="pane-detail">
      <header class="topbar">
        <button
          type="button"
          class="icon-btn mobile-only"
          aria-label="Back to list"
          onClick={() => navigate("/")}
        >
          ‹
        </button>
        {agentTag && (
          <span class="settings-row-meta" style={{ paddingLeft: "8px" }}>
            ✦ Edited by agent
          </span>
        )}
        <div class="topbar-spacer" />
        <button
          ref={menuBtnRef}
          id="editor-menu-trigger"
          type="button"
          class="icon-btn"
          aria-label="More actions"
          aria-haspopup="menu"
          popovertarget="editor-menu"
        >
          ···
        </button>
        <div ref={menuRef} id="editor-menu" popover="auto" class="menu-popover">
          <div
            class="menu-list"
            role="menu"
            aria-labelledby="editor-menu-trigger"
            onKeyDown={handleMenuKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              onClick={() => {
                closeMenu();
                setPreview((p) => !p);
              }}
            >
              {preview ? "Edit" : "Preview"}
            </button>
            <button
              type="button"
              role="menuitem"
              class="menu-item danger"
              onClick={openDeleteConfirm}
            >
              Delete
            </button>
          </div>
        </div>
      </header>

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

      <div class="editor-wrap">
        {preview ? (
          <article
            ref={previewRef}
            class="editor-preview"
            dangerouslySetInnerHTML={{ __html: previewHtml }}
          />
        ) : (
          <textarea
            ref={textareaRef}
            class="editor-textarea"
            aria-label="Note content"
            placeholder="Title"
            value={body}
            onInput={(e) => {
              const next = e.currentTarget.value;
              setBody(next);
              saverRef.current?.edit(next);
            }}
          />
        )}
        <div class="save-status" aria-live="polite">
          {status}
        </div>
      </div>

      <dialog ref={dialogRef} aria-labelledby="delete-dialog-title" onClose={handleDialogClose}>
        <h1 id="delete-dialog-title" class="dialog-title">
          Delete this note?
        </h1>
        <p>This removes the note from your list.</p>
        <form method="dialog" class="dialog-actions">
          <button type="submit" value="cancel" class="btn" autofocus>
            Cancel
          </button>
          <button type="submit" value="delete" class="btn danger">
            Delete
          </button>
        </form>
      </dialog>
    </main>
  );
}
