import { describe, expect, it } from "vitest";
import { makeSnippet } from "../../src/server/title.js";
import { bodyPreview, plainLine, plainText } from "../../src/shared/plain.js";

describe("plain text previews", () => {
  it("drops markdown marks and keeps the words", () => {
    expect(plainLine("**The role** - What does the first _90 days_ look like?")).toBe(
      "The role - What does the first 90 days look like?",
    );
    expect(plainLine("# flyfishingtreasures.com Shh")).toBe("flyfishingtreasures.com Shh");
    expect(plainLine("URL: [https://example.com/a](https://example.com/a)")).toBe(
      "URL: https://example.com/a",
    );
    expect(plainLine("![pic](/files/a.png) and `code` and ~~old~~")).toBe("pic and code and old");
    expect(plainLine("- [x] milk")).toBe("milk");
    expect(plainLine("1. first")).toBe("first");
    expect(plainLine("> quoted")).toBe("quoted");
    expect(plainLine("| a | b |").trim()).toBe("a b");
  });

  it("leaves snake_case and math alone", () => {
    expect(plainLine("field_breast_aug_ave")).toBe("field_breast_aug_ave");
    expect(plainLine("2 * 3 * 4")).toBe("2 * 3 * 4");
  });

  it("builds list snippets without markdown", () => {
    expect(makeSnippet("# Saint\n\n**SAInt** **specifics** (show you did your homework)")).toBe(
      "SAInt specifics (show you did your homework)",
    );
    expect(plainText("a\n\n|---|---|\n| x | y |")).toBe("a x y");
  });
});

describe("bodyPreview", () => {
  it("keeps the raw markdown after the title line, with its newlines", () => {
    expect(bodyPreview("\n# Title\n\n\n  - [ ] a\r\n- b\n\n")).toBe("  - [ ] a\n- b");
    expect(bodyPreview("Only a title")).toBe("");
    expect(bodyPreview("")).toBe("");
    expect(bodyPreview(`T\n${"x".repeat(700)}`)).toHaveLength(600);
  });
});
