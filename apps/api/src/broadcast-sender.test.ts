import type { BroadcastSender } from "@community-hub/communications";
import { createLogger } from "@community-hub/observability";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startBroadcastTimer } from "./broadcast-sender.js";

// The timer alone, on fake timers: no database and no mail.

const HOUR = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function fake() {
  const state = {
    passes: 0,
    purges: 0,
    running: 0,
    most: 0,
    onPass: (async () => false) as (stopping: () => boolean) => Promise<boolean>,
    onPurge: async (): Promise<number> => 0,
  };
  const sender: BroadcastSender = {
    async pass(stopping = () => false) {
      state.passes += 1;
      state.running += 1;
      state.most = Math.max(state.most, state.running);
      try {
        return await state.onPass(stopping);
      } finally {
        state.running -= 1;
      }
    },
    purge() {
      state.purges += 1;
      return state.onPurge();
    },
  };
  return { state, sender };
}

const nothing = () => {};

describe("the broadcast timer", () => {
  it("starts the next pass at once while there is work, and otherwise after 10 seconds", async () => {
    const { state, sender } = fake();
    state.onPass = async () => state.passes < 3;
    const timer = startBroadcastTimer({ sender, log: nothing });
    await vi.advanceTimersByTimeAsync(10);
    expect(state.passes).toBe(3);
    await vi.advanceTimersByTimeAsync(9_980);
    expect(state.passes).toBe(3);
    await vi.advanceTimersByTimeAsync(20);
    expect(state.passes).toBe(4);
    await timer.stop();
  });

  it("runs one pass at a time", async () => {
    const { state, sender } = fake();
    state.onPass = () => new Promise((resolve) => setTimeout(() => resolve(false), 60_000));
    const timer = startBroadcastTimer({ sender, log: nothing });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(state.most).toBe(1);
    expect(state.passes).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(60_000);
    void timer.stop();
  });

  it("purges when it starts and then once an hour", async () => {
    const { state, sender } = fake();
    const timer = startBroadcastTimer({ sender, log: nothing });
    await vi.advanceTimersByTimeAsync(HOUR - 20_000);
    expect(state.purges).toBe(1);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(state.purges).toBe(2);
    await timer.stop();
  });

  it("logs a failed pass or purge by class only, and goes on", async () => {
    const { state, sender } = fake();
    const address = "someone@mail.example.test";
    state.onPass = async () => {
      throw new TypeError(`could not send to ${address}`);
    };
    state.onPurge = async () => {
      throw new RangeError(address);
    };
    const lines: string[] = [];
    const logger = createLogger({ write: (line) => lines.push(line) });
    const timer = startBroadcastTimer({
      sender,
      log: (message, fields) => logger.info(message, fields),
    });
    await vi.advanceTimersByTimeAsync(20_010);
    expect(state.passes).toBe(3);
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logged.map((line) => [line.message, line.errorClass])).toEqual([
      ["broadcast_purge_failed", "RangeError"],
      ["broadcast_pass_failed", "TypeError"],
      ["broadcast_pass_failed", "TypeError"],
      ["broadcast_pass_failed", "TypeError"],
    ]);
    expect(lines.join("")).not.toContain("example");
    await timer.stop();
  });

  it("stops claiming at once, and resolves when the pass in hand has ended", async () => {
    const { state, sender } = fake();
    let finish = () => {};
    let asked: (() => boolean) | undefined;
    state.onPass = (stopping) => {
      asked = stopping;
      return new Promise((resolve) => {
        finish = () => resolve(true);
      });
    };
    const timer = startBroadcastTimer({ sender, log: nothing });
    await vi.advanceTimersByTimeAsync(1);
    expect(asked?.()).toBe(false);
    let stopped = false;
    void timer.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(asked?.()).toBe(true);
    expect(stopped).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).toBe(true);
    expect(state.passes).toBe(1);
  });

  it("can be stopped before its first pass", async () => {
    const { state, sender } = fake();
    const timer = startBroadcastTimer({ sender, log: nothing });
    await timer.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.passes).toBe(0);
  });
});
