import { signal } from "@preact/signals";

export type Route =
  | { screen: "list" }
  | { screen: "editor"; id: string }
  | { screen: "new" }
  | { screen: "share"; title: string; text: string; url: string }
  | { screen: "settings" }
  | { screen: "import" }
  | { screen: "login" }
  | { screen: "setup"; code: string | null }
  | { screen: "join" }
  | { screen: "welcome"; session: string }
  | { screen: "finish"; token: string }
  | { screen: "recover" }
  | { screen: "signin"; token: string }
  | { screen: "email-link" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseRoute(urlOrPath: string): Route {
  const url = new URL(urlOrPath, "http://apunte.local");
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/") return { screen: "list" };
  if (path === "/new") return { screen: "new" };
  if (path === "/share") {
    const get = (name: string) => url.searchParams.get(name) ?? "";
    return { screen: "share", title: get("title"), text: get("text"), url: get("url") };
  }
  if (path === "/settings") return { screen: "settings" };
  if (path === "/import") return { screen: "import" };
  if (path === "/login") return { screen: "login" };
  if (path === "/setup") return { screen: "setup", code: url.searchParams.get("code") };
  if (path === "/join") return { screen: "join" };
  if (path === "/welcome")
    return { screen: "welcome", session: url.searchParams.get("session") ?? "" };
  if (path === "/finish") return { screen: "finish", token: url.searchParams.get("token") ?? "" };
  if (path === "/recover") return { screen: "recover" };
  if (path === "/signin") return { screen: "signin", token: url.searchParams.get("token") ?? "" };
  if (path === "/email-link") return { screen: "email-link" };

  if (path.startsWith("/n/")) {
    const id = path.slice(3);
    if (UUID_RE.test(id)) return { screen: "editor", id };
  }

  return { screen: "list" };
}

function currentPath(): string {
  if (typeof window === "undefined") return "/";
  return `${window.location.pathname}${window.location.search}`;
}

export const route = signal<Route>(parseRoute(currentPath()));

export function navigate(path: string, opts?: { replace?: boolean }): void {
  if (typeof window !== "undefined") {
    const next = new URL(path, window.location.origin);
    const full = `${next.pathname}${next.search}`;
    if (full !== currentPath()) {
      if (opts?.replace) {
        window.history.replaceState(null, "", full);
      } else {
        window.history.pushState(null, "", full);
      }
    }
  }
  route.value = parseRoute(path);
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    route.value = parseRoute(currentPath());
  });
}
