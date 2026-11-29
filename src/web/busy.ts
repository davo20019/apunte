import { useEffect } from "preact/hooks";

// While a long job runs (an import, a full export): ask before the page is left or
// reloaded, and keep the screen on so the phone doesn't sleep and stop it.

interface WakeLock {
  release(): Promise<void>;
}

export function useBusyGuard(busy: boolean): void {
  useEffect(() => {
    if (!busy) return;

    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);

    const wake = (navigator as { wakeLock?: { request(type: "screen"): Promise<WakeLock> } })
      .wakeLock;
    let lock: WakeLock | null = null;
    let active = true;
    const acquire = () => {
      if (!wake || document.visibilityState !== "visible") return;
      wake.request("screen").then(
        (l) => {
          if (active) lock = l;
          else void l.release();
        },
        () => {}, // Not allowed here (battery saver, old browser): carry on without it.
      );
    };
    // The browser drops the lock when the tab is hidden; take it again on return.
    const onVisible = () => {
      if (document.visibilityState === "visible") acquire();
    };
    acquire();
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      active = false;
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("visibilitychange", onVisible);
      void lock?.release().catch(() => {});
    };
  }, [busy]);
}
