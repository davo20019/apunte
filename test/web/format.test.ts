import { describe, expect, it } from "vitest";
import {
  applyEdit,
  continueList,
  type Edit,
  insertLink,
  linkOnPaste,
  toggleBold,
  toggleBullets,
  toggleChecklist,
  toggleHeading,
} from "../../src/web/format";

// "|" marks the caret, or both ends of the selection.
function parse(marked: string): { value: string; start: number; end: number } {
  const first = marked.indexOf("|");
  const second = marked.indexOf("|", first + 1);
  const value = marked.replace(/\|/g, "");
  return second === -1
    ? { value, start: first, end: first }
    : { value, start: first, end: second - 1 };
}

function show(value: string, start: number, end: number): string {
  return start === end
    ? `${value.slice(0, start)}|${value.slice(start)}`
    : `${value.slice(0, start)}|${value.slice(start, end)}|${value.slice(end)}`;
}

function run(fn: (v: string, s: number, e: number) => Edit | null, marked: string): string | null {
  const { value, start, end } = parse(marked);
  const edit = fn(value, start, end);
  if (!edit) return null;
  const out = applyEdit(value, edit);
  return show(out.value, out.selStart, out.selEnd);
}

const enter = (marked: string) => run((v, s, e) => (s === e ? continueList(v, s) : null), marked);

describe("heading", () => {
  it("adds and removes # at the start of the line, keeping the caret on its word", () => {
    expect(run(toggleHeading, "one\ntw|o\nthree")).toBe("one\n# tw|o\nthree");
    expect(run(toggleHeading, "one\n# tw|o")).toBe("one\ntw|o");
    expect(run(toggleHeading, "### Dee|p")).toBe("Dee|p");
    expect(run(toggleHeading, "|")).toBe("# |");
  });
});

describe("bullet list", () => {
  it("toggles - on every selected line", () => {
    expect(run(toggleBullets, "|a\nb|\nc")).toBe("|- a\n- b|\nc");
    expect(run(toggleBullets, "|- a\n- b|")).toBe("|a\nb|");
    expect(run(toggleBullets, "|- a\nb|")).toBe("|- a\n- b|");
  });

  it("keeps indentation, turns checklist and numbered items into bullets, skips blank lines", () => {
    expect(run(toggleBullets, "  - [x] do|ne")).toBe("  - do|ne");
    expect(run(toggleBullets, "|1. a\n\n2. b|")).toBe("|- a\n\n- b|");
    expect(run(toggleBullets, "  inden|ted")).toBe("  - inden|ted");
    expect(run(toggleBullets, "* st|ar")).toBe("st|ar");
  });
});

describe("checklist", () => {
  it("toggles - [ ] on every selected line", () => {
    expect(run(toggleChecklist, "mil|k")).toBe("- [ ] mil|k");
    expect(run(toggleChecklist, "|a\nb|")).toBe("|- [ ] a\n- [ ] b|");
    expect(run(toggleChecklist, "|- [ ] a\n- [x] b|")).toBe("|a\nb|");
    expect(run(toggleChecklist, "|")).toBe("- [ ] |");
  });

  it("converts bullets and numbered items, keeping indentation and the bullet", () => {
    expect(run(toggleChecklist, "  * eg|gs")).toBe("  * [ ] eg|gs");
    expect(run(toggleChecklist, "|- a\n- [X] b|")).toBe("|- [ ] a\n- [X] b|");
    expect(run(toggleChecklist, "3. ca|ll")).toBe("- [ ] ca|ll");
  });

  it("does not count a selection that ends at the start of the next line", () => {
    expect(run(toggleChecklist, "|a\n|b")).toBe("|- [ ] a|\nb");
  });
});

describe("bold", () => {
  it("wraps, unwraps and inserts an empty pair", () => {
    expect(run(toggleBold, "say |hi| now")).toBe("say **|hi|** now");
    expect(run(toggleBold, "say **|hi|** now")).toBe("say |hi| now");
    expect(run(toggleBold, "say |**hi**| now")).toBe("say |hi| now");
    expect(run(toggleBold, "say |")).toBe("say **|**");
  });
});

describe("link", () => {
  it("makes the selection a link with url selected, or inserts a placeholder", () => {
    expect(run(insertLink, "see |docs| here")).toBe("see [docs](|url|) here");
    expect(run(insertLink, "see |")).toBe("see [|text|](url)");
  });

  it("turns a pasted url over a selection into a link", () => {
    const paste = (url: string) => (v: string, s: number, e: number) => linkOnPaste(v, s, e, url);
    expect(run(paste("https://x.test/a"), "see |docs| now")).toBe(
      "see [docs](https://x.test/a)| now",
    );
    expect(run(paste("not a url"), "see |docs| now")).toBeNull();
    expect(run(paste("https://x.test"), "see |")).toBeNull();
    expect(run(paste("https://x.test"), "|two\nlines|")).toBeNull();
  });
});

describe("enter on a list line", () => {
  it("continues bullets, checklists and numbers with the same indent", () => {
    expect(enter("- milk|")).toBe("- milk\n- |");
    expect(enter("  * eggs|")).toBe("  * eggs\n  * |");
    expect(enter("- [x] done|")).toBe("- [x] done\n- [ ] |");
    expect(enter("    - [ ] deep|\nnext")).toBe("    - [ ] deep\n    - [ ] |\nnext");
    expect(enter("9. nine|")).toBe("9. nine\n10. |");
    expect(enter("1) one|")).toBe("1) one\n2) |");
  });

  it("splits an item when the caret is in the middle of it", () => {
    expect(enter("- milk| and eggs")).toBe("- milk\n- | and eggs");
  });

  it("ends the list on an empty item", () => {
    expect(enter("- a\n- |")).toBe("- a\n|");
    expect(enter("- a\n  - [ ] |")).toBe("- a\n|");
    expect(enter("1. a\n2. |")).toBe("1. a\n|");
  });

  it("does nothing outside lists, inside code fences or with the caret in the marker", () => {
    expect(enter("plain|")).toBeNull();
    expect(enter("```\n- code|")).toBeNull();
    expect(enter("```\n```\n- after|")).toBe("```\n```\n- after\n- |");
    expect(enter("-| a")).toBeNull();
    expect(enter("|- a")).toBeNull();
  });
});
