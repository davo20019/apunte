import { useEffect, useMemo, useState } from "preact/hooks";
import { api } from "../api.js";
import { getCachedFolders, setCachedFolders } from "../cache.js";
import {
  buildFolderTree,
  type FolderCount,
  pruneOpen,
  readOpen,
  visibleRows,
  withAncestors,
  writeOpen,
} from "../folder-tree.js";
import { IconChevron, IconFolder, IconSearch, IconTrash } from "../icons.js";
import { listFolder, listHref, navigate } from "../router.js";
import { HomeHeader } from "./HomeHeader.js";
import { focusSearchNext } from "./List.js";

function storage(): Storage | undefined {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
}

/** The folders, shown from the device at once and then refreshed. */
export function useFolders(): FolderCount[] | null {
  return useFolderList().folders;
}

/** The folders, and whether they came from the server rather than the device's copy. */
function useFolderList(): { folders: FolderCount[] | null; fresh: boolean } {
  const [folders, setFolders] = useState<FolderCount[] | null>(null);
  const [isFresh, setIsFresh] = useState(false);
  useEffect(() => {
    let fresh = false;
    let cancelled = false;
    void getCachedFolders().then((cached) => {
      if (!cancelled && !fresh && cached) setFolders(cached);
    });
    void api
      .folders()
      .then((res) => {
        fresh = true;
        if (cancelled) return;
        setFolders(res.folders);
        setIsFresh(true);
        void setCachedFolders(res.folders);
      })
      .catch(() => {
        // Offline: keep what the device has.
        if (!cancelled) setFolders((f) => f ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return { folders, fresh: isFresh };
}

/** How many notes are in Recently deleted; null until the server answers. */
function useTrashCount(): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    void api
      .trashCount()
      .then((res) => {
        if (!cancelled) setCount(res.count);
      })
      .catch(() => {
        // Offline: the row stays hidden.
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return count;
}

export function Folders({
  lapsed,
  onSearch,
}: {
  lapsed?: boolean;
  /** Shows the search field; tapping it switches to All notes, where search runs. */
  onSearch?: boolean;
}) {
  const { folders, fresh } = useFolderList();
  const trashCount = useTrashCount();
  const tree = useMemo(() => (folders ? buildFolderTree(folders) : []), [folders]);
  const [openPaths, setOpen] = useState<string[]>(() =>
    withAncestors(readOpen(storage()), listFolder.value),
  );
  const openSet = useMemo(() => new Set(openPaths), [openPaths]);
  const rows = visibleRows(tree, openSet);

  // Forget folders that were removed or lost their subfolders, once the server has
  // answered (the device's copy may predate a new subfolder).
  useEffect(() => {
    if (!fresh) return;
    const kept = pruneOpen(openPaths, tree);
    if (kept.length === openPaths.length) return;
    setOpen(kept);
    writeOpen(storage(), kept);
  }, [fresh, tree]);

  // Saved at once, not in an effect, so closing the app right after a tap keeps it.
  function toggle(path: string) {
    const next = openPaths.includes(path)
      ? openPaths.filter((p) => p !== path)
      : [...openPaths, path];
    setOpen(next);
    writeOpen(storage(), next);
  }

  function open(e: MouseEvent, href: string) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  }

  return (
    <aside class="pane-list" aria-label="Apuntes">
      <HomeHeader segment="folders" lapsed={lapsed}>
        {onSearch && (
          <div class="search-wrap">
            <IconSearch class="search-icon" />
            <input
              class="search-input"
              type="search"
              placeholder="Search"
              aria-label="Search notes"
              value=""
              readOnly
              // Search covers every note: tapping here moves to All notes, where the typing goes.
              onFocus={() => {
                focusSearchNext.value = true;
                navigate("/");
              }}
            />
          </div>
        )}
      </HomeHeader>
      <div class="folders-screen">
        {rows.length > 0 ? (
          <ul class="settings-card folder-group">
            {rows.map(({ node, depth, open: isOpen }) => {
              const href = listHref(node.path);
              return (
                <li
                  key={node.path}
                  class="folder-item"
                  style={depth ? ({ "--depth": depth } as Record<string, number>) : undefined}
                >
                  {node.children.length > 0 ? (
                    <button
                      type="button"
                      class="folder-disclosure"
                      aria-expanded={isOpen}
                      aria-label={`${isOpen ? "Hide" : "Show"} subfolders of ${node.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggle(node.path);
                      }}
                    >
                      <IconChevron class="folder-disclosure-icon" />
                    </button>
                  ) : (
                    <span class="folder-disclosure" aria-hidden="true" />
                  )}
                  <a class="folder-row folder-row-tree" href={href} onClick={(e) => open(e, href)}>
                    <IconFolder class="folder-icon" />
                    <span class="folder-name">{node.name}</span>
                    <span class="folder-count">{node.count}</span>
                    <IconChevron class="folder-chevron" />
                  </a>
                </li>
              );
            })}
          </ul>
        ) : (
          folders && (
            <p class="folders-empty">No folders yet. Move a note to one from its ⋯ menu.</p>
          )
        )}
        {trashCount ? (
          <ul class="settings-card folder-group">
            <li>
              <a class="folder-row" href="/trash" onClick={(e) => open(e, "/trash")}>
                <IconTrash class="folder-icon" />
                <span class="folder-name">Recently deleted</span>
                <span class="folder-count">{trashCount}</span>
                <IconChevron class="folder-chevron" />
              </a>
            </li>
          </ul>
        ) : null}
      </div>
    </aside>
  );
}
