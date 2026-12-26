import { describe, expect, it } from "vitest";

import { JOURNEYS } from "../journeys/index.js";
import { createJourneyContext } from "./journey.js";
import { createLimiter, waitForEmailStarts } from "./limits.js";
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
    // The owner journeys, and the journeys that sign the owner in as well as their own user.
    for (const journey of JOURNEYS) {
      const starts =
        journey.role === "owner" ? journey.emailCodeBudget : (journey.ownerStarts ?? 0);
      const ctx = createJourneyContext(base, journey, base.ownerEmail);
      for (let i = 0; i < starts; i += 1) {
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

describe("limiter state and the wait for a free start", () => {
  it("snapshots the starts and loads them back", () => {
    let now = 5_000_000;
    const limiter = createLimiter(() => now);
    limiter.recordStart("a");
    now += 1000;
    limiter.recordStart("a");
    const snapshot = limiter.snapshot();
    expect(snapshot).toEqual({ a: [5_000_000, 5_001_000] });
    const other = createLimiter(() => now);
    other.load(snapshot);
    expect(other.snapshot()).toEqual(snapshot);
  });

  it("says how long until an address has room for what a journey needs", () => {
    let now = 0;
    const limiter = createLimiter(() => now);
    for (let i = 0; i < 4; i += 1) {
      limiter.recordStart("a");
      now += MINUTE;
    }
    // Starts at 0, 1, 2, 3 minutes; now is minute 4. One free start comes when minute 0 ages out.
    expect(limiter.msUntilFree("a", 1)).toBe(56 * MINUTE);
    expect(limiter.msUntilFree("a", 2)).toBe(57 * MINUTE);
    expect(limiter.msUntilFree("b", 3)).toBe(0);
  });

  it("waits, prints the wait without the address, and then goes on", async () => {
    let now = 0;
    const limiter = createLimiter(() => now);
    for (let i = 0; i < 4; i += 1) {
      limiter.recordStart("someone@example.invalid");
    }
    const lines: string[] = [];
    const slept: number[] = [];
    await waitForEmailStarts({
      limiter,
      needs: [{ address: "someone@example.invalid", starts: 1 }],
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
      log: (line) => void lines.push(line),
    });
    expect(slept).toEqual([60 * MINUTE]);
    expect(lines).toEqual(["email-code limit: waiting 60 min for a free start"]);
    expect(() => {
      limiter.recordStart("someone@example.invalid");
    }).not.toThrow();
  });

  it("does not wait when there is room", async () => {
    const limiter = createLimiter(() => 0);
    const slept: number[] = [];
    await waitForEmailStarts({
      limiter,
      needs: [{ address: "a", starts: 1 }],
      sleep: async (ms) => void slept.push(ms),
      log: () => undefined,
    });
    expect(slept).toEqual([]);
  });
});
