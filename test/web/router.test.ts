import { describe, expect, it } from "vitest";
import { parseRoute } from "../../src/web/router.js";

const UUID = "12345678-1234-4234-8234-1234567890ab";

describe("router", () => {
  it("parses known routes accurately", () => {
    expect(parseRoute("/")).toEqual({ screen: "list" });
    expect(parseRoute(`/n/${UUID}`)).toEqual({ screen: "editor", id: UUID });
    expect(parseRoute("/new")).toEqual({ screen: "new" });
    expect(parseRoute("/settings")).toEqual({ screen: "settings" });
    expect(parseRoute("/login")).toEqual({ screen: "login" });
    expect(parseRoute("/setup?code=abc")).toEqual({ screen: "setup", code: "abc" });
    expect(parseRoute("/setup")).toEqual({ screen: "setup", code: null });
  });

  it("falls back to list for unknown paths or malformed note ids", () => {
    expect(parseRoute("/n/not-a-uuid")).toEqual({ screen: "list" });
    expect(parseRoute("/unknown/path")).toEqual({ screen: "list" });
  });
});
