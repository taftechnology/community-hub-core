import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRetentionTimer } from "./retention-timer.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("the retention timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function fake(run: (stopping: () => boolean) => Promise<void> = async () => {}) {
    const state = { passes: 0, running: 0, most: 0, logged: [] as unknown[] };
    const timer = startRetentionTimer({
      async pass(stopping) {
        state.passes += 1;
        state.running += 1;
        state.most = Math.max(state.most, state.running);
        try {
          await run(stopping);
        } finally {
          state.running -= 1;
        }
      },
      log: (message, fields) => state.logged.push({ message, ...fields }),
    });
    return { state, timer };
  }

  it("runs its first pass after five minutes, then one an hour", async () => {
    const { state, timer } = fake();
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(state.passes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.passes).toBe(1);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(state.passes).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.passes).toBe(2);
    await timer.stop();
  });

  it("never runs two passes at once", async () => {
    const { state, timer } = fake(() => new Promise((resolve) => setTimeout(resolve, 3 * HOUR)));
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(state.most).toBe(1);
    expect(state.passes).toBeGreaterThan(1);
    void timer.stop();
  });

  it("tells the pass in hand to stop, and resolves when it has ended", async () => {
    let finish = () => {};
    let asked: (() => boolean) | undefined;
    const { state, timer } = fake((stopping) => {
      asked = stopping;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(asked!()).toBe(false);
    let stopped = false;
    const stopping = timer.stop().then(() => {
      stopped = true;
    });
    expect(asked!()).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(state.passes).toBe(1);
  });

  it("logs a failed pass by class only, and goes on", async () => {
    const { state, timer } = fake(async () => {
      throw new TypeError("someone@mail.example.test");
    });
    await vi.advanceTimersByTimeAsync(5 * MINUTE + HOUR);
    expect(state.passes).toBe(2);
    expect(state.logged).toEqual([
      { message: "retention_pass_failed", errorClass: "TypeError" },
      { message: "retention_pass_failed", errorClass: "TypeError" },
    ]);
    await timer.stop();
  });
});
