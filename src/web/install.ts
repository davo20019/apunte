import { signal } from "@preact/signals";

// Adding Apunte to the home screen (or dock). Chrome and Edge hand us an install
// prompt we can show from a button; Safari has none, so there we explain the steps.

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export type InstallWay =
  | "installed" // already running as an app
  | "prompt" // a button can open the browser's own install dialog
  | "ios" // Safari on iPhone or iPad: Share, then Add to Home Screen
  | "mac-safari" // Safari on a Mac: File, then Add to Dock
  | "none"; // this browser can't install it

const promptEvent = signal<InstallPromptEvent | null>(null);
const justInstalled = signal(false);

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    // Keep the browser's own mini-bar from popping up; we offer it ourselves.
    e.preventDefault();
    promptEvent.value = e as InstallPromptEvent;
  });
  window.addEventListener("appinstalled", () => {
    promptEvent.value = null;
    justInstalled.value = true;
  });
}

function standalone(): boolean {
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true
  );
}

/** How this browser can install Apunte. Reads signals, so components re-render. */
export function installWay(): InstallWay {
  if (justInstalled.value || standalone()) return "installed";
  if (promptEvent.value) return "prompt";
  const ua = navigator.userAgent;
  const apple =
    /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  // Other iPhone browsers (Chrome, Firefox) also use Share, then Add to Home Screen.
  if (apple) return "ios";
  if (/Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua)) {
    return "mac-safari";
  }
  return "none";
}

/** Opens the browser's install dialog. True if the person installed it. */
export async function install(): Promise<boolean> {
  const e = promptEvent.value;
  if (!e) return false;
  promptEvent.value = null; // a prompt can be used only once
  await e.prompt();
  const { outcome } = await e.userChoice;
  if (outcome === "accepted") justInstalled.value = true;
  return outcome === "accepted";
}

const DISMISSED_KEY = "apunte:install-tip-dismissed";
const tipDismissed = signal(readDismissed());

function readDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** The one-time tip on the notes list: phones and tablets only, until dismissed. */
export function showInstallTip(): boolean {
  if (tipDismissed.value) return false;
  const way = installWay();
  if (way !== "prompt" && way !== "ios") return false;
  return window.matchMedia?.("(pointer: coarse)").matches ?? false;
}

export function dismissInstallTip(): void {
  tipDismissed.value = true;
  try {
    localStorage.setItem(DISMISSED_KEY, "1");
  } catch {
    // Storage blocked: the tip comes back next time.
  }
}
