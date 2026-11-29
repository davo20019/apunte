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
