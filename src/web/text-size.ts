import { signal } from "@preact/signals";

// In-app text size multiplier, remembered on this device and compounded with OS text scaling.

export type TextSize = "default" | "large" | "xlarge";

export const TEXT_SIZE_SCALES: Record<TextSize, number> = {
  default: 1,
  large: 1.15,
  xlarge: 1.3,
};

const KEY = "apunte:text-size";

export function parseTextSize(raw: string | null | undefined): TextSize {
  if (raw === "large" || raw === "xlarge") return raw;
  return "default";
}

function read(): TextSize {
  try {
    return parseTextSize(localStorage.getItem(KEY));
  } catch {
    return "default";
  }
}

export const textSize = signal<TextSize>(typeof window === "undefined" ? "default" : read());

export function applyTextSize(size: TextSize): void {
  if (typeof document === "undefined") return;
  if (size === "default") {
    delete document.documentElement.dataset.textSize;
  } else {
    document.documentElement.dataset.textSize = size;
  }
}

export function setTextSize(size: TextSize): void {
  const valid = parseTextSize(size);
  textSize.value = valid;
  applyTextSize(valid);
  try {
    localStorage.setItem(KEY, valid);
  } catch {
    // Storage is optional.
  }
}

let listening = false;

/** Applies the saved text size before first render and keeps tabs in sync. */
export function initTextSize(): void {
  const current = read();
  textSize.value = current;
  applyTextSize(current);
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    const next = parseTextSize(e.newValue);
    textSize.value = next;
    applyTextSize(next);
  });
}
