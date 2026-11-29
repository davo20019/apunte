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
