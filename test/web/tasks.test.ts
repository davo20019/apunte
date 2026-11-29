import { describe, expect, it } from "vitest";
import { renderSafeMarkdown } from "../../src/web/markdown";
import { findTasks, toggleTask } from "../../src/web/tasks";

describe("findTasks", () => {
  it("finds - and * and + and numbered items, checked or not", () => {
    const src = "# List\n- [ ] one\n* [x] two\n+ [X] three\n1. [ ] four\n- plain\n- [ ]\n- [ ]x";
    expect(findTasks(src)).toEqual([
      { line: 1, checked: false },
      { line: 2, checked: true },
      { line: 3, checked: true },
      { line: 4, checked: false },
    ]);
  });

  it("skips fenced code blocks, ``` and ~~~, but finds nested and quoted items", () => {
    const src = [
      "- [ ] before",
      "```md",
      "- [ ] inside code",
      "```",
      "~~~",
      "- [x] inside tilde",
      "~~~",
      "- parent",
      "  - [ ] nested",
      "> - [x] quoted",
    ].join("\n");
    expect(findTasks(src).map((t) => t.line)).toEqual([0, 8, 9]);
  });

  it("does not close a fence on a shorter or different fence", () => {
    const src = "````\n```\n- [ ] still code\n````\n- [ ] after";
    expect(findTasks(src).map((t) => t.line)).toEqual([4]);
  });
});

describe("toggleTask", () => {
  it("toggles exactly the nth item, even when items repeat", () => {
    const src = "- [ ] milk\n- [ ] milk\n- [ ] milk";
    expect(toggleTask(src, 1)).toBe("- [ ] milk\n- [x] milk\n- [ ] milk");
    expect(toggleTask("- [x] a\n* [X] b", 1)).toBe("- [x] a\n* [ ] b");
    expect(toggleTask("- [x] a", 0)).toBe("- [ ] a");
  });

  it("leaves code blocks, nested lists and other lines alone", () => {
    const src = "```\n- [ ] code\n```\n- a\n    - [ ] deep\n1. [ ] num";
    expect(toggleTask(src, 0)).toBe("```\n- [ ] code\n```\n- a\n    - [x] deep\n1. [ ] num");
    expect(toggleTask(src, 1)).toBe("```\n- [ ] code\n```\n- a\n    - [ ] deep\n1. [x] num");
  });

  it("keeps Windows line endings and returns null for an index that is not there", () => {
    expect(toggleTask("- [ ] a\r\n- [ ] b\r\n", 1)).toBe("- [ ] a\r\n- [x] b\r\n");
    expect(toggleTask("- [ ] a", 3)).toBeNull();
  });
});

describe("rendering checklists", () => {
  it("renders tappable checkboxes numbered in order", async () => {
    const html = await renderSafeMarkdown("- [ ] a\n- [x] b", { tasks: true });
    expect(html).toContain('<input type="checkbox" data-task="0">');
    expect(html).toContain('<input type="checkbox" data-task="1" checked>');
    expect(html).not.toContain("disabled");
  });

  it("renders them disabled when the note cannot be changed", async () => {
    const html = await renderSafeMarkdown("- [ ] a", { tasks: false });
    expect(html).toContain("disabled");
    expect(html).not.toContain("data-task");
  });

  it("falls back to disabled checkboxes when it cannot match them to lines", async () => {
    // An indented code block reads as a task to the line scanner but not to the renderer.
    const html = await renderSafeMarkdown("para\n\n    - [ ] code\n\n- [ ] real", { tasks: true });
    expect(html).not.toContain("data-task");
  });

  it("still escapes raw HTML and drops unsafe links in task items", async () => {
    const html = await renderSafeMarkdown("- [ ] <b>x</b> [y](javascript:alert(1))", {
      tasks: true,
    });
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("javascript:");
  });
});
