import type { GetAccountCommandOutput } from "@aws-sdk/client-sesv2";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSesSendBrake } from "./ses-send-quota.js";

// The brake alone, with a fake client and a fake clock. Nothing here reaches AWS.

const MINUTE = 60_000;

afterEach(() => {
  vi.useRealTimers();
});

function world(sent = 0, limit = 1000) {
  const state = {
    clock: Date.parse("2026-12-23T00:00:00Z"),
    sent,
    limit,
    down: false,
    asked: 0,
    logged: [] as [string, object][],
  };
  const brake = createSesSendBrake({
    client: () => ({
      send: async () => {
        state.asked += 1;
        if (state.down) {
          throw new TypeError("synthetic fault for someone@mail.example.test");
        }
        return {
          SendQuota: { Max24HourSend: state.limit, SentLast24Hours: state.sent },
          $metadata: {},
        } as GetAccountCommandOutput;
      },
    }),
    now: () => new Date(state.clock),
    log: (message, fields) => {
      state.logged.push([message, fields]);
    },
  });
  const later = (ms: number) => {
    state.clock += ms;
  };
  return { state, brake, later };
}

describe("the daily brake", () => {
  it("holds at half of the limit and not below it", async () => {
    expect(await world(499).brake.holds()).toBe(false);
    expect(await world(500).brake.holds()).toBe(true);
    expect(await world(999).brake.holds()).toBe(true);
  });

  it("reads SES at most every 5 minutes", async () => {
    const { state, brake, later } = world(0);
    await brake.holds();
    later(5 * MINUTE - 1);
    await brake.holds();
    await brake.holds();
    expect(state.asked).toBe(1);
    later(1);
    await brake.holds();
    expect(state.asked).toBe(2);
  });

  it("asks once when two callers arrive together", async () => {
    const { state, brake } = world(0);
    expect(await Promise.all([brake.holds(), brake.holds()])).toEqual([false, false]);
    expect(state.asked).toBe(1);
  });

  it("counts its own sends since the reading, so 5 minutes can't pass half", async () => {
    const { brake, state, later } = world(495);
    for (let n = 0; n < 5; n += 1) {
      expect(await brake.holds()).toBe(false);
      brake.sent();
    }
    expect(await brake.holds()).toBe(true);
    // The next reading has them in SES's own count, so they aren't added twice.
    state.sent = 400;
    later(5 * MINUTE);
    expect(await brake.holds()).toBe(false);
  });

  it("lets go once a reading is below half", async () => {
    const { brake, state, later } = world(600);
    expect(await brake.holds()).toBe(true);
    state.sent = 100;
    later(5 * MINUTE);
    expect(await brake.holds()).toBe(false);
  });

  it("holds while SES has never answered", async () => {
    const { brake, state, later } = world(0);
    state.down = true;
    expect(await brake.holds()).toBe(true);
    later(5 * MINUTE);
    expect(await brake.holds()).toBe(true);
    expect(state.asked).toBe(2);
    state.down = false;
    later(5 * MINUTE);
    expect(await brake.holds()).toBe(false);
  });

  it("uses the last reading for 1 hour after SES stops answering, then holds", async () => {
    const { brake, state, later } = world(0);
    expect(await brake.holds()).toBe(false);
    state.down = true;
    later(60 * MINUTE);
    expect(await brake.holds()).toBe(false);
    later(1);
    expect(await brake.holds()).toBe(true);
    state.down = false;
    later(5 * MINUTE);
    expect(await brake.holds()).toBe(false);
  });

  it("still counts its own sends while SES can't be asked", async () => {
    const { brake, state, later } = world(498);
    expect(await brake.holds()).toBe(false);
    state.down = true;
    brake.sent();
    later(5 * MINUTE);
    expect(await brake.holds()).toBe(false);
    brake.sent();
    expect(await brake.holds()).toBe(true);
  });

  it("never holds with no limit, and always holds with a limit of nothing", async () => {
    const unlimited = world(1_000_000, -1);
    expect(await unlimited.brake.holds()).toBe(false);
    expect(await world(0, 0).brake.holds()).toBe(true);
  });

  it("treats an answer without the two numbers as no answer", async () => {
    const brake = createSesSendBrake({
      client: () => ({ send: async () => ({ $metadata: {} }) }),
      now: () => new Date(0),
      log: () => undefined,
    });
    expect(await brake.holds()).toBe(true);
  });

  it("gives up on a call that doesn't answer", async () => {
    vi.useFakeTimers();
    const brake = createSesSendBrake({
      client: () => ({ send: () => new Promise<GetAccountCommandOutput>(() => {}) }),
      now: () => new Date(0),
      log: () => undefined,
    });
    const held = brake.holds();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await held).toBe(true);
  });

  it("logs when it starts and stops holding, once each, by error class only", async () => {
    const { brake, state, later } = world(600);
    await brake.holds();
    await brake.holds();
    state.sent = 0;
    later(5 * MINUTE);
    await brake.holds();
    await brake.holds();
    state.down = true;
    later(61 * MINUTE);
    await brake.holds();
    await brake.holds();
    expect(state.logged).toEqual([
      ["send_brake_on", {}],
      ["send_brake_off", {}],
      ["send_brake_on", { errorClass: "TypeError" }],
    ]);
  });
});
