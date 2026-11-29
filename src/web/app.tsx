import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { Note, NoteSummary } from "../server/types.js";
import { api } from "./api.js";
import { getCachedList, setCachedList } from "./cache.js";
import { IconMark, IconPlus } from "./icons.js";
import { navigate, route } from "./router.js";
import { resumeDrafts } from "./saver.js";
import { Editor } from "./screens/Editor.js";
import { List } from "./screens/List.js";
import { Login } from "./screens/Login.js";
import { Settings } from "./screens/Settings.js";

function noteToSummary(note: Note): NoteSummary {
  const lines = note.body.split(/\r?\n/);
  const titleIdx = lines.findIndex((l) => l.trim().length > 0);
  const snippet =
    titleIdx === -1
      ? ""
      : lines
          .slice(titleIdx + 1)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120);
  return {
    id: note.id,
    title: note.title,
    path: note.path,
    updatedAt: note.updatedAt,
    updatedBy: note.updatedBy,
    snippet,
  };
}

export function App() {
  const current = route.value;
  const [auth, setAuth] = useState<{ checked: boolean; signedIn: boolean; hasOwner: boolean }>({
    checked: false,
    signedIn: false,
    hasOwner: true,
  });
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [loadingList, setLoadingList] = useState(false);

  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadingMoreRef = useRef(false);

  const fetchList = useCallback(async (q: string) => {
    setLoadingList(true);
    try {
      const trimmed = q.trim();
      const res = await api.list(trimmed || undefined);
      setNotes(res.notes);
      setNextCursor(res.nextCursor);
      if (!trimmed) {
        void setCachedList(res.notes);
      }
    } catch {
      // Keep cached list visible if offline.
    } finally {
      setLoadingList(false);
    }
  }, []);

  const refreshAfterAuth = useCallback(async () => {
    await fetchList("");
    const cur = route.value;
    const openId = cur.screen === "editor" ? cur.id : null;
    await resumeDrafts(api.put, () => crypto.randomUUID(), undefined, openId);
    await fetchList("");
  }, [fetchList]);

  useEffect(() => {
    let cancelled = false;
    // Render cached list immediately before network auth check.
    void getCachedList().then((cached) => {
      if (!cancelled && cached) setNotes(cached);
    });

    void api
      .me()
      .then((me) => {
        if (cancelled) return;
        setAuth({ checked: true, signedIn: me.signedIn, hasOwner: me.hasOwner });
        const cur = route.value;
        if (!me.signedIn) {
          if (cur.screen !== "login" && cur.screen !== "setup") {
            navigate(me.hasOwner ? "/login" : "/setup", { replace: true });
          }
        } else {
          if (cur.screen === "login" || cur.screen === "setup") {
            navigate("/", { replace: true });
          }
          void refreshAfterAuth();
        }
      })
      .catch(() => {
        // Offline cold start: keep showing cached notes shell rather than forcing login.
        if (!cancelled) {
          setAuth({ checked: false, signedIn: false, hasOwner: true });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [refreshAfterAuth]);

  // Redirect /new to a freshly generated UUID note
  useEffect(() => {
    if (current.screen === "new" && auth.signedIn) {
      navigate(`/n/${crypto.randomUUID()}`, { replace: true });
    }
  }, [current.screen, auth.signedIn]);

  function handleQueryChange(next: string) {
    setQuery(next);
    clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(() => {
      void fetchList(next);
    }, 150);
  }

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    try {
      const trimmed = query.trim();
      const res = await api.list(trimmed || undefined, nextCursor);
      setNotes((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        const merged = [...prev, ...res.notes.filter((n) => !seen.has(n.id))];
        if (!trimmed) void setCachedList(merged);
        return merged;
      });
      setNextCursor(res.nextCursor);
    } finally {
      loadingMoreRef.current = false;
    }
  }, [nextCursor, query]);

  const handleNoteSaved = useCallback(
    (note: Note) => {
      if (query.trim()) {
        void fetchList(query);
        return;
      }
      const summary = noteToSummary(note);
      setNotes((prev) => {
        const next = [summary, ...prev.filter((n) => n.id !== note.id)];
        void setCachedList(next);
        return next;
      });
    },
    [query, fetchList],
  );

  const handleNoteDeleted = useCallback(
    (id: string) => {
      setNotes((prev) => {
        const next = prev.filter((n) => n.id !== id);
        if (!query.trim()) void setCachedList(next);
        return next;
      });
    },
    [query],
  );

  if (current.screen === "setup") {
    return (
      <Login
        mode="setup"
        initialCode={current.code}
        hasOwner={auth.hasOwner}
        onSignedIn={() => {
          setAuth({ checked: true, signedIn: true, hasOwner: true });
          navigate("/", { replace: true });
          void refreshAfterAuth();
        }}
      />
    );
  }

  if (current.screen === "login" || (auth.checked && !auth.signedIn)) {
    return (
      <Login
        mode={auth.hasOwner ? "login" : "setup"}
        hasOwner={auth.hasOwner}
        onSignedIn={() => {
          setAuth({ checked: true, signedIn: true, hasOwner: true });
          navigate("/", { replace: true });
          void refreshAfterAuth();
        }}
      />
    );
  }

  const activeId = current.screen === "editor" ? current.id : null;
  const viewMode = current.screen === "list" ? "list" : "detail";

  return (
    <div class="shell" data-view={viewMode}>
      <List
        notes={notes}
        activeId={activeId}
        query={query}
        loading={loadingList}
        hasMore={nextCursor !== null}
        onQueryChange={handleQueryChange}
        onLoadMore={handleLoadMore}
      />
      {current.screen === "editor" ? (
        <Editor
          key={current.id}
          id={current.id}
          onSaved={handleNoteSaved}
          onDeleted={handleNoteDeleted}
          onConflictCreated={() => void fetchList(query)}
        />
      ) : current.screen === "settings" ? (
        <Settings
          onSignedOut={() => {
            setAuth({ checked: true, signedIn: false, hasOwner: true });
            setNotes([]);
            navigate("/login", { replace: true });
          }}
        />
      ) : (
        <main class="pane-detail">
          <div class="detail-empty">
            <IconMark size={44} />
            <div>Select a note or start a new one.</div>
            <button type="button" class="btn text-accent" onClick={() => navigate("/new")}>
              <IconPlus size={17} />
              <span>New note</span>
            </button>
          </div>
        </main>
      )}
    </div>
  );
}
