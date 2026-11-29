import { describe, expect, it } from "vitest";
import { noteDates, shortDate } from "../../src/web/note-dates.js";

const now = new Date(2026, 10, 29, 18, 47);

describe("note dates", () => {
  it("shows both dates when they fall on different days", () => {
    const text = noteDates(
      new Date(2016, 3, 14, 14, 10).getTime(),
      new Date(2022, 5, 13, 13, 49).getTime(),
      now,
    );
    expect(text).toMatch(/^Created .*2016 · Edited .*2022$/);
  });

  it("shows one date when written and edited the same day", () => {
    const d = new Date(2020, 4, 1, 10, 35).getTime();
    expect(noteDates(d, d, now)).toMatch(/^Created .*2020$/);
    expect(noteDates(d, d + 5 * 60_000, now)).toMatch(/^Edited .*2020$/);
  });

  it("says today with the time", () => {
    expect(shortDate(new Date(2026, 10, 29, 9, 5).getTime(), now)).toMatch(/^today, /);
  });
});
