import { describe, expect, it } from "vitest";
import { toFtsQuery } from "../../src/server/store/fts.js";
import { deriveTitle, makeSnippet } from "../../src/server/title.js";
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
