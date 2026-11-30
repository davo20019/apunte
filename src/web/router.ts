import { signal } from "@preact/signals";

export type Route =
  | { screen: "list"; folder: string | null }
  | { screen: "folders" }
  /** Recently deleted, with one deleted note open or none. */
  | { screen: "trash"; id: string | null }
  | { screen: "editor"; id: string }
  | { screen: "new" }
  | { screen: "share"; title: string; text: string; url: string }
  /** Settings, or its Advanced page (agent tokens). */
  | { screen: "settings"; advanced?: true }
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

  if (path === "/") return { screen: "list", folder: url.searchParams.get("folder") || null };
  if (path === "/folders") return { screen: "folders" };
  if (path === "/trash") return { screen: "trash", id: null };
  if (path === "/new") return { screen: "new" };
  if (path === "/share") {
    const get = (name: string) => url.searchParams.get(name) ?? "";
    return { screen: "share", title: get("title"), text: get("text"), url: get("url") };
  }
  if (path === "/settings") return { screen: "settings" };
  if (path === "/settings/advanced") return { screen: "settings", advanced: true };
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
  if (path.startsWith("/trash/")) {
    const id = path.slice(7);
    if (UUID_RE.test(id)) return { screen: "trash", id };
  }

  return { screen: "list", folder: null };
}

/** The notes list, of every note or of one folder (and the folders below it). */
export function listHref(folder: string | null): string {
  return folder ? `/?folder=${encodeURIComponent(folder)}` : "/";
}

function currentPath(): string {
  if (typeof window === "undefined") return "/";
  return `${window.location.pathname}${window.location.search}`;
}

/** The home screen's two halves: every note, or the folder tree. */
export type Segment = "all" | "folders";

const SEGMENT_KEY = "apunte:home-segment";

/** The segment used last on this device. */
export function lastSegment(): Segment {
  try {
    return localStorage.getItem(SEGMENT_KEY) === "folders" ? "folders" : "all";
  } catch {
    return "all";
  }
}

function rememberSegment(r: Route): void {
  const seg: Segment | null =
    r.screen === "folders" ? "folders" : r.screen === "list" && !r.folder ? "all" : null;
  if (!seg) return;
  try {
    localStorage.setItem(SEGMENT_KEY, seg);
  } catch {
    // Private mode or full storage: the app opens on All notes.
  }
}

/** Opening the app at "/" goes back to Folders if that is where the person left it. */
function startPath(): string {
  const path = currentPath();
  if (path === "/" && lastSegment() === "folders" && typeof window !== "undefined") {
    window.history.replaceState(null, "", "/folders");
    return "/folders";
  }
  return path;
}

export const route = signal<Route>(parseRoute(startPath()));

/** The folder the list shows. It stays while a note is open, so the list and Back keep it. */
export const listFolder = signal<string | null>(folderOf(route.value, null));

function folderOf(r: Route, previous: string | null): string | null {
  return r.screen === "list" ? r.folder : previous;
}

function setRoute(r: Route): void {
  listFolder.value = folderOf(r, listFolder.value);
  rememberSegment(r);
  route.value = r;
}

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
  setRoute(parseRoute(path));
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    setRoute(parseRoute(currentPath()));
  });
}
