import { beforeEach, describe, expect, it } from "vitest";
import {
  applyTextSize,
  initTextSize,
  parseTextSize,
  setTextSize,
  textSize,
} from "../../src/web/text-size.js";

describe("text-size", () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.textSize;
    textSize.value = "default";
  });

  it("validates stored values and falls back to default", () => {
    expect(parseTextSize(null)).toBe("default");
    expect(parseTextSize("")).toBe("default");
    expect(parseTextSize("huge")).toBe("default");
    expect(parseTextSize("large")).toBe("large");
    expect(parseTextSize("xlarge")).toBe("xlarge");
  });

  it("persists selection and sets data-text-size without touching html font-size", () => {
    setTextSize("large");
    expect(textSize.value).toBe("large");
    expect(localStorage.getItem("apunte:text-size")).toBe("large");
    expect(document.documentElement.dataset.textSize).toBe("large");
    expect(document.documentElement.style.fontSize).toBe("");

    setTextSize("xlarge");
    expect(document.documentElement.dataset.textSize).toBe("xlarge");

    setTextSize("default");
    expect(document.documentElement.dataset.textSize).toBeUndefined();
    expect(localStorage.getItem("apunte:text-size")).toBe("default");
  });

  it("initializes from localStorage and ignores corrupt values", () => {
    localStorage.setItem("apunte:text-size", "xlarge");
    initTextSize();
    expect(textSize.value).toBe("xlarge");
    expect(document.documentElement.dataset.textSize).toBe("xlarge");

    localStorage.setItem("apunte:text-size", "broken");
    initTextSize();
    expect(textSize.value).toBe("default");
    expect(document.documentElement.dataset.textSize).toBeUndefined();
  });

  it("applies cleanly via applyTextSize", () => {
    applyTextSize("large");
    expect(document.documentElement.dataset.textSize).toBe("large");
    applyTextSize("default");
    expect(document.documentElement.dataset.textSize).toBeUndefined();
  });
});
