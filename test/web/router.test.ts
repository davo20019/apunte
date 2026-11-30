import { describe, expect, it } from "vitest";
import { listFolder, listHref, navigate, parseRoute, route } from "../../src/web/router.js";

const UUID = "12345678-1234-4234-8234-1234567890ab";

describe("router", () => {
  it("parses known routes accurately", () => {
    expect(parseRoute("/")).toEqual({ screen: "list", folder: null });
    expect(parseRoute(`/n/${UUID}`)).toEqual({ screen: "editor", id: UUID });
    expect(parseRoute("/new")).toEqual({ screen: "new" });
    expect(parseRoute("/trash")).toEqual({ screen: "trash", id: null });
    expect(parseRoute(`/trash/${UUID}`)).toEqual({ screen: "trash", id: UUID });
    expect(parseRoute("/trash/nope")).toEqual({ screen: "list", folder: null });
    expect(parseRoute("/settings")).toEqual({ screen: "settings" });
    expect(parseRoute("/settings/advanced")).toEqual({ screen: "settings", advanced: true });
    expect(parseRoute("/import")).toEqual({ screen: "import" });
    expect(parseRoute("/new")).toEqual({ screen: "new" });
    expect(parseRoute("/share?title=T&text=Hello%20there&url=https%3A%2F%2Fx.test")).toEqual({
      screen: "share",
      title: "T",
      text: "Hello there",
      url: "https://x.test",
    });
    expect(parseRoute("/share")).toEqual({ screen: "share", title: "", text: "", url: "" });
    expect(parseRoute("/login")).toEqual({ screen: "login" });
    expect(parseRoute("/setup?code=abc")).toEqual({ screen: "setup", code: "abc" });
    expect(parseRoute("/setup")).toEqual({ screen: "setup", code: null });
  });

  it("parses hosted routes", () => {
    expect(parseRoute("/join")).toEqual({ screen: "join" });
    expect(parseRoute("/welcome?session=abc")).toEqual({ screen: "welcome", session: "abc" });
    expect(parseRoute("/welcome")).toEqual({ screen: "welcome", session: "" });
    expect(parseRoute("/finish?token=t")).toEqual({ screen: "finish", token: "t" });
    expect(parseRoute("/finish")).toEqual({ screen: "finish", token: "" });
    expect(parseRoute("/recover")).toEqual({ screen: "recover" });
    expect(parseRoute("/signin?token=t")).toEqual({ screen: "signin", token: "t" });
    expect(parseRoute("/signin")).toEqual({ screen: "signin", token: "" });
    expect(parseRoute("/signin/")).toEqual({ screen: "signin", token: "" });
    expect(parseRoute("/email-link")).toEqual({ screen: "email-link" });
  });

  it("falls back to list for unknown paths or malformed note ids", () => {
    expect(parseRoute("/n/not-a-uuid")).toEqual({ screen: "list", folder: null });
    expect(parseRoute("/unknown/path")).toEqual({ screen: "list", folder: null });
  });

  it("parses folders and a folder's list", () => {
    expect(parseRoute("/folders")).toEqual({ screen: "folders" });
    expect(parseRoute("/folders/")).toEqual({ screen: "folders" });
    expect(parseRoute("/?folder=Work")).toEqual({ screen: "list", folder: "Work" });
    expect(parseRoute("/?folder=")).toEqual({ screen: "list", folder: null });
    expect(parseRoute(listHref("Work/Big Ideas & 100%_done"))).toEqual({
      screen: "list",
      folder: "Work/Big Ideas & 100%_done",
    });
    expect(listHref(null)).toBe("/");
    expect(listHref("A/B")).toBe("/?folder=A%2FB");
  });

  it("keeps the list's folder while a note or the folders are open", () => {
    navigate(listHref("Work/Ideas"));
    expect(route.value).toEqual({ screen: "list", folder: "Work/Ideas" });
    expect(window.location.search).toBe("?folder=Work%2FIdeas");
    expect(listFolder.value).toBe("Work/Ideas");
    navigate(`/n/${UUID}`);
    expect(listFolder.value).toBe("Work/Ideas");
    navigate("/folders");
    expect(listFolder.value).toBe("Work/Ideas");
    navigate("/");
    expect(listFolder.value).toBeNull();
  });
});
