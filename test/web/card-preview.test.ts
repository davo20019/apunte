import { describe, expect, it } from "vitest";
import { CARD_LINES, cardSource, previewLines } from "../../src/web/card-preview";

describe("previewLines", () => {
  it("reads checklists, open and done", () => {
    const { lines } = previewLines("- [ ] Milk\n* [x] Eggs\n1. [X] **Bread**");
    expect(lines).toEqual([
      { kind: "task", text: "Milk", done: false, indent: 0 },
      { kind: "task", text: "Eggs", done: true, indent: 0 },
      { kind: "task", text: "Bread", done: true, indent: 0 },
    ]);
  });

  it("turns - * + into dots and keeps numbers, with nesting", () => {
    const { lines } = previewLines(
      "- one\n* two\n+ three\n2. four\n3) five\n  - nested\n      - deep",
    );
    expect(lines.map((l) => (l.kind === "bullet" ? [l.marker, l.text, l.indent] : l))).toEqual([
      ["•", "one", 0],
      ["•", "two", 0],
      ["•", "three", 0],
      ["2.", "four", 0],
      ["3.", "five", 0],
      ["•", "nested", 1],
      ["•", "deep", 2],
    ]);
  });

  it("makes headings bold lines without the marks", () => {
    expect(previewLines("## Plan for *today*").lines).toEqual([
      { kind: "heading", text: "Plan for today" },
    ]);
  });

  it("strips other marks with plainLine", () => {
    const { lines } = previewLines(
      "Call **Ana** about [the trip](https://example.com) and `code`\n> quoted ~~old~~\n---\n![](x.png)",
    );
    expect(lines).toEqual([
      { kind: "text", text: "Call Ana about the trip and code" },
      { kind: "text", text: "quoted old" },
    ]);
  });

  it("drops blank lines and empty items", () => {
    const { lines } = previewLines("\n\nfirst\n\n\n\nsecond\n- \n- [ ]\n");
    expect(lines.map((l) => l.kind === "text" && l.text)).toEqual(["first", "second"]);
  });

  it("keeps code as written", () => {
    const { lines } = previewLines("```js\n# not a heading\n- [ ] not a task\n```\nafter");
    expect(lines).toEqual([
      { kind: "text", text: "# not a heading" },
      { kind: "text", text: "- [ ] not a task" },
      { kind: "text", text: "after" },
    ]);
  });

  it("clamps to N lines and says there is more", () => {
    const body = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
    const all = previewLines(body);
    expect(all.lines).toHaveLength(CARD_LINES);
    expect(all.more).toBe(true);
    const three = previewLines(body, 3);
    expect(three.lines.map((l) => l.kind === "text" && l.text)).toEqual([
      "line 1",
      "line 2",
      "line 3",
    ]);
    expect(previewLines("a\nb", 2).more).toBe(false);
    expect(previewLines("a\nb\n\n\n", 2).more).toBe(false);
  });

  it("is empty for an empty body", () => {
    expect(previewLines("")).toEqual({ lines: [], more: false });
  });
});

describe("cardSource", () => {
  it("uses the preview, falls back to the snippet for an old cached list, and hides locked notes", () => {
    expect(cardSource({ locked: false, preview: "- [ ] a\nb", snippet: "a b" })).toBe("- [ ] a\nb");
    expect(cardSource({ locked: false, preview: "", snippet: "a b" })).toBe("");
    expect(cardSource({ locked: false, snippet: "a b" })).toBe("a b");
    expect(cardSource({ locked: true, preview: "secret", snippet: "secret" })).toBe("");
  });
});
