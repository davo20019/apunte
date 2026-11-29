import { TRASH_DAYS } from "../shared/trash.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Calendar days until a deleted note is erased: "30 days left", "1 day left", or "Today". */
export function daysLeft(deletedAt: number, now: number): string {
  const erase = deletedAt + TRASH_DAYS * DAY_MS;
  // Rounded, so a daylight-saving change in between does not cost or add a day.
  const days = Math.round((startOfDay(erase) - startOfDay(now)) / DAY_MS);
  if (days <= 0) return "Today";
  return days === 1 ? "1 day left" : `${days} days left`;
}
