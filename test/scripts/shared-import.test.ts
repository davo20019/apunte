import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { fileKey, stableUuid } from "../../src/shared/import/common";
import { md5Hex, sha256Hex } from "../../src/shared/import/hash";
import * as path from "../../src/shared/import/path";

// The shared importer code runs in the browser without node:crypto or node:path. These pin it to
// the Node behaviour the command-line importers had, so ids and file keys never drift.

const nodeHash = (algo: string, data: string | Uint8Array) =>
  createHash(algo).update(data).digest("hex");

describe("shared hashing", () => {
  it("matches node:crypto for strings and bytes of many lengths", () => {
    const strings = [
      "",
      "a",
      "abc",
      "Café ñandú 🌮",
      "x".repeat(55),
      "y".repeat(56),
      "z".repeat(64),
    ];
    for (const s of strings) {
      expect(sha256Hex(s)).toBe(nodeHash("sha256", s));
      expect(md5Hex(s)).toBe(nodeHash("md5", s));
    }
    for (const len of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_003]) {
      const bytes = new Uint8Array(randomBytes(len));
      expect(sha256Hex(bytes)).toBe(nodeHash("sha256", bytes));
      expect(md5Hex(bytes)).toBe(nodeHash("md5", bytes));
    }
  });

  it("keeps ids and file keys identical to earlier releases", () => {
    expect(stableUuid("keep", "Takeout/Keep/Groceries.json\u00001700000000000000")).toBe(
      "d2908675-12d7-8953-a4d8-3ab2a65022c7",
    );
    const enKey = `Recipes\u0000Soup\u00001683728591000\u0000${sha256Hex("<en-note>hi</en-note>").slice(0, 16)}`;
    expect(stableUuid("evernote", enKey)).toBe("c6d8a459-6467-757e-1337-afe089674608");
    expect(fileKey("notion", "a/b/pic one.png", new Uint8Array([1, 2, 3]))).toBe(
      "notion/039058c6f2c0cb49/pic-one.png",
    );
    expect(md5Hex("Apunte")).toBe("21aec39080d7db7e8c7602183f4ae2f7");
  });
});

describe("shared posix paths", () => {
  const cases = [
    "",
    ".",
    "..",
    "a",
    "a/",
    "./",
    "../",
    "a/b/../c",
    "a/../..",
    "a/..",
    "a/../",
    "./a/./b",
    "a//b///c/",
    "/a/b/../../..",
    "/",
    "../a/../../b",
    "Work 0123/Projects/Launch.md",
    "x/y/",
    "x//",
  ];
  it("normalize, dirname and basename match node:path", () => {
    for (const c of cases) {
      expect(path.normalize(c), `normalize(${JSON.stringify(c)})`).toBe(posix.normalize(c));
      expect(path.dirname(c), `dirname(${JSON.stringify(c)})`).toBe(posix.dirname(c));
      expect(path.basename(c), `basename(${JSON.stringify(c)})`).toBe(posix.basename(c));
    }
  });
  it("join matches node:path", () => {
    const pairs: [string, string][] = [
      [".", "a.png"],
      ["a/b", "../c.png"],
      ["a", "../../x"],
      ["", "b"],
      ["a", ""],
      ["Work", "./Launch%20x.md"],
    ];
    for (const [a, b] of pairs) expect(path.join(a, b)).toBe(posix.join(a, b));
  });
  it("relative matches node:path", () => {
    const pairs: [string, string][] = [
      ["notes", "files/a/pic.png"],
      ["notes/work", "files/a/pic.png"],
      ["notes/work", "notes/b.md"],
      ["notes", "notes/work/a.md"],
      ["notes/a/b", "notes/a/c/d.md"],
      ["notes", "notes"],
      ["notes/", "files/x"],
    ];
    for (const [a, b] of pairs)
      expect(path.relative(a, b), `${a} -> ${b}`).toBe(posix.relative(a, b));
  });
});
