/** True when a note at `path` is in `folder` or a folder below it. */
export function inFolder(path: string | null, folder: string): boolean {
  return path !== null && (path === folder || path.startsWith(`${folder}/`));
}

/** The part of a note's folder below the folder on screen; null when it is that folder. */
export function pathBelow(path: string | null, folder: string | null): string | null {
  if (!path || !folder) return path;
  if (path === folder) return null;
  return path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;
}

/** The last segment of a folder path, its name on screen. */
export function folderName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The folder that holds this one, or null for a top-level folder. */
export function parentFolder(path: string): string | null {
  const at = path.lastIndexOf("/");
  return at > 0 ? path.slice(0, at) : null;
}

// A note started from + while a folder is open goes into that folder when first saved.
const newNoteFolders = new Map<string, string>();

export function setNewNoteFolder(id: string, folder: string): void {
  newNoteFolders.set(id, folder);
}

export function newNoteFolder(id: string): string | undefined {
  return newNoteFolders.get(id);
}
