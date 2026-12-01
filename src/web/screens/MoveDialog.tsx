import { useEffect, useRef, useState } from "preact/hooks";
import { normalizeFolder } from "../../shared/folder.js";
import { buildFolderTree, flattenTree } from "../folder-tree.js";
import { IconFolder, IconPlus } from "../icons.js";
import { useFolders } from "./Folders.js";

interface MoveDialogProps {
  /** The note's folder now, or null. */
  current: string | null;
  onPick: (path: string | null) => void;
  onClose: () => void;
}

interface Row {
  key: string;
  path: string | null;
  label: string;
  depth: number;
  isNew?: boolean;
}

// With a mouse, typing a folder name is the quick way; on a touch screen a focused field
// would open the keyboard over the list of folders.
const typeFirst = () =>
  typeof matchMedia === "function" && matchMedia("(hover: hover) and (pointer: fine)").matches;

export function MoveDialog({ current, onPick, onClose }: MoveDialogProps) {
  const [focusField] = useState(typeFirst);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const folders = useFolders();
  const [text, setText] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    // The dialog would focus the field, its first control; on touch it takes focus itself.
    if (!focusField) dialog.focus();
  }, [focusField]);

  const typed = text.trim();
  const name = typed ? normalizeFolder(typed) : null;
  const all = flattenTree(buildFolderTree(folders ?? []));
  const needle = typed.toLowerCase();
  const matches = typed ? all.filter(({ node }) => node.path.toLowerCase().includes(needle)) : all;
  const exists = name
    ? all.some(({ node }) => node.path.toLowerCase() === name.toLowerCase())
    : false;

  const rows: Row[] = [];
  if (name && !exists) {
    rows.push({ key: "+new", path: name, label: `New folder “${name}”`, depth: 0, isNew: true });
  }
  if (!typed) rows.push({ key: "+none", path: null, label: "No folder", depth: 0 });
  for (const { node, depth } of matches) {
    // Filtering shows whole paths, so a match reads the same out of its tree.
    rows.push({
      key: node.path,
      path: node.path,
      label: typed ? node.path : node.name,
      depth: typed ? 0 : depth,
    });
  }

  function pick(path: string | null) {
    dialogRef.current?.close();
    onPick(path);
  }

  return (
    <dialog
      ref={dialogRef}
      class="move-dialog"
      aria-labelledby="move-dialog-title"
      tabIndex={-1}
      onClose={onClose}
    >
      <h1 id="move-dialog-title" class="dialog-title">
        Move to folder
      </h1>
      <input
        class="input move-input"
        type="text"
        placeholder="Folder name"
        aria-label="Folder name"
        autocomplete="off"
        autofocus={focusField}
        value={text}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.isComposing) return;
          e.preventDefault();
          const first = rows[0];
          if (first && typed) pick(first.path);
        }}
      />
      <ul class="move-list">
        {rows.map((row) => (
          <li key={row.key}>
            <button
              type="button"
              class="move-row"
              aria-current={row.path === current ? "true" : undefined}
              style={row.depth ? ({ "--depth": row.depth } as Record<string, number>) : undefined}
              onClick={() => pick(row.path)}
            >
              {row.isNew ? <IconPlus size={18} /> : <IconFolder size={18} />}
              <span class="move-row-label">{row.label}</span>
            </button>
          </li>
        ))}
        {typed && rows.length === 0 && <li class="move-empty">That name can’t be used.</li>}
      </ul>
      <form method="dialog" class="dialog-actions">
        <button type="submit" value="cancel" class="btn">
          Cancel
        </button>
      </form>
    </dialog>
  );
}
