import { describe, expect, it } from "vitest";
import { caretFor, isTap, lineOf, lineStart, tapCaret } from "../../src/web/caret.js";
import { renderSafeMarkdown } from "../../src/web/markdown.js";

const note =
  "# Trip\n\nPack **light** and see [the map](https://example.com/map) first.\n\n- [ ] tickets\n- [x] bags";

describe("lines", () => {
  it("finds where a line starts and which line an offset is on", () => {
    expect(lineStart(note, 0)).toBe(0);
    expect(lineStart(note, 2)).toBe(note.indexOf("Pack"));
    expect(lineStart(note, 99)).toBe(note.length);
    expect(lineOf(note, note.indexOf("tickets"))).toBe(4);
    expect(lineOf(note, 0)).toBe(0);
  });
});

describe("caretFor", () => {
  it("goes to the start of the line with nothing before the tap", () => {
    expect(caretFor(note, 4)).toBe(note.indexOf("- [ ] tickets"));
  });

  it("goes past the shown text, skipping the markdown around it", () => {
    expect(caretFor(note, 2, "Pack light an")).toBe(note.indexOf("and") + 2);
    expect(caretFor(note, 2, "Pack light and see the m")).toBe(note.indexOf("map]") + 1);
    expect(caretFor(note, 0, "Tr")).toBe(note.indexOf("ip"));
    expect(caretFor(note, 4, "tick")).toBe(note.indexOf("ets"));
  });

  it("keeps a space the tap came after", () => {
    expect(caretFor(note, 2, "Pack ")).toBe(note.indexOf("**light"));
  });

  it("falls back to the start of the line when the text is not there", () => {
    expect(caretFor(note, 2, "Pack zzz")).toBe(note.indexOf("Pack"));
  });
});

describe("isTap", () => {
  const down = { x: 100, y: 200, at: 1000, scrollTop: 0 };

  it("takes a short, still press", () => {
    expect(isTap(down, 104, 203, 1150, 0)).toBe(true);
  });

  it("refuses a drag, a scroll, a long press and a press it did not see", () => {
    expect(isTap(down, 100, 260, 1150, 0)).toBe(false);
    expect(isTap(down, 112, 200, 1150, 0)).toBe(false);
    expect(isTap(down, 100, 200, 1150, 80)).toBe(false);
    expect(isTap(down, 100, 200, 1600, 0)).toBe(false);
    expect(isTap(null, 100, 200, 1150, 0)).toBe(false);
  });
});

describe("tapCaret", () => {
  async function view(markdown: string) {
    const root = document.createElement("article");
    root.innerHTML = await renderSafeMarkdown(markdown, { tasks: true });
    document.body.replaceChildren(root);
    return root;
  }

  it("puts the caret on the tapped block's line", async () => {
    const root = await view(note);
    const item = root.querySelectorAll("li")[1] as HTMLElement;
    expect(tapCaret(root, item, note, 0, 0)).toBe(note.indexOf("- [x] bags"));
    const strong = root.querySelector("strong") as HTMLElement;
    expect(tapCaret(root, strong, note, 0, 0)).toBe(note.indexOf("Pack"));
  });

  it("edits at the end for a tap below the last block", async () => {
    const root = await view("Short note");
    const p = root.querySelector("p") as HTMLElement;
    p.getBoundingClientRect = () => ({ top: 0, bottom: 30 }) as DOMRect;
    expect(tapCaret(root, root, "Short note", 10, 300)).toBe("Short note".length);
  });

  it("takes the block above for a tap between blocks", async () => {
    const text = "One\n\nTwo";
    const root = await view(text);
    const [one, two] = Array.from(root.querySelectorAll("p")) as HTMLElement[];
    (one as HTMLElement).getBoundingClientRect = () => ({ top: 0, bottom: 30 }) as DOMRect;
    (two as HTMLElement).getBoundingClientRect = () => ({ top: 50, bottom: 80 }) as DOMRect;
    expect(tapCaret(root, root, text, 10, 40)).toBe(0);
    expect(tapCaret(root, root, text, 10, 60)).toBe(5);
  });

  it("edits at the end of an empty note", async () => {
    const root = await view("");
    expect(tapCaret(root, root, "", 10, 10)).toBe(0);
  });
});
