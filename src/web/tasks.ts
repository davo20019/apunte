// Checklist items in a note's markdown: "- [ ] milk", "* [x] eggs", "1. [ ] call", also nested
// and quoted. Each one is found by line so a tap in the preview changes exactly that line.

export interface TaskLine {
  line: number;
  checked: boolean;
}

// Optional quote marks and indent, a bullet or number, then "[ ]" or "[x]" and some text.
const TASK = /^((?:[ \t]*>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])(\][ \t]+\S)/;
const FENCE = /^(?:[ \t]*>[ \t]?)*[ \t]*(`{3,}|~{3,})/;

/** True when line `index` sits inside a fenced code block (or is one of its fences). */
export function insideFence(lines: string[], index: number): boolean {
  let fence: string | null = null;
  for (let i = 0; i <= index && i < lines.length; i++) {
    const marker = FENCE.exec(lines[i] as string)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
        if (i === index) return true;
      }
    } else if (marker) fence = marker;
  }
  return fence !== null;
}

export function findTasks(markdown: string): TaskLine[] {
  const tasks: TaskLine[] = [];
  let fence: string | null = null;
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    const match = TASK.exec(line);
    if (match) tasks.push({ line: i, checked: match[2] !== " " });
  }
  return tasks;
}

/** The markdown with the nth checklist item ticked or unticked; null when there is no such item. */
export function toggleTask(markdown: string, index: number): string | null {
  const task = findTasks(markdown)[index];
  if (!task) return null;
  const lines = markdown.split("\n");
  lines[task.line] = (lines[task.line] as string).replace(
    TASK,
    (_, head: string, mark: string, tail: string) => `${head}${mark === " " ? "x" : " "}${tail}`,
  );
  return lines.join("\n");
}
