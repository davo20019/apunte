import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { Note, NoteSummary } from "../server/types.js";
import { api, type MeAccount, type MeResponse } from "./api.js";
import { getCachedList, setCachedList } from "./cache.js";
import { saveDraft } from "./drafts.js";
import { IconMark, IconPlus } from "./icons.js";
import { passkeyOffer } from "./passkey.js";
import { navigate, type Route, route } from "./router.js";
import { resumeDrafts } from "./saver.js";
import { Editor } from "./screens/Editor.js";
import { Join } from "./screens/Join.js";
import { List } from "./screens/List.js";
import { Login } from "./screens/Login.js";
import { Recover } from "./screens/Recover.js";
import { Settings } from "./screens/Settings.js";
import { SignIn } from "./screens/SignIn.js";
import { Welcome } from "./screens/Welcome.js";
import { composeShared, stashShare, takeShare } from "./share.js";

interface Auth {
  checked: boolean;
  signedIn: boolean;
  hasOwner: boolean;
  hosted: boolean;
  priceLabel?: string;
  account?: MeAccount;
}

function toAuth(me: MeResponse): Auth {
  return {
    checked: true,
    signedIn: me.signedIn,
    hasOwner: me.hasOwner ?? true,
    hosted: me.hosted,
    priceLabel: me.priceLabel,
    account: me.account,
  };
}

// Screens that only exist in hosted mode; self-host treats their paths as unknown.
function isHostedScreen(screen: Route["screen"]): boolean {
  return (
    screen === "join" ||
    screen === "welcome" ||
    screen === "finish" ||
    screen === "recover" ||
    screen === "signin" ||
    screen === "email-link"
  );
}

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

type ImportScreen = typeof import("./screens/Import.js").Import;

export function App() {
  const current = route.value;
  const [ImportView, setImportView] = useState<ImportScreen | null>(null);
  const [auth, setAuth] = useState<Auth>({
    checked: false,
    signedIn: false,
    hasOwner: true,
    hosted: false,
  });
  const lapsed = auth.hosted && auth.account?.state === "lapsed";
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
        setAuth(toAuth(me));
        const cur = route.value.screen;
        const onAuth = cur === "login" || cur === "setup";
        const onHosted = me.hosted && isHostedScreen(cur);
        if (!me.signedIn) {
          if (!onAuth && !onHosted) {
            navigate(me.hosted || me.hasOwner ? "/login" : "/setup", { replace: true });
          }
        } else {
          // Welcome and finish still run when signed in: a renewal returns to /welcome.
          if (
            onAuth ||
            cur === "join" ||
            cur === "recover" ||
            cur === "signin" ||
            cur === "email-link" ||
            (!me.hosted && isHostedScreen(cur))
          ) {
            navigate("/", { replace: true });
          }
          void refreshAfterAuth();
        }
      })
      .catch(() => {
        // Offline cold start: keep showing cached notes shell rather than forcing login.
        if (!cancelled) {
          setAuth({ checked: false, signedIn: false, hasOwner: true, hosted: false });
          if (isHostedScreen(route.value.screen)) navigate("/", { replace: true });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [refreshAfterAuth]);

  // The import screen and its parsers load only when someone opens it.
  useEffect(() => {
    if (current.screen !== "import" || ImportView) return;
    void import("./screens/Import.js").then((m) => setImportView(() => m.Import));
  }, [current.screen, ImportView]);

  // Shared from another app: open it as a new note, or keep it until after sign-in.
  useEffect(() => {
    const shared = current.screen === "share" ? composeShared(current) : null;
    if (!auth.signedIn) {
      if (shared) stashShare(shared);
      return;
    }
    const body = shared ?? takeShare();
    if (shared !== null) takeShare();
    if (!body || lapsed) {
      if (current.screen === "share") navigate("/", { replace: true });
      return;
    }
    const id = crypto.randomUUID();
    // A draft is saved like typing: the editor opens it and sends it with the usual checks.
    saveDraft({ id, body, baseVersion: 0, at: Date.now() });
    navigate(`/n/${id}`, { replace: true });
  }, [current, auth.signedIn, lapsed]);

  // Redirect /new to a freshly generated UUID note
  useEffect(() => {
    if (current.screen === "new" && auth.signedIn) {
      navigate(lapsed ? "/" : `/n/${crypto.randomUUID()}`, { replace: true });
    }
  }, [current.screen, auth.signedIn, lapsed]);

  const handleSignedIn = () => {
    setAuth((a) => ({ ...a, checked: true, signedIn: true, hasOwner: true }));
    navigate("/", { replace: true });
    void refreshAfterAuth();
    // Hosted mode shows the account, which only /me knows.
    if (auth.hosted) void api.me().then((me) => setAuth(toAuth(me)));
  };

  // After a hosted sign-up, recovery, emailed sign-in or renewal: read the account again and open the notes.
  const handleHostedDone = async () => {
    try {
      const me = await api.me();
      setAuth(toAuth(me));
      navigate(me.signedIn ? "/" : "/login", { replace: true });
      if (me.signedIn) void refreshAfterAuth();
    } catch {
      window.location.replace("/");
    }
  };

  const handlePlanEnded = useCallback(() => {
    setAuth((a) => (a.account ? { ...a, account: { ...a.account, state: "lapsed" } } : a));
  }, []);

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

  if (isHostedScreen(current.screen)) {
    // Wait for /me: these screens exist only in hosted mode, and each link is used once.
    if (!auth.checked || !auth.hosted) return null;
    if (current.screen === "welcome" || current.screen === "finish") {
      return (
        <Welcome
          key={current.screen}
          kind={current.screen}
          value={current.screen === "welcome" ? current.session : current.token}
          onDone={() => void handleHostedDone()}
        />
      );
    }
    if (!auth.signedIn) {
      if (current.screen === "join") return <Join />;
      if (current.screen === "signin") {
        return <SignIn token={current.token} onDone={() => void handleHostedDone()} />;
      }
      return (
        <Recover
          key={current.screen}
          kind={current.screen === "email-link" ? "signin" : "recover"}
        />
      );
    }
  }

  if (current.screen === "setup") {
    return (
      <Login
        mode="setup"
        initialCode={current.code}
        hasOwner={auth.hasOwner}
        hosted={auth.hosted}
        onSignedIn={handleSignedIn}
      />
    );
  }

  if (current.screen === "login" || (auth.checked && !auth.signedIn)) {
    return (
      <Login
        mode={auth.hasOwner ? "login" : "setup"}
        hasOwner={auth.hasOwner}
        hosted={auth.hosted}
        priceLabel={auth.priceLabel}
        onSignedIn={handleSignedIn}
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
        lapsed={lapsed}
      />
      {current.screen === "editor" ? (
        <Editor
          key={current.id}
          id={current.id}
          onSaved={handleNoteSaved}
          onDeleted={handleNoteDeleted}
          onConflictCreated={() => void fetchList(query)}
          readOnly={lapsed}
          onPlanEnded={handlePlanEnded}
        />
      ) : current.screen === "import" ? (
        ImportView ? (
          <ImportView onImported={() => void fetchList("")} />
        ) : (
          <main class="pane-detail" />
        )
      ) : current.screen === "settings" ? (
        <Settings
          account={auth.hosted ? auth.account : undefined}
          onSignedOut={() => {
            setAuth((a) => ({
              ...a,
              checked: true,
              signedIn: false,
              hasOwner: true,
              account: undefined,
            }));
            setNotes([]);
            passkeyOffer.value = false;
            navigate("/login", { replace: true });
          }}
        />
      ) : (
        <main class="pane-detail">
          <div class="detail-empty">
            <IconMark size={44} />
            <div>Select a note or start a new one.</div>
            {!lapsed && (
              <button type="button" class="btn text-accent" onClick={() => navigate("/new")}>
                <IconPlus size={17} />
                <span>New note</span>
              </button>
            )}
          </div>
        </main>
      )}
    </div>
  );
}
