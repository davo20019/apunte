import type { ComponentChildren } from "preact";
import { IconBack, IconGrid, IconPlus, IconRows, IconSettings, IconUnlock } from "../icons.js";
import { listLayout, setListLayout } from "../layout.js";
import { lockNow, lockUnlocked } from "../lock-session.js";
import { navigate, type Segment } from "../router.js";

/** Switches the notes list between rows and a grid of cards. */
function LayoutToggle() {
  const grid = listLayout.value === "grid";
  const label = grid ? "Show as list" : "Show as grid";
  return (
    <button
      type="button"
      class="icon-btn"
      aria-label={label}
      aria-pressed={grid}
      title={label}
      onClick={() => setListLayout(grid ? "list" : "grid")}
    >
      {grid ? <IconRows /> : <IconGrid />}
    </button>
  );
}

/**
 * Lock (when unlocked), the layout toggle (notes lists), Settings and +, on the right of every
 * list header. On a notes list (`fab`) a phone shows the floating + instead of this one.
 */
export function HeaderActions({
  lapsed,
  layout,
  fab,
}: {
  lapsed?: boolean;
  layout?: boolean;
  fab?: boolean;
}) {
  return (
    <div class="list-header-actions">
      {lockUnlocked.value && (
        <button
          type="button"
          class="icon-btn"
          aria-label="Lock notes"
          title="Lock notes"
          onClick={() => void lockNow({ broadcast: true })}
        >
          <IconUnlock size={19} />
        </button>
      )}
      {layout && <LayoutToggle />}
      <button
        type="button"
        class="icon-btn"
        aria-label="Settings"
        title="Settings"
        onClick={() => navigate("/settings")}
      >
        <IconSettings />
      </button>
      {!lapsed && (
        <button
          type="button"
          class={fab ? "icon-btn primary-action header-new-has-fab" : "icon-btn primary-action"}
          aria-label="New note"
          title="New note (Alt+N)"
          onClick={() => navigate("/new")}
        >
          <IconPlus />
        </button>
      )}
    </div>
  );
}

const SEGMENTS: { id: Segment; label: string; href: string }[] = [
  { id: "all", label: "All notes", href: "/" },
  { id: "folders", label: "Folders", href: "/folders" },
];

/** "All notes" | "Folders", switching the home screen in place. */
export function Segments({ value }: { value: Segment }) {
  function select(i: number, focus: boolean) {
    const seg = SEGMENTS[i];
    if (!seg) return;
    if (seg.id !== value) navigate(seg.href);
    if (focus) {
      // The header re-renders on the new screen; focus the tab that is now selected.
      requestAnimationFrame(() => {
        document.querySelector<HTMLButtonElement>(`.segments [data-seg="${seg.id}"]`)?.focus();
      });
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    const at = SEGMENTS.findIndex((s) => s.id === value);
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (at + 1) % SEGMENTS.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp")
      next = (at - 1 + SEGMENTS.length) % SEGMENTS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = SEGMENTS.length - 1;
    if (next < 0) return;
    e.preventDefault();
    select(next, true);
  }

  return (
    <div class="segments" role="tablist" aria-label="Show" data-value={value} onKeyDown={onKeyDown}>
      {SEGMENTS.map((seg, i) => {
        const selected = seg.id === value;
        return (
          <button
            key={seg.id}
            type="button"
            role="tab"
            class="segment"
            data-seg={seg.id}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => select(i, false)}
          >
            {seg.label}
          </button>
        );
      })}
    </div>
  );
}

/** The home header: the title, the actions and the segmented control, then any extra. */
export function HomeHeader(props: {
  segment: Segment;
  lapsed?: boolean;
  children?: ComponentChildren;
}) {
  return (
    <header class="topbar topbar-list">
      <div class="list-header-row">
        <h1 class="list-heading">Apuntes</h1>
        <HeaderActions lapsed={props.lapsed} />
      </div>
      <Segments value={props.segment} />
      {props.children}
    </header>
  );
}

/** The round + floating over a notes list on a phone; CSS hides it on wider screens. */
export function NewNoteFab() {
  return (
    <button
      type="button"
      class="fab"
      aria-label="New note"
      title="New note (Alt+N)"
      onClick={() => navigate("/new")}
    >
      <IconPlus size={24} />
    </button>
  );
}

/** "‹ Folders" or "‹ Parent", in the top row of a screen below the home screen. */
export function BackButton({ label, href }: { label: string; href: string }) {
  return (
    <button type="button" class="back-link" onClick={() => navigate(href)}>
      <IconBack />
      <span class="back-link-label">{label}</span>
    </button>
  );
}
