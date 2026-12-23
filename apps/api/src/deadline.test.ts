import { afterEach, describe, expect, it, vi } from "vitest";

import { DeadlineExceeded, withDeadline } from "./deadline.js";

// Fake timers only: no test sleeps or reads the real clock.
describe("withDeadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers the work's value and leaves no timer behind when the work settles in time", async () => {
    vi.useFakeTimers();
    await expect(withDeadline(20_000, () => Promise.resolve("done"))).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with DeadlineExceeded at the budget, and not before, when the work is still pending", async () => {
    vi.useFakeTimers();
    let outcome = "pending";
    const answer = withDeadline(20_000, () => new Promise<string>(() => undefined)).then(
      () => {
        outcome = "resolved";
      },
      (error: unknown) => {
        outcome = error instanceof DeadlineExceeded ? "deadline" : "other";
      },
    );
    await vi.advanceTimersByTimeAsync(19_999);
    expect(outcome).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await answer;
    expect(outcome).toBe("deadline");
  });

  it("passes the work's own rejection through unchanged", async () => {
    vi.useFakeTimers();
    const failure = new Error("store_failed");
    await expect(withDeadline(20_000, () => Promise.reject(failure))).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });
});
