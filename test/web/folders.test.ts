import { describe, expect, it } from "vitest";
import { buildFolderTree, flattenTree } from "../../src/web/folder-tree.js";
import { folderName, inFolder, pathBelow } from "../../src/web/folders.js";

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
