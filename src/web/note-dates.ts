// The line under a note's top bar: when it was written and last changed.
// Apple Notes hides the creation date behind a tap, a common complaint; we show both when
// they differ, in the person's own locale.

const DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** "Nov 29, 2026" or "today, 6:47 PM". */
export function shortDate(ts: number, now = new Date()): string {
  const d = new Date(ts);
  return sameDay(d, now) ? `today, ${TIME.format(d)}` : DAY.format(d);
}

/** "Created Apr 14, 2016 · Edited Jun 13, 2022", or one of them when both fall on the same day. */
export function noteDates(created: number, updated: number, now = new Date()): string {
  if (sameDay(new Date(created), new Date(updated))) {
    return updated - created > 60_000
      ? `Edited ${shortDate(updated, now)}`
      : `Created ${shortDate(created, now)}`;
  }
  return `Created ${shortDate(created, now)} · Edited ${shortDate(updated, now)}`;
}
