import { describe, expect, it } from "vitest";
import {
  joinNoteParts,
  mapSourceOffset,
  previewMarkdown,
  sourceOffsetFromField,
  splitNoteParts,
} from "../../src/web/note-parts.js";

describe("note-parts", () => {
  it("splits and round-trips H1 notes losslessly", () => {
    for (const src of [
      "",
      "# Hello",
      "# Hello\nworld",
      "# Hello\n\nworld",
      "# Hello\n\n\nworld",
      "# Shopping\n- [ ] milk\n- [ ] eggs",
    ]) {
      const parts = splitNoteParts(src);
      expect(joinNoteParts(parts, parts.title, parts.content, false)).toBe(src);
    }
  });

  it("extracts title and body cleanly from H1 notes", () => {
    const a = splitNoteParts("# Hello\nworld");
    expect(a.hasTitle).toBe(true);
    expect(a.title).toBe("Hello");
    expect(a.content).toBe("world");
    expect(a.separator).toBe("\n");

    const b = splitNoteParts("# Soup\n\nLentils and lemon");
    expect(b.hasTitle).toBe(true);
    expect(b.title).toBe("Soup");
    expect(b.content).toBe("Lentils and lemon");
    expect(b.separator).toBe("\n\n");
  });

  it("keeps checklist, bullet, fence, H2, and single-line plain notes in Body", () => {
    for (const src of [
      "- [ ] milk\n- [ ] eggs",
      "- bullet\n- two",
      "## Subheading\nbody",
      "```\ncode\n```",
      "> quote\nline",
      "Read later https://example.com/a",
      "https://example.com\nmore",
    ]) {
      const parts = splitNoteParts(src);
      expect(parts.hasTitle).toBe(false);
      expect(parts.title).toBe("");
      expect(parts.content).toBe(src);
      expect(joinNoteParts(parts, parts.title, parts.content, false)).toBe(src);
    }
  });

  it("extracts legacy multi-line plain titles without mutating untouched notes", () => {
    const src = "Compras\nLeche\nHuevos";
    const parts = splitNoteParts(src);
    expect(parts.hasTitle).toBe(true);
    expect(parts.title).toBe("Compras");
    expect(parts.content).toBe("Leche\nHuevos");
    expect(parts.prefix).toBe("");
    // Untouched body edit keeps original plain title prefix.
    expect(joinNoteParts(parts, parts.title, "Leche\nPan", false)).toBe("Compras\nLeche\nPan");
    // Explicit title edit promotes to markdown H1.
    expect(joinNoteParts(parts, "Super", parts.content, true)).toBe("# Super\nLeche\nHuevos");
    // Preview promotes legacy plain title to H1 without changing line count.
    expect(previewMarkdown(src)).toBe("# Compras\nLeche\nHuevos");
  });

  it("joins new titles as H1 with blank line before content", () => {
    const empty = splitNoteParts("");
    expect(joinNoteParts(empty, "Groceries", "", true)).toBe("# Groceries");
    expect(joinNoteParts(empty, "Groceries", "Milk", true)).toBe("# Groceries\n\nMilk");
    expect(joinNoteParts(empty, "", "- [ ] Milk", false)).toBe("- [ ] Milk");
  });

  it("drops the title line cleanly when cleared", () => {
    const parts = splitNoteParts("# Hello\n\nworld");
    expect(joinNoteParts(parts, "", parts.content, true)).toBe("world");
  });

  it("maps source offsets to and from Title and Body fields", () => {
    const parts = splitNoteParts("# Hello\n\nworld");
    expect(mapSourceOffset(parts, 0)).toEqual({ field: "title", offset: 0 });
    expect(mapSourceOffset(parts, 4)).toEqual({ field: "title", offset: 2 });
    expect(mapSourceOffset(parts, 7)).toEqual({ field: "title", offset: 5 });
    expect(mapSourceOffset(parts, 8)).toEqual({ field: "body", offset: 0 });
    expect(mapSourceOffset(parts, 9)).toEqual({ field: "body", offset: 0 });
    expect(mapSourceOffset(parts, 12)).toEqual({ field: "body", offset: 3 });

    expect(sourceOffsetFromField(parts, "title", 2)).toBe(4);
    expect(sourceOffsetFromField(parts, "body", 3)).toBe(12);
  });
});
