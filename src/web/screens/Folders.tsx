import { useEffect, useState } from "preact/hooks";
import { api } from "../api.js";
import { getCachedFolders, setCachedFolders } from "../cache.js";
import { buildFolderTree, type FolderCount, flattenTree } from "../folder-tree.js";
import { IconChevron, IconFolder } from "../icons.js";
import { listHref, navigate } from "../router.js";

/** The folders, shown from the device at once and then refreshed. */
export function useFolders(): FolderCount[] | null {
  const [folders, setFolders] = useState<FolderCount[] | null>(null);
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
  return folders;
}

export function Folders() {
  const folders = useFolders();
  const rows = folders ? flattenTree(buildFolderTree(folders)) : [];

  function open(e: MouseEvent, href: string) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  }

  return (
    <aside class="pane-list" aria-label="Folders">
      <header class="topbar topbar-list">
        <div class="list-header-row">
          <h1 class="list-heading">Folders</h1>
        </div>
      </header>
      <div class="folders-screen">
        <ul class="settings-card folder-group">
          <li>
            <a class="folder-row" href="/" onClick={(e) => open(e, "/")}>
              <IconFolder class="folder-icon" />
              <span class="folder-name">All notes</span>
              <IconChevron class="folder-chevron" />
            </a>
          </li>
        </ul>
        {rows.length > 0 ? (
          <ul class="settings-card folder-group">
            {rows.map(({ node, depth }) => {
              const href = listHref(node.path);
              return (
                <li key={node.path}>
                  <a
                    class="folder-row"
                    href={href}
                    style={depth ? { paddingInlineStart: `${14 + depth * 22}px` } : undefined}
                    onClick={(e) => open(e, href)}
                  >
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
      </div>
    </aside>
  );
}
