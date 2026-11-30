import { describe, expect, it } from "vitest";
import { isSafeUrl, renderSafeMarkdown } from "../../src/web/markdown.js";

describe("markdown preview sanitization", () => {
  it("renders normal links, internal links, and images without throwing", async () => {
    const html = await renderSafeMarkdown(
      "# Hello\n\nSee [Apunte](https://apunte.io) and [Note](/n/11111111-1111-4111-8111-111111111111) and ![pic](/files/a/pic.png).",
    );
    expect(html).toContain('href="https://apunte.io"');
    expect(html).toContain('href="/n/11111111-1111-4111-8111-111111111111"');
    expect(html).toContain('src="/files/a/pic.png"');
  });

  it("escapes raw HTML and neutralizes javascript: and entity-encoded XSS links", async () => {
    const payloads = [
      "<script>alert(1)</script>",
      "[x](javascript:alert(1))",
      "[x](javascript&#58;alert(1))",
      "[x](javascript&colon;alert(1))",
      "[x](&#106;avascript:alert(1))",
      "[x](java&#9;script:alert(1))",
      "![x](data:text/html,<script>alert(1)</script>)",
    ];
    for (const md of payloads) {
      const html = await renderSafeMarkdown(md);
      expect(html, md).not.toContain("<script>");
      expect(html.toLowerCase(), md).not.toContain("href=");
      expect(html.toLowerCase(), md).not.toContain("src=");
    }
  });

  it("allowlists only http, https, mailto, and relative URLs", () => {
    expect(isSafeUrl("https://example.com")).toBe(true);
    expect(isSafeUrl("http://example.com")).toBe(true);
    expect(isSafeUrl("mailto:test@example.com")).toBe(true);
    expect(isSafeUrl("/n/1234")).toBe(true);
    expect(isSafeUrl("/files/a.png")).toBe(true);
    expect(isSafeUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeUrl("javascript&#58;alert(1)")).toBe(false);
    expect(isSafeUrl("data:image/svg+xml,<svg/>")).toBe(false);
  });

  it("handles out-of-range numeric HTML entities without throwing", async () => {
    const html = await renderSafeMarkdown("[x](&#x110000;) [y](&#99999999;)");
    expect(typeof html).toBe("string");
  });
});

describe("markdown source lines", () => {
  const lines = (html: string) =>
    Array.from(html.matchAll(/<(\w+) data-line="(\d+)"/g), (m) => `${m[1]}:${m[2]}`);

  it("marks each block with the line it starts on", async () => {
    const md = [
      "# Title", // 0
      "",
      "Para one", // 2
      "still one",
      "",
      "- a", // 5
      "- b", // 6
      "  - nested", // 7
      "- [ ] task", // 8
      "",
      "> quote", // 10
      "> more",
      ">",
      "> second", // 13
      "",
      "```js", // 15
      "code",
      "",
      "more",
      "```",
      "",
      "---", // 21
      "",
      "1. one", // 23
      "",
      "2. two", // 25
      "",
      "| a | b |", // 27
      "|---|---|",
      "| 1 | 2 |",
    ].join("\n");
    const html = await renderSafeMarkdown(md, { tasks: true });
    expect(lines(html)).toEqual([
      "h1:0",
      "p:2",
      "li:5",
      "li:6",
      "li:7",
      "li:8",
      "blockquote:10",
      "p:10",
      "p:13",
      "pre:15",
      "hr:21",
      "li:23",
      "p:23",
      "li:25",
      "p:25",
      "table:27",
    ]);
    expect(html).toContain(
      '<li data-line="8" class="task"><div class="task-row"><label class="task-box"><input type="checkbox" data-task="0">',
    );
  });

  it("counts Windows line endings and leading blank lines", async () => {
    const html = await renderSafeMarkdown("\r\n\r\nFirst\r\n\r\nSecond");
    expect(lines(html)).toEqual(["p:2", "p:4"]);
  });

  it("puts a checklist item's own text in a row, apart from the items under it", async () => {
    const html = await renderSafeMarkdown("- [x] milk\n  - [ ] oat\n- plain", { tasks: true });
    const doc = new DOMParser().parseFromString(html, "text/html");
    const done = doc.querySelector("li.task-done");
    expect(done?.querySelector(":scope > .task-row")?.textContent?.trim()).toBe("milk");
    expect(done?.querySelector(":scope > .task-row input")?.hasAttribute("checked")).toBe(true);
    const sub = done?.querySelector(":scope > ul > li");
    expect(sub?.className).toBe("task");
    expect(sub?.textContent?.trim()).toBe("oat");
    const plain = doc.querySelectorAll("body > ul > li")[1];
    expect(plain?.hasAttribute("class")).toBe(false);
  });

  it("marks read-only checklists too", async () => {
    const html = await renderSafeMarkdown("- [x] done\n- [ ] not yet");
    expect(lines(html)).toEqual(["li:0", "li:1"]);
  });
});

describe("links", () => {
  it("opens other sites in a new tab and keeps app links in place", async () => {
    const html = await renderSafeMarkdown(
      '[Best Buy](https://bestbuy.com "shop") and [note](/n/abc)',
    );
    expect(html).toContain(
      '<a href="https://bestbuy.com" title="shop" target="_blank" rel="noopener noreferrer">Best Buy</a>',
    );
    expect(html).toContain('<a href="/n/abc">note</a>');
    expect(await renderSafeMarkdown("[x](javascript:alert(1))")).not.toContain("<a");
  });
});
