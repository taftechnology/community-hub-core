import { describe, expect, it } from "vitest";

import { createLimiter } from "./limits.js";

const MINUTE = 60_000;

describe("email-code limiter", () => {
  it("allows four starts in an hour and throws before the fifth", () => {
    let now = 0;
    const limiter = createLimiter(() => now);
    for (let i = 0; i < 4; i += 1) {
      limiter.recordStart("a-synthetic-address");
      now += MINUTE;
    }
    expect(() => {
      limiter.recordStart("a-synthetic-address");
    }).toThrow(/limit/);
  });

  it("counts each address on its own", () => {
    const limiter = createLimiter(() => 0);
    for (let i = 0; i < 4; i += 1) {
      limiter.recordStart("first");
    }
    expect(() => {
      limiter.recordStart("second");
    }).not.toThrow();
  });

  it("lets a start through 61 minutes after the first", () => {
    let now = 0;
    const limiter = createLimiter(() => now);
    for (let i = 0; i < 4; i += 1) {
      limiter.recordStart("x");
    }
    now = 61 * MINUTE;
    expect(() => {
      limiter.recordStart("x");
    }).not.toThrow();
  });

  it("names no address when it throws", () => {
    const limiter = createLimiter(() => 0);
    for (let i = 0; i < 4; i += 1) {
      limiter.recordStart("secret-looking-address");
    }
    try {
      limiter.recordStart("secret-looking-address");
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-looking-address");
    }
  });
});
