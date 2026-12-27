import { describe, expect, it } from "vitest";

import { createTotpSource, totpAt } from "./totp.js";

// RFC 6238 appendix B, SHA-1. The shared secret is the ASCII string 12345678901234567890.
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("totpAt", () => {
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("matches the RFC 6238 vector at %i seconds", (seconds, code) => {
    expect(totpAt(RFC_SECRET, seconds * 1000)).toBe(code);
  });

  it("accepts a secret typed in groups of four, in lower case", () => {
    expect(totpAt("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 59_000)).toBe("287082");
  });

  it("refuses a character outside base32", () => {
    expect(() => totpAt("not base32 1!", 0)).toThrow();
  });
});

describe("totp source", () => {
  function fakeClock(start: number) {
    const clock = { now: start, slept: 0 };
    return {
      clock,
      source: createTotpSource({
        now: () => clock.now,
        sleep: (ms) => {
          clock.now += ms;
          clock.slept += ms;
          return Promise.resolve();
        },
      }),
    };
  }

  it("returns the code for the current step at first use", async () => {
    const { source, clock } = fakeClock(59_000);
    expect(await source.next("owner", RFC_SECRET)).toBe("287082");
    expect(clock.slept).toBe(0);
  });

  it("waits for the next step instead of reusing one for the same identity", async () => {
    const { source, clock } = fakeClock(59_000);
    const first = await source.next("owner", RFC_SECRET);
    const second = await source.next("owner", RFC_SECRET);
    expect(second).not.toBe(first);
    expect(second).toBe(totpAt(RFC_SECRET, 60_000));
    expect(clock.slept).toBeGreaterThan(0);
    expect(Math.floor(clock.now / 30_000)).toBe(2);
  });

  it("waits again when the clock wakes it just before the next step", async () => {
    const clock = { now: 59_000, sleeps: 0 };
    const source = createTotpSource({
      now: () => clock.now,
      // The first sleep ends 1 ms early, as a timer may.
      sleep: (ms) => {
        clock.sleeps += 1;
        clock.now += clock.sleeps === 1 ? ms - 1 : ms;
        return Promise.resolve();
      },
    });
    const first = await source.next("owner", RFC_SECRET);
    const second = await source.next("owner", RFC_SECRET);
    expect(second).not.toBe(first);
    expect(second).toBe(totpAt(RFC_SECRET, 60_000));
  });

  it("does not make a different identity wait", async () => {
    const { source, clock } = fakeClock(59_000);
    await source.next("owner", RFC_SECRET);
    await source.next("other", RFC_SECRET);
    expect(clock.slept).toBe(0);
  });

  it("on a resume, takes a first use to follow a use in the step that was running at load", async () => {
    const clock = { now: 59_000, slept: 0 };
    const source = createTotpSource(
      {
        now: () => clock.now,
        sleep: (ms) => {
          clock.now += ms;
          clock.slept += ms;
          return Promise.resolve();
        },
      },
      { assumeUsedAt: 59_000 },
    );
    expect(await source.next("owner", RFC_SECRET)).toBe(totpAt(RFC_SECRET, 60_000));
    expect(clock.slept).toBeGreaterThan(0);
    // The step after the assumed one is free for any identity.
    const slept = clock.slept;
    expect(await source.next("other", RFC_SECRET)).toBe(totpAt(RFC_SECRET, 60_000));
    expect(clock.slept).toBe(slept);
  });
});
