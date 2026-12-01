const CACHE = "apunte-v2";
const SHELL_URLS = ["/", "/manifest.webmanifest"];
const NAV_TIMEOUT_MS = 2500;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept API, file downloads, or MCP endpoints.
  if (
    url.pathname === "/api" ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/files" ||
    url.pathname.startsWith("/files/") ||
    url.pathname === "/mcp" ||
    url.pathname.startsWith("/mcp/")
  ) {
    return;
  }

  // Cache-first for hashed static assets.
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (response.ok) {
          event.waitUntil(cache.put(request, response.clone()));
        }
        return response;
      }),
    );
    return;
  }

  // Bounded network-first for the HTML app shell so deployed updates show on first open,
  // while offline or slow networks fall back quickly to the cached shell.
  if (request.mode === "navigate" || request.headers.get("Accept")?.includes("text/html")) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const cached = await cache.match("/");
        const network = fetch("/")
          .then((response) => {
            if (response.ok) {
              event.waitUntil(cache.put("/", response.clone()));
            }
            return response;
          })
          .catch(() => null);

        if (!cached) {
          const fresh = await network;
          if (fresh) return fresh;
          return fetch(request);
        }

        const fast = await Promise.race([
          network,
          new Promise((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS)),
        ]);
        if (fast?.ok) return fast;
        event.waitUntil(network);
        return cached;
      }),
    );
  }
});
