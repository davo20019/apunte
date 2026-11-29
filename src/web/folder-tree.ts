// Loaded with the folders screen and the move dialog, not on first load.

export interface FolderCount {
  path: string;
  count: number;
}

export interface FolderNode {
  name: string;
  path: string;
  /** Notes in this folder and every folder below it. */
  count: number;
  children: FolderNode[];
}

const byName = (a: FolderNode, b: FolderNode) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
  (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Builds the folder tree from per-path note counts. A parent that only exists as a prefix
 * ("Projects" when only "Projects/Webfirst" has notes) is still a node. Pure.
 */
export function buildFolderTree(folders: FolderCount[]): FolderNode[] {
  const root: FolderNode = { name: "", path: "", count: 0, children: [] };
  const nodes = new Map<string, FolderNode>();
  for (const { path, count } of folders) {
    let parent = root;
    let at = "";
    for (const name of path.split("/").filter((s) => s.length > 0)) {
      at = at ? `${at}/${name}` : name;
      let node = nodes.get(at);
      if (!node) {
        node = { name, path: at, count: 0, children: [] };
        nodes.set(at, node);
        parent.children.push(node);
      }
      node.count += count;
      parent = node;
    }
  }
  const sort = (list: FolderNode[]) => {
    list.sort(byName);
    for (const node of list) sort(node.children);
  };
  sort(root.children);
  return root.children;
}

/** The tree in display order, each folder with its depth (0 at the top). */
export function flattenTree(
  tree: FolderNode[],
  depth = 0,
  out: { node: FolderNode; depth: number }[] = [],
): { node: FolderNode; depth: number }[] {
  for (const node of tree) {
    out.push({ node, depth });
    flattenTree(node.children, depth + 1, out);
  }
  return out;
}

export interface FolderRow {
  node: FolderNode;
  depth: number;
  /** Its subfolders are showing. Always false for a folder with none. */
  open: boolean;
}

/**
 * The rows the folders screen shows: top-level folders, and the subfolders of each open
 * folder whose parents are open too. Pure.
 */
export function visibleRows(
  tree: FolderNode[],
  open: ReadonlySet<string>,
  depth = 0,
  out: FolderRow[] = [],
): FolderRow[] {
  for (const node of tree) {
    const isOpen = node.children.length > 0 && open.has(node.path);
    out.push({ node, depth, open: isOpen });
    if (isOpen) visibleRows(node.children, open, depth + 1, out);
  }
  return out;
}

/** The folders above a path, top first: "A/B/C" gives ["A", "A/B"]. */
export function ancestorsOf(path: string): string[] {
  const parts = path.split("/").filter((s) => s.length > 0);
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/** The open paths that still name a folder with subfolders, in their original order. */
export function pruneOpen(open: Iterable<string>, tree: FolderNode[]): string[] {
  const parents = new Set<string>();
  const walk = (list: FolderNode[]) => {
    for (const node of list) {
      if (node.children.length === 0) continue;
      parents.add(node.path);
      walk(node.children);
    }
  };
  walk(tree);
  return [...new Set(open)].filter((p) => parents.has(p));
}

/** Where the open folders are kept on this device. */
export const OPEN_KEY = "apunte:folders-open";

type KeyValue = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The open folders saved on this device; empty when there are none or storage fails. */
export function readOpen(storage: KeyValue | undefined): string[] {
  try {
    const raw = storage?.getItem(OPEN_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** Saves the open folders; a failure (private mode, full storage) just forgets them. */
export function writeOpen(storage: KeyValue | undefined, open: string[]): void {
  try {
    if (open.length) storage?.setItem(OPEN_KEY, JSON.stringify(open));
    else storage?.removeItem(OPEN_KEY);
  } catch {
    // The tree starts closed next time.
  }
}

/** The saved open folders plus the ones above `current`, so it shows in the tree. */
export function withAncestors(open: string[], current: string | null): string[] {
  if (!current) return open;
  const out = [...open];
  for (const p of ancestorsOf(current)) if (!out.includes(p)) out.push(p);
  return out;
}
