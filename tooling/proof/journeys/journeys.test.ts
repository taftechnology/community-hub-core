import { describe, expect, it } from "vitest";

import { addressFor, identityFor } from "../src/journey.js";
import { MAX_STARTS_PER_HOUR } from "../src/limits.js";
import { allowRule } from "../src/screens.js";
import { JOURNEYS } from "./index.js";

describe("the registered journeys", () => {
  it("are in the spec's order, with unique names", () => {
    expect(JOURNEYS.map((journey) => journey.name)).toEqual([
      "auth-owner",
      "auth-invite-passkey",
      "auth-backup",
      "people-contacts",
      "people-family",
      "engagement-mass-times",
      "billing",
      "billing-readonly",
      "billing-checkout",
    ]);
    expect(JOURNEYS.map((journey) => journey.order)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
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
    expect(JOURNEYS.slice(1, 3).every((journey) => journey.role === "staff")).toBe(true);
  });

  const byName = (name: string) => JOURNEYS.find((journey) => journey.name === name);

  it("give the people and Mass Times journeys a Community Admin, who alone holds their permissions", () => {
    // Family Records: only a guardian or the Community Admin may view a minor (ADR 0017). All
    // Contacts add and delete, and Mass Times, need permissions that Staff does not hold.
    for (const name of ["people-contacts", "people-family", "engagement-mass-times"]) {
      expect(byName(name)?.role).toBe("community_admin");
    }
  });

  it("run the billing journeys as the owner, because invites and accepts are refused when read-only", () => {
    for (const name of ["billing", "billing-readonly", "billing-checkout"]) {
      expect(byName(name)?.role).toBe("owner");
    }
  });

  it("make only the two billing journeys that change or need billing state opt-in", () => {
    expect(JOURNEYS.filter((journey) => journey.optIn === true).map((j) => j.name)).toEqual([
      "billing-readonly",
      "billing-checkout",
    ]);
  });

  it("keep the owner within four email-code starts across the whole run", () => {
    const ownerStarts = JOURNEYS.filter((journey) => journey.role === "owner").reduce(
      (total, journey) => total + journey.emailCodeBudget,
      0,
    );
    expect(ownerStarts).toBeLessThanOrEqual(MAX_STARTS_PER_HOUR);
  });

  it("give each invitee journey one email-code start, because it signs in once", () => {
    for (const name of ["people-contacts", "people-family", "engagement-mass-times"]) {
      expect(byName(name)?.emailCodeBudget).toBe(1);
    }
  });

  it("declare only fixed path patterns, never a hostname", () => {
    for (const journey of JOURNEYS) {
      for (const entry of [...journey.allow.console, ...journey.allow.requests]) {
        const path = allowRule(entry).path;
        expect(path.startsWith("/")).toBe(true);
        expect(path.startsWith("//")).toBe(false);
        expect(path).not.toContain("://");
      }
    }
  });

  it("allow only the sign-out document's 403 and its console error, and the one View 403, by status and method", () => {
    for (const name of ["auth-invite-passkey", "auth-backup"]) {
      const allow = JOURNEYS.find((journey) => journey.name === name)?.allow;
      expect(allow?.requests).toEqual([
        { path: "/sign-in", status: 403, method: "GET", resourceType: "document" },
      ]);
      expect(allow?.console).toEqual([{ path: "/sign-in", status: 403 }]);
    }
    const family = JOURNEYS.find((journey) => journey.name === "people-family")?.allow;
    expect(family?.requests).toEqual([
      { path: "/v1/people/minors/view", status: 403, method: "POST" },
    ]);
    expect(family?.console).toEqual([{ path: "/v1/people/minors/view", status: 403 }]);
    // No other journey allows anything.
    for (const journey of JOURNEYS) {
      if (!["auth-invite-passkey", "auth-backup", "people-family"].includes(journey.name)) {
        expect(journey.allow).toEqual({ console: [], requests: [] });
      }
    }
  });

  it("keep every time limit under the 15-minute access token", () => {
    for (const journey of JOURNEYS) {
      expect(journey.timeLimitMs).toBeLessThanOrEqual(14 * 60 * 1000);
    }
  });
});
