import { beforeEach, describe, expect, it } from "vitest";
import { composeShared, stashShare, takeShare } from "../../src/web/share";

describe("composeShared", () => {
  it("puts the title first as a heading, then the text, then the url", () => {
    expect(
      composeShared({
        title: "Soup recipe",
        text: "Lentils and lemon",
        url: "https://x.test/soup",
      }),
    ).toBe("# Soup recipe\n\nLentils and lemon\n\nhttps://x.test/soup");
  });

  it("leaves out the url when the text already holds it", () => {
    expect(
      composeShared({ title: "", text: "Look at this https://x.test/a", url: "https://x.test/a" }),
    ).toBe("Look at this https://x.test/a");
  });

  it("drops empty and whitespace-only pieces", () => {
    expect(composeShared({ title: "  ", text: "Just text\n", url: "" })).toBe("Just text");
    expect(composeShared({ title: "", text: "", url: " https://x.test " })).toBe("https://x.test");
    expect(composeShared({ title: "Only a title", text: "", url: "" })).toBe("# Only a title");
    expect(composeShared({ title: "", text: "", url: "" })).toBe("");
  });

  it("keeps a title and url without text", () => {
    expect(composeShared({ title: "A page", text: "", url: "https://x.test" })).toBe(
      "# A page\n\nhttps://x.test",
    );
  });

  it("does not repeat text that only repeats the title", () => {
    expect(composeShared({ title: "Same", text: "Same", url: "" })).toBe("# Same");
  });

  it("keeps a multi-line title on one line", () => {
    expect(composeShared({ title: "Two\nlines", text: "", url: "" })).toBe("# Two lines");
  });
});

describe("pending share", () => {
  beforeEach(() => sessionStorage.clear());

  it("is kept until taken, once", () => {
    expect(takeShare()).toBeNull();
    stashShare("# Hello");
    expect(takeShare()).toBe("# Hello");
    expect(takeShare()).toBeNull();
  });
});

describe("manifest", () => {
  it("offers a New note shortcut and a text share target", async () => {
    const { readFile } = await import("node:fs/promises");
    const manifest = JSON.parse(await readFile("src/web/manifest.webmanifest", "utf8"));
    expect(manifest.shortcuts).toEqual([
      expect.objectContaining({ name: "New note", url: "/new" }),
    ]);
    expect(manifest.share_target).toEqual({
      action: "/share",
      method: "GET",
      params: { title: "title", text: "text", url: "url" },
    });
  });
});
