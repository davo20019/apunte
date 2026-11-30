import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dismissToast,
  pauseToast,
  runToastAction,
  showToast,
  TOAST_MS,
  toast,
} from "../../src/web/toast.js";

describe("toast", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    dismissToast();
    vi.useRealTimers();
  });

  it("goes away on its own after a few seconds", () => {
    showToast("Moved to Recently deleted");
    expect(toast.value?.text).toBe("Moved to Recently deleted");
    vi.advanceTimersByTime(TOAST_MS - 1);
    expect(toast.value).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(toast.value).toBeNull();
  });

  it("a new message takes the place of the last, with its own full time", () => {
    showToast("first");
    vi.advanceTimersByTime(TOAST_MS - 100);
    showToast("second");
    vi.advanceTimersByTime(200);
    expect(toast.value?.text).toBe("second");
    vi.advanceTimersByTime(TOAST_MS);
    expect(toast.value).toBeNull();
  });

  it("runs its action once and closes", () => {
    const run = vi.fn();
    showToast("Moved to Recently deleted", { label: "Undo", run });
    runToastAction();
    runToastAction();
    expect(run).toHaveBeenCalledTimes(1);
    expect(toast.value).toBeNull();
  });

  it("stays while paused, then gets the full time again", () => {
    showToast("hold");
    pauseToast(true);
    vi.advanceTimersByTime(TOAST_MS * 3);
    expect(toast.value?.text).toBe("hold");
    pauseToast(false);
    vi.advanceTimersByTime(TOAST_MS - 1);
    expect(toast.value).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(toast.value).toBeNull();
  });

  it("forgets a pause when its message goes, so the next one still times out", () => {
    showToast("hovered");
    pauseToast(true);
    dismissToast();
    showToast("next");
    vi.advanceTimersByTime(TOAST_MS);
    expect(toast.value).toBeNull();
  });
});
