import { describe, expect, it } from "vitest";

import { JOURNEYS } from "../journeys/index.js";
import { createJourneyContext } from "./journey.js";
import { createLimiter } from "./limits.js";
import { SecretStore } from "./secrets.js";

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

describe("the default run's owner", () => {
  it("signs in by email code four times, which is the cap, and a fifth start is refused", () => {
    const limiter = createLimiter(() => 0);
    const base = {
      runId: "abcdefgh",
      zone: "staging.example.invalid",
      adminUrl: "https://admin.staging.example.invalid",
      ownerEmail: "proof-owner-abcdefgh@inbox.staging.example.invalid",
      communitySlug: "proof-0a1b2c3d",
      invitees: [],
      store: new SecretStore(),
      inbox: {} as never,
      totp: {} as never,
      limiter,
      out: {} as never,
    };
    const owner = JOURNEYS.filter((journey) => journey.role === "owner");
    for (const journey of owner) {
      const ctx = createJourneyContext(base, journey, base.ownerEmail);
      for (let i = 0; i < journey.emailCodeBudget; i += 1) {
        expect(() => {
          ctx.startEmailCode();
        }).not.toThrow();
      }
    }
    expect(() => {
      limiter.recordStart(base.ownerEmail);
    }).toThrow(/limit/);
  });
});
