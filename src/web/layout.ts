import { signal } from "@preact/signals";

// List or grid for the notes list, remembered on this device.

export type ListLayout = "list" | "grid";

const KEY = "apunte:list-layout";

function read(): ListLayout {
  try {
    return localStorage.getItem(KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

export const listLayout = signal<ListLayout>(typeof window === "undefined" ? "list" : read());

export function setListLayout(layout: ListLayout): void {
  listLayout.value = layout;
  try {
    localStorage.setItem(KEY, layout);
  } catch {
    // Storage is optional.
  }
}
