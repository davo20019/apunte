import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** WCAG 2 contrast ratio of two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const css = readFileSync(join(process.cwd(), "src/web/styles.css"), "utf8");

/** A colour token from :root, e.g. token("muted", "dark") reads --muted-dark. */
function token(name: string, theme: "light" | "dark"): string {
  const match = new RegExp(`--${name}-${theme}:\\s*(#[0-9a-f]{6});`, "i").exec(css);
  if (!match?.[1]) throw new Error(`no --${name}-${theme}`);
  return match[1];
}

/** Every surface secondary text sits on: page, sidebar, cards, hover and selected rows. */
const SURFACES = ["bg", "sidebar", "surface", "surface-hover", "active-row"];

describe("contrast", () => {
  it("computes WCAG ratios", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBe(1);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });

  for (const theme of ["light", "dark"] as const) {
    it(`secondary text is readable on every surface (${theme})`, () => {
      for (const surface of SURFACES) {
        expect(contrast(token("muted", theme), token(surface, theme))).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`blue action text is readable on every surface, including grey cards (${theme})`, () => {
      // Settings rows ("Add passkey", "Advanced") are --accent on --surface, and on
      // --surface-hover under the pointer. The audit measured #0071e3 on #f2f2f5 at 4.20:1.
      for (const surface of SURFACES) {
        expect(contrast(token("accent", theme), token(surface, theme))).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(token("accent", theme), token("accent-text", theme))).toBeGreaterThanOrEqual(
        4.5,
      );
    });

    it(`white on the solid danger button is readable (${theme})`, () => {
      expect(contrast("#ffffff", token("danger-solid", theme))).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("the snackbar's text and Undo are readable", () => {
    expect(contrast("#f2f2f4", "#2a2a2e")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#4da3ff", "#2a2a2e")).toBeGreaterThanOrEqual(4.5);
    expect(css).toMatch(/\.snackbar \{[^}]*background: #2a2a2e;[^}]*color: #f2f2f4;/);
    expect(css).toMatch(/\.snackbar-action \{[^}]*color: #4da3ff;/);
  });

  it("no text, placeholder, or interactive icon is set in the faint --subtle colour", () => {
    const rules = css.match(/[^{}]+\{[^}]*color: var\(--subtle\)[^}]*\}/g) ?? [];
    expect(rules).toEqual([]);
  });

  it("all placeholders use readable --muted with full opacity", () => {
    const rules = css.match(/[^{}]+::placeholder\s*\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThanOrEqual(4);
    for (const rule of rules) {
      expect(rule).toContain("color: var(--muted);");
      expect(rule).toContain("opacity: 1;");
    }
  });
});
