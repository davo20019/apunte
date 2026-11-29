import { describe, expect, it } from "vitest";
import {
  ancestorsOf,
  buildFolderTree,
  flattenTree,
  OPEN_KEY,
  pruneOpen,
  readOpen,
  visibleRows,
  withAncestors,
  writeOpen,
} from "../../src/web/folder-tree.js";
import { folderName, inFolder, parentFolder, pathBelow } from "../../src/web/folders.js";

describe("buildFolderTree", () => {
  it("nests folders, adds parents that only exist as a prefix and rolls counts up", () => {
    const tree = buildFolderTree([
      { path: "Projects/Webfirst/HHS", count: 2 },
      { path: "Projects/Webfirst", count: 1 },
      { path: "Projects/apunte", count: 3 },
      { path: "home", count: 4 },
      { path: "Archive/2023/Q1", count: 1 },
    ]);
    const rows = flattenTree(tree).map(({ node, depth }) => [
      depth,
      node.name,
      node.path,
      node.count,
    ]);
    expect(rows).toEqual([
      [0, "Archive", "Archive", 1],
      [1, "2023", "Archive/2023", 1],
      [2, "Q1", "Archive/2023/Q1", 1],
      [0, "home", "home", 4],
      [0, "Projects", "Projects", 6],
      [1, "apunte", "Projects/apunte", 3],
      [1, "Webfirst", "Projects/Webfirst", 3],
      [2, "HHS", "Projects/Webfirst/HHS", 2],
    ]);
  });

  it("sorts by name ignoring case, keeping folders that differ only in case apart", () => {
    const tree = buildFolderTree([
      { path: "beta", count: 1 },
      { path: "Alpha", count: 1 },
      { path: "alpha", count: 2 },
      { path: "Ärger", count: 1 },
    ]);
    expect(tree.map((n) => [n.name, n.count])).toEqual([
      ["Alpha", 1],
      ["alpha", 2],
      ["Ärger", 1],
      ["beta", 1],
    ]);
  });

  it("is empty for no folders and ignores stray slashes", () => {
    expect(buildFolderTree([])).toEqual([]);
    const tree = buildFolderTree([{ path: "/A//B/", count: 1 }]);
    expect(flattenTree(tree).map((r) => r.node.path)).toEqual(["A", "A/B"]);
  });
});

describe("folder paths", () => {
  it("knows what is inside a folder", () => {
    expect(inFolder("Work", "Work")).toBe(true);
    expect(inFolder("Work/Ideas", "Work")).toBe(true);
    expect(inFolder("Workshop", "Work")).toBe(false);
    expect(inFolder(null, "Work")).toBe(false);
  });

  it("shows only the part below the open folder", () => {
    expect(pathBelow("Work/Ideas/Deep", "Work")).toBe("Ideas/Deep");
    expect(pathBelow("Work", "Work")).toBeNull();
    expect(pathBelow("Work/Ideas", null)).toBe("Work/Ideas");
    expect(pathBelow(null, "Work")).toBeNull();
  });

  it("names a folder by its last segment", () => {
    expect(folderName("Projects/Webfirst/HHS")).toBe("HHS");
    expect(folderName("Home")).toBe("Home");
  });
});

describe("the collapsible tree", () => {
  const tree = buildFolderTree([
    { path: "Projects/Webfirst/HHS", count: 2 },
    { path: "Projects/apunte", count: 3 },
    { path: "home", count: 4 },
    { path: "Archive/2023/Q1", count: 1 },
  ]);
  const shown = (open: string[]) =>
    visibleRows(tree, new Set(open)).map(({ node, depth, open: o }) => [depth, node.path, o]);

  it("shows only top-level folders by default, with rolled-up counts", () => {
    expect(shown([])).toEqual([
      [0, "Archive", false],
      [0, "home", false],
      [0, "Projects", false],
    ]);
    expect(visibleRows(tree, new Set()).map((r) => r.node.count)).toEqual([1, 4, 5]);
  });

  it("shows the children of an open folder, and deeper ones only when their parents are open", () => {
    expect(shown(["Projects"])).toEqual([
      [0, "Archive", false],
      [0, "home", false],
      [0, "Projects", true],
      [1, "Projects/apunte", false],
      [1, "Projects/Webfirst", false],
    ]);
    // An open folder inside a closed one stays hidden.
    expect(shown(["Projects/Webfirst"]).map((r) => r[1])).toEqual(["Archive", "home", "Projects"]);
    expect(shown(["Projects", "Projects/Webfirst"]).map((r) => r[1])).toContain(
      "Projects/Webfirst/HHS",
    );
  });

  it("never marks a folder without subfolders as open", () => {
    expect(shown(["home"])).toContainEqual([0, "home", false]);
  });

  it("opens the folders above the one the list was showing", () => {
    expect(ancestorsOf("A/B/C")).toEqual(["A", "A/B"]);
    expect(ancestorsOf("A")).toEqual([]);
    const open = withAncestors(["Archive"], "Projects/Webfirst/HHS");
    expect(open).toEqual(["Archive", "Projects", "Projects/Webfirst"]);
    expect(shown(open).map((r) => r[1])).toContain("Projects/Webfirst/HHS");
    expect(withAncestors(["Archive"], null)).toEqual(["Archive"]);
  });

  it("prunes open paths that no longer exist or have no subfolders", () => {
    expect(pruneOpen(["Gone", "Projects", "home", "Projects/Webfirst", "Projects"], tree)).toEqual([
      "Projects",
      "Projects/Webfirst",
    ]);
  });

  it("keeps the open folders across a reload", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    expect(readOpen(storage)).toEqual([]);
    writeOpen(storage, ["Projects", "Projects/Webfirst"]);
    expect(store.get(OPEN_KEY)).toBe('["Projects","Projects/Webfirst"]');
    // A fresh start reads the same state back.
    expect(shown(readOpen(storage)).map((r) => r[1])).toContain("Projects/Webfirst/HHS");
    writeOpen(storage, []);
    expect(store.has(OPEN_KEY)).toBe(false);
  });

  it("survives broken or unavailable storage", () => {
    const broken = {
      getItem: () => "{not json",
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(readOpen(broken)).toEqual([]);
    expect(() => writeOpen(broken, ["A"])).not.toThrow();
    expect(() => writeOpen(broken, [])).not.toThrow();
    expect(readOpen(undefined)).toEqual([]);
    const odd = { ...broken, getItem: () => '["A", 3, null, "B"]' };
    expect(readOpen(odd)).toEqual(["A", "B"]);
  });
});

describe("parentFolder", () => {
  it("goes up one level", () => {
    expect(parentFolder("Work/Ideas/Deep")).toBe("Work/Ideas");
    expect(parentFolder("Work")).toBeNull();
  });
});
