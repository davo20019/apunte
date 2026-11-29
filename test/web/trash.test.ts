import { describe, expect, it } from "vitest";
import { daysLeft } from "../../src/web/trash.js";

const DAY = 24 * 60 * 60 * 1000;

describe("daysLeft", () => {
  const deleted = new Date(2027, 2, 1, 15, 30).getTime();

  it("counts calendar days to the day the note is erased", () => {
    expect(daysLeft(deleted, deleted)).toBe("30 days left");
    expect(daysLeft(deleted, deleted + 1000)).toBe("30 days left");
    expect(daysLeft(deleted, new Date(2027, 2, 2, 0, 5).getTime())).toBe("29 days left");
    expect(daysLeft(deleted, deleted + 28 * DAY)).toBe("2 days left");
    expect(daysLeft(deleted, deleted + 29 * DAY)).toBe("1 day left");
  });

  it("says Today on the last day, and after", () => {
    expect(daysLeft(deleted, deleted + 30 * DAY - 1000)).toBe("Today");
    expect(daysLeft(deleted, new Date(2027, 2, 31, 0, 1).getTime())).toBe("Today");
    expect(daysLeft(deleted, deleted + 31 * DAY)).toBe("Today");
  });

  it("deleted just before midnight still has 30 days", () => {
    const late = new Date(2027, 5, 10, 23, 59).getTime();
    expect(daysLeft(late, late)).toBe("30 days left");
    expect(daysLeft(late, late + 2 * 60 * 1000)).toBe("29 days left");
  });
});
