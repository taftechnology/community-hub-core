import { describe, expect, it } from "vitest";

import { addressFor, identityFor } from "../src/journey.js";
import { MAX_STARTS_PER_HOUR } from "../src/limits.js";
import { allowRule } from "../src/screens.js";
import { JOURNEYS } from "./index.js";

describe("the registered journeys", () => {
  it("are in run order, with unique names", () => {
    expect(JOURNEYS.map((journey) => journey.name)).toEqual([
      "auth-owner",
      "auth-invite-passkey",
      "auth-backup",
      "billing",
      "billing-readonly",
      "billing-checkout",
      "people-contacts",
      "people-family",
      "engagement-mass-times",
    ]);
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

  it("give each journey its own identity and so its own address", () => {
    const domain = "inbox.staging.example.invalid";
    const addresses = JOURNEYS.map((journey) => addressFor(journey, "abcdefgh", domain));
    expect(new Set(addresses).size).toBe(JOURNEYS.length);
    for (const journey of JOURNEYS) {
      expect(addressFor(journey, "abcdefgh", domain)).toBe(
        `${identityFor(journey, "abcdefgh")}@${domain}`,
      );
    }
  });

  it("use staff for the sign-in invitees and the owner for the first journey", () => {
    expect(JOURNEYS[0]?.role).toBe("owner");
    expect(JOURNEYS.slice(1, 3).every((journey) => journey.role === "staff")).toBe(true);
  });

  it("order the journeys by their order number, starting at 1 with no gaps", () => {
    expect(JOURNEYS.map((journey) => journey.order)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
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

  it("run every journey by default: none is opt-in", () => {
    expect(JOURNEYS.every((journey) => !("optIn" in journey))).toBe(true);
  });

  it("run the billing chain before the People and Mass Times journeys, which need billing-checkout", () => {
    const names = JOURNEYS.map((journey) => journey.name);
    const checkout = names.indexOf("billing-checkout");
    expect(names.indexOf("billing")).toBeLessThan(names.indexOf("billing-readonly"));
    expect(names.indexOf("billing-readonly")).toBeLessThan(checkout);
    for (const name of ["people-contacts", "people-family", "engagement-mass-times"]) {
      expect(names.indexOf(name)).toBeGreaterThan(checkout);
      expect(byName(name)?.needs).toBe("billing-checkout");
    }
    expect(byName("billing-checkout")?.needs).toBeUndefined();
  });

  it("ask for the self-serve step before the first billing journey, and only on the billing journeys", () => {
    const flagged = JOURNEYS.filter((journey) => journey.needsSelfServe === true).map(
      (journey) => journey.name,
    );
    expect(flagged).toEqual(["billing", "billing-readonly", "billing-checkout"]);
    // Invitations and acceptances are writes, so the steps before the first flagged journey must
    // all run while the organisation can still write.
    expect(JOURNEYS[3]?.name).toBe("billing");
  });

  it("keep the owner at exactly the four email-code starts the server allows in an hour", () => {
    const owner = JOURNEYS.filter((journey) => journey.role === "owner");
    expect(owner.map((journey) => [journey.name, journey.emailCodeBudget])).toEqual([
      ["auth-owner", 1],
      ["billing", 1],
      ["billing-readonly", 1],
      ["billing-checkout", 1],
    ]);
    expect(owner.reduce((total, journey) => total + journey.emailCodeBudget, 0)).toBe(
      MAX_STARTS_PER_HOUR,
    );
    // Every other journey signs in as its own invitee address, never as the owner.
    for (const journey of JOURNEYS.filter((j) => j.role !== "owner")) {
      expect(journey.role).not.toBe("owner");
    }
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
    // Stripe's own Checkout page may fail to load its logo. Nothing else is allowed there.
    const checkout = JOURNEYS.find((journey) => journey.name === "billing-checkout")?.allow;
    expect(checkout?.requests).toEqual([
      { path: "/logo.png", status: 0, method: "GET", screen: "/g/pay/:id" },
    ]);
    expect(checkout?.console).toEqual([]);
    // No other journey allows anything.
    for (const journey of JOURNEYS) {
      if (
        !["auth-invite-passkey", "auth-backup", "people-family", "billing-checkout"].includes(
          journey.name,
        )
      ) {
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
