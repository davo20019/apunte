import { signal } from "@preact/signals";

// One short message at the bottom of the screen, with at most one action (Undo). It lives
// outside the screens, so it stays up while the app moves from a note back to the list.

export interface Toast {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
}

export const TOAST_MS = 6000;

export const toast = signal<Toast | null>(null);

let nextId = 1;
let timer: ReturnType<typeof setTimeout> | undefined;
let paused = false;

function schedule(): void {
  clearTimeout(timer);
  timer = undefined;
  const shown = toast.value;
  if (!shown || paused) return;
  timer = setTimeout(() => {
    if (toast.value?.id === shown.id) dismissToast();
  }, TOAST_MS);
}

/** Shows a message for a few seconds; a new one takes the place of the last. */
export function showToast(text: string, action?: Toast["action"]): void {
  toast.value = { id: nextId++, text, action };
  schedule();
}

export function dismissToast(): void {
  clearTimeout(timer);
  timer = undefined;
  // Its element goes with it, so no pointer-leave or blur may follow.
  paused = false;
  toast.value = null;
}

/** Runs the action once and closes the message. */
export function runToastAction(): void {
  const action = toast.value?.action;
  dismissToast();
  action?.run();
}

/** Kept up while a pointer rests on it or it has focus; the full time starts again after. */
export function pauseToast(on: boolean): void {
  if (paused === on) return;
  paused = on;
  schedule();
}
