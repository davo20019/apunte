import { describe, expect, it } from "vitest";
import { toFtsQuery } from "../../src/server/store/fts.js";
import { checklistSnippet, deriveTitle, makeSnippet } from "../../src/server/title.js";
import { withVisibleTitle } from "../../src/shared/title.js";

describe("title and fts helpers", () => {
  it("derives title from first non-blank line", () => {
    expect(deriveTitle("# Groceries\nmilk")).toBe("Groceries");
    expect(deriveTitle("\n\n  ## Trip ideas  \n")).toBe("Trip ideas");
    expect(deriveTitle("")).toBe("Untitled");
    expect(deriveTitle("   \n  \t  ")).toBe("Untitled");
    expect(deriveTitle("###   \nSecond line")).toBe("Untitled");
    expect(deriveTitle("x".repeat(300)).length).toBe(200);
  });

  it("makes snippet from body after title line", () => {
    expect(makeSnippet("# T\nmilk,\n  eggs")).toBe("milk, eggs");
    expect(makeSnippet("# Only title")).toBe("");
    expect(makeSnippet(`# T\n${"a ".repeat(100)}`).length).toBeLessThanOrEqual(120);
  });

  it("reads a note that is mostly a checklist as its progress", () => {
    const shop = "# Shopping\n- [x] Bread\n- [ ] Milk\n- [X] Tea\n- [ ] Eggs\n\n* [ ] **Coffee**";
    expect(makeSnippet(shop)).toBe("2 of 5 done · Milk, Eggs, Coffee, Bread, Tea");
    expect(checklistSnippet(shop)).toBe(makeSnippet(shop));
    // Nested and numbered items count; a title that is an item counts too.
    expect(makeSnippet("- [ ] milk\n  - [x] oat\n1. [ ] eggs")).toBe(
      "1 of 3 done · milk, eggs, oat",
    );
    // Most lines, not some: a note with a list in it keeps its text.
    expect(makeSnippet("# Trip\nPack light.\nCheck the train.\n- [ ] passport")).toBe(
      "Pack light. Check the train. passport",
    );
    expect(checklistSnippet("# Half\nsome text\n- [ ] one")).toBeNull();
    expect(makeSnippet("# Two to one\nnote\n- [ ] a\n- [x] b")).toBe("1 of 2 done · a, b");
    // Items inside code are code; fences are not lines.
    expect(makeSnippet("# Code\n- [ ] real\n- [x] too\n```\n- [ ] code\n```")).toBe(
      "1 of 2 done · real, too",
    );
    expect(checklistSnippet("# Code\n```\n- [ ] a\n- [ ] b\n```")).toBeNull();
    // Empty items count but add no name; long lists are cut.
    expect(makeSnippet("# T\n- [x]\n- [ ] ")).toBe("1 of 2 done");
    const many = `# Many\n${Array.from({ length: 40 }, (_, i) => `- [ ] item ${i}`).join("\n")}`;
    expect(makeSnippet(many).startsWith("0 of 40 done · item 0, item 1")).toBe(true);
    expect(makeSnippet(many).length).toBe(120);
    expect(checklistSnippet("# Only title")).toBeNull();
    expect(checklistSnippet("")).toBeNull();
  });

  it("formats FTS query safely", () => {
    expect(toFtsQuery('milk "eggs')).toBe('"milk" """eggs"*');
    expect(toFtsQuery("   ")).toBeNull();
    expect(toFtsQuery("hello")).toBe('"hello"*');
  });

  it("locks under a new visible title without touching the body", () => {
    const body = "# sk-live-123 secret\nmore";
    expect(withVisibleTitle(body, "sk-live-123 secret")).toBe(body);
    const locked = withVisibleTitle(body, "Bank key");
    expect(locked).toBe("# Bank key\n# sk-live-123 secret\nmore");
    expect(deriveTitle(locked)).toBe("Bank key");
    expect(withVisibleTitle("", "Bank key")).toBe("# Bank key");
    expect(withVisibleTitle("plain first line", "Other")).toBe("# Other\nplain first line");
  });
});
