import { describe, expect, it } from "vitest";

import { addressFor, identityFor } from "../src/journey.js";
import { MAX_STARTS_PER_HOUR } from "../src/limits.js";
import { JOURNEYS } from "./index.js";

describe("the registered journeys", () => {
  it("are in the spec's order, with unique names", () => {
    expect(JOURNEYS.map((journey) => journey.name)).toEqual([
      "auth-owner",
      "auth-invite-passkey",
      "auth-backup",
    ]);
    expect(JOURNEYS.map((journey) => journey.order)).toEqual([1, 2, 3]);
    expect(new Set(JOURNEYS.map((journey) => journey.name)).size).toBe(JOURNEYS.length);
  });

  it("share no identity, and keep every email-code budget within the hourly limit", () => {
    expect(new Set(JOURNEYS.map((journey) => journey.identity)).size).toBe(JOURNEYS.length);
    for (const journey of JOURNEYS) {
      expect(journey.emailCodeBudget).toBeGreaterThanOrEqual(1);
      expect(journey.emailCodeBudget).toBeLessThanOrEqual(MAX_STARTS_PER_HOUR);
    }
    expect(JOURNEYS.find((journey) => journey.name === "auth-owner")?.emailCodeBudget).toBe(1);
    expect(
      JOURNEYS.find((journey) => journey.name === "auth-invite-passkey")?.emailCodeBudget,
    ).toBe(3);
  });

  it("give a retry a new identity and so a new address", () => {
    for (const journey of JOURNEYS) {
      const first = addressFor(journey, "abcdefgh", "inbox.staging.example.invalid", 1);
      const retry = addressFor(journey, "abcdefgh", "inbox.staging.example.invalid", 2);
      expect(retry).not.toBe(first);
      expect(identityFor(journey, "abcdefgh", 2)).not.toBe(identityFor(journey, "abcdefgh", 1));
    }
  });

  it("use staff for the sign-in invitees and the owner for the first journey", () => {
    expect(JOURNEYS[0]?.role).toBe("owner");
    expect(JOURNEYS.slice(1).every((journey) => journey.role === "staff")).toBe(true);
  });

  it("declare only fixed path patterns, never a hostname", () => {
    for (const journey of JOURNEYS) {
      for (const entry of [...journey.allow.console, ...journey.allow.requests]) {
        expect(entry.startsWith("/")).toBe(true);
        expect(entry.startsWith("//")).toBe(false);
        expect(entry).not.toContain("://");
      }
    }
  });

  it("keep every time limit under the 15-minute access token", () => {
    for (const journey of JOURNEYS) {
      expect(journey.timeLimitMs).toBeLessThanOrEqual(14 * 60 * 1000);
    }
  });
});
