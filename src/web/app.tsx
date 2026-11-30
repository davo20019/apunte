import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Note, NoteSummary } from "../server/types.js";
import { bodyPreview } from "../shared/plain.js";
import { makeSnippet } from "../shared/snippet.js";
import { api, errorText, type MeAccount, type MeResponse } from "./api.js";
import {
  getCachedList,
  getCachedPinned,
  setCachedList,
  setCachedNote,
  setCachedPinned,
} from "./cache.js";
import { clearDraft, markStarted, saveDraft } from "./drafts.js";
import { inFolder, setNewNoteFolder } from "./folders.js";
import { IconMark, IconPlus } from "./icons.js";
import { clearLockSession, initLockLifecycle, refreshLockState } from "./lock-session.js";
import { passkeyOffer } from "./passkey.js";
import { placeNote } from "./pins.js";
import { listFolder, listHref, navigate, type Route, route } from "./router.js";
import { resumeDrafts } from "./saver.js";
import { Editor } from "./screens/Editor.js";
import { HomeHeader } from "./screens/HomeHeader.js";
import { Join } from "./screens/Join.js";
import { List } from "./screens/List.js";
import { Login } from "./screens/Login.js";
import { Recover } from "./screens/Recover.js";
import { Settings } from "./screens/Settings.js";
import { SignIn } from "./screens/SignIn.js";
import { Welcome } from "./screens/Welcome.js";
import { composeShared, stashShare, takeShare } from "./share.js";
import { showToast } from "./toast.js";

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
  const locked = note.locked !== null;
  return {
    id: note.id,
    title: note.title,
    path: note.path,
    updatedAt: note.updatedAt,
    updatedBy: note.updatedBy,
    snippet: locked ? "" : makeSnippet(note.body),
    preview: locked ? "" : bodyPreview(note.body),
    locked,
    pinnedAt: note.pinnedAt ?? null,
  };
}

type ImportScreen = typeof import("./screens/Import.js").Import;
type FoldersScreen = typeof import("./screens/Folders.js").Folders;
type TrashScreen = typeof import("./screens/Trash.js").Trash;

const NO_NOTES: NoteSummary[] = [];

const keepIn = (folder: string | null) => (list: NoteSummary[]) =>
  folder ? list.filter((n) => inFolder(n.path, folder)) : list;

export function App() {
  const current = route.value;
  const folder = listFolder.value;
  const [ImportView, setImportView] = useState<ImportScreen | null>(null);
  const [FoldersView, setFoldersView] = useState<FoldersScreen | null>(null);
  const [TrashView, setTrashView] = useState<TrashScreen | null>(null);
  const [auth, setAuth] = useState<Auth>({
    checked: false,
    signedIn: false,
    hasOwner: true,
    hosted: false,
  });
  const lapsed = auth.hosted && auth.account?.state === "lapsed";
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  // Pinned notes, shown above the rest; a search ignores them.
  const [pinned, setPinned] = useState<NoteSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [loadingList, setLoadingList] = useState(false);

  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadingMoreRef = useRef(false);
  // Which list request is the latest, so an older answer (another folder, an older search) is dropped.
  const listSeqRef = useRef(0);
  // Bumped whenever a server answer is shown, so the device's copy never replaces it.
  const shownRef = useRef(0);
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const queryRef = useRef(query);
  queryRef.current = query;
  const hasMoreRef = useRef(false);
  hasMoreRef.current = nextCursor !== null;
  // Set by "Search all folders": the next folder change keeps the search.
  const keepQueryRef = useRef(false);

  const fetchList = useCallback(async (q: string): Promise<NoteSummary[]> => {
    const seq = ++listSeqRef.current;
    const inside = folderRef.current;
    setLoadingList(true);
    try {
      const trimmed = q.trim();
      // Inside a folder, the list and search cover that folder and the ones below it.
      // The plain list comes in two parts: the pinned notes, then the rest page by page.
      const [res, pins] = await Promise.all([
        api.list(
          trimmed || undefined,
          undefined,
          inside ?? undefined,
          trimmed ? undefined : "exclude",
        ),
        trimmed ? null : api.list(undefined, undefined, inside ?? undefined, "only"),
      ]);
      if (seq !== listSeqRef.current) return [];
      shownRef.current++;
      const all = [...(pins?.notes ?? []), ...res.notes];
      // Purge any stale local drafts for notes locked elsewhere.
      for (const summary of all) {
        if (summary.locked) clearDraft(summary.id);
      }
      setNotes(res.notes);
      if (pins) setPinned(pins.notes);
      setNextCursor(res.nextCursor);
      if (!trimmed && !inside) {
        void setCachedList(res.notes);
        if (pins) void setCachedPinned(pins.notes);
      }
      return all;
    } catch {
      // Keep cached list visible if offline.
      return [];
    } finally {
      if (seq === listSeqRef.current) setLoadingList(false);
    }
  }, []);

  const refreshAfterAuth = useCallback(async () => {
    const [summaries] = await Promise.all([fetchList(""), refreshLockState()]);
    const lockedIds = new Set(summaries.filter((n) => n.locked).map((n) => n.id));
    const cur = route.value;
    const openId = cur.screen === "editor" ? cur.id : null;
    await resumeDrafts(api.put, () => crypto.randomUUID(), undefined, openId, lockedIds);
    await fetchList("");
  }, [fetchList]);

  useEffect(() => {
    initLockLifecycle();
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Render cached list immediately before network auth check.
    void Promise.all([getCachedList(), getCachedPinned()]).then(([cached, pins]) => {
      if (cancelled || shownRef.current !== 0) return;
      if (cached) setNotes(keepIn(folderRef.current)(cached));
      if (pins) setPinned(keepIn(folderRef.current)(pins));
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

  // Another folder (or every note): show what the device has for it, then ask the server.
  const signedIn = auth.signedIn;
  const shownFolderRef = useRef(folder);
  useEffect(() => {
    if (shownFolderRef.current === folder) return;
    shownFolderRef.current = folder;
    const keepQuery = keepQueryRef.current;
    keepQueryRef.current = false;
    if (!signedIn) return;
    setNextCursor(null);
    // "Search all folders" runs the same search here; any other move starts a new list.
    if (keepQuery && queryRef.current.trim()) {
      void fetchList(queryRef.current);
      return;
    }
    if (queryRef.current) setQuery("");
    const shown = shownRef.current;
    void fetchList("");
    void Promise.all([getCachedList(), getCachedPinned()]).then(([cached, pins]) => {
      if (shown !== shownRef.current || folder !== folderRef.current) return;
      if (cached) setNotes(keepIn(folder)(cached));
      if (pins) setPinned(keepIn(folder)(pins));
    });
  }, [folder, signedIn, fetchList]);

  // The folders screen loads only when someone opens it.
  useEffect(() => {
    if (current.screen !== "folders" || FoldersView) return;
    void import("./screens/Folders.js").then((m) => setFoldersView(() => m.Folders));
  }, [current.screen, FoldersView]);

  // So does Recently deleted.
  useEffect(() => {
    if (current.screen !== "trash" || TrashView) return;
    void import("./screens/Trash.js").then((m) => setTrashView(() => m.Trash));
  }, [current.screen, TrashView]);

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
      const id = crypto.randomUUID();
      markStarted(id);
      // A note started while a folder is open goes into that folder.
      if (!lapsed && listFolder.value) setNewNoteFolder(id, listFolder.value);
      navigate(lapsed ? listHref(listFolder.value) : `/n/${id}`, { replace: true });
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

  // From a search inside a folder: the same search, in every note.
  const handleSearchAll = useCallback(() => {
    keepQueryRef.current = true;
    navigate("/");
  }, []);

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    try {
      const seq = listSeqRef.current;
      const inside = folderRef.current;
      const trimmed = query.trim();
      const res = await api.list(
        trimmed || undefined,
        nextCursor,
        inside ?? undefined,
        trimmed ? undefined : "exclude",
      );
      if (seq !== listSeqRef.current) return;
      setNotes((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        const merged = [...prev, ...res.notes.filter((n) => !seen.has(n.id))];
        if (!trimmed && !inside) void setCachedList(merged);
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
      const inside = folderRef.current;
      // A note moved out of the folder on screen leaves its list; a pinned one goes up top.
      const opts = { fits: !inside || inFolder(note.path, inside), hasMore: hasMoreRef.current };
      setPinned((prev) => {
        const next = placeNote({ pinned: prev, notes: [] }, summary, opts).pinned;
        if (!inside) void setCachedPinned(next);
        return next;
      });
      setNotes((prev) => {
        const next = placeNote({ pinned: [], notes: prev }, summary, opts).notes;
        if (!inside) void setCachedList(next);
        return next;
      });
    },
    [query, fetchList],
  );

  // A note back from Recently deleted takes its place in the list again.
  const handleNoteRestored = useCallback(() => {
    void fetchList(queryRef.current);
  }, [fetchList]);

  // Undo puts the note back the way Restore in Recently deleted does, and opens it again.
  const undoDelete = useCallback(
    async (id: string) => {
      try {
        const restored = await api.restore(id);
        await setCachedNote(restored);
        handleNoteRestored();
        void refreshLockState();
        navigate(`/n/${id}`);
      } catch (err) {
        showToast(errorText(err, "Could not undo. It’s in Recently deleted."));
      }
    },
    [handleNoteRestored],
  );

  const handleNoteDeleted = useCallback(
    (id: string) => {
      const cache = !query.trim() && !folderRef.current;
      setNotes((prev) => {
        const next = prev.filter((n) => n.id !== id);
        if (cache) void setCachedList(next);
        return next;
      });
      setPinned((prev) => {
        const next = prev.filter((n) => n.id !== id);
        if (cache) void setCachedPinned(next);
        return next;
      });
      showToast("Moved to Recently deleted", { label: "Undo", run: () => void undoDelete(id) });
    },
    [query, undoDelete],
  );

  // A search shows one flat list. Otherwise a pinned note shows once, up top, even while
  // the last search's results are still on screen.
  const shownPins = query.trim() ? NO_NOTES : pinned;
  const listed = useMemo(() => {
    if (shownPins.length === 0) return notes;
    const ids = new Set(shownPins.map((n) => n.id));
    return notes.filter((n) => !ids.has(n.id));
  }, [notes, shownPins]);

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

  if (current.screen === "trash") {
    return (
      <div class="shell" data-view={current.id ? "detail" : "list"}>
        {TrashView ? (
          <TrashView id={current.id} lapsed={lapsed} onRestored={handleNoteRestored} />
        ) : (
          <aside class="pane-list" />
        )}
      </div>
    );
  }

  const activeId = current.screen === "editor" ? current.id : null;
  const viewMode = current.screen === "list" || current.screen === "folders" ? "list" : "detail";

  return (
    <div class="shell" data-view={viewMode}>
      {current.screen === "folders" ? (
        FoldersView ? (
          <FoldersView lapsed={lapsed} onSearch />
        ) : (
          <aside class="pane-list" aria-label="Apuntes">
            <HomeHeader segment="folders" lapsed={lapsed} />
          </aside>
        )
      ) : (
        <List
          notes={listed}
          pinned={shownPins}
          folder={folder}
          activeId={activeId}
          query={query}
          loading={loadingList}
          hasMore={nextCursor !== null}
          onQueryChange={handleQueryChange}
          onLoadMore={handleLoadMore}
          onSearchAll={handleSearchAll}
          lapsed={lapsed}
        />
      )}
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
          advanced={current.advanced === true}
          account={auth.hosted ? auth.account : undefined}
          onLockReset={() => void fetchList("")}
          onSignedOut={() => {
            void clearLockSession({ broadcast: true });
            setAuth((a) => ({
              ...a,
              checked: true,
              signedIn: false,
              hasOwner: true,
              account: undefined,
            }));
            setNotes([]);
            setPinned([]);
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
