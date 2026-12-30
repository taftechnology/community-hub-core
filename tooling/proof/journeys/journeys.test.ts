import { describe, expect, it } from "vitest";

import { addressFor, identityFor } from "../src/journey.js";
import { MAX_STARTS_PER_HOUR } from "../src/limits.js";
import { RESUME_SELF_CHECK } from "../src/rehearse.js";
import { allowRule } from "../src/screens.js";
import { SecretStore } from "../src/secrets.js";
import { JOURNEYS } from "./index.js";

describe("the registered journeys", () => {
  it("are in run order, with unique names", () => {
    expect(JOURNEYS.map((journey) => journey.name)).toEqual([
      "auth-owner",
      "auth-invite-passkey",
      "auth-backup",
      "auth-reset",
      "billing-readonly",
      "billing-checkout",
      "office",
      "list-email",
      "membership",
      "shop",
      "giving",
      "payments",
      "settings",
      "people-contacts",
      "people-family",
      "people-children",
      "pictures",
      "engagement-mass-times",
      "engagement-public",
      "forms-public",
      "app-member",
    ]);
    expect(new Set(JOURNEYS.map((journey) => journey.name)).size).toBe(JOURNEYS.length);
  });

  /** The journeys that share one staff user, by its identity (the plan's "Shared staff users"). */
  const SHARED: Record<string, readonly string[]> = {
    office: ["office", "membership", "shop", "payments"],
    pictures: ["pictures", "engagement-mass-times", "engagement-public"],
  };

  it("share an identity only as the plan says, and as one role", () => {
    const groups = new Map<string, string[]>();
    for (const journey of JOURNEYS) {
      groups.set(journey.identity, [...(groups.get(journey.identity) ?? []), journey.name]);
    }
    for (const [identity, names] of groups) {
      expect(names, identity).toEqual(SHARED[identity] ?? [names[0]]);
      const roles = new Set(
        JOURNEYS.filter((journey) => journey.identity === identity).map((journey) => journey.role),
      );
      expect(roles.size, identity).toBe(1);
    }
    expect([...groups.keys()]).toEqual(expect.arrayContaining(Object.keys(SHARED)));
  });

  it("keep every email-code budget within the hourly limit", () => {
    for (const journey of JOURNEYS) {
      expect(journey.emailCodeBudget).toBeGreaterThanOrEqual(1);
      expect(journey.emailCodeBudget).toBeLessThanOrEqual(MAX_STARTS_PER_HOUR);
    }
    expect(JOURNEYS.find((journey) => journey.name === "auth-owner")?.emailCodeBudget).toBe(1);
    expect(
      JOURNEYS.find((journey) => journey.name === "auth-invite-passkey")?.emailCodeBudget,
    ).toBe(3);
  });

  it("keep the codes for one shared address within the hourly limit over a full run", () => {
    const run = {
      email: "shared@example.test",
      ownerEmail: "owner@example.test",
      store: new SecretStore(),
    };
    for (const identity of new Set(JOURNEYS.map((journey) => journey.identity))) {
      if (identity.startsWith("owner")) continue;
      // Only the starts for the journey's own address count here: a second person has their own.
      const own = JOURNEYS.filter((journey) => journey.identity === identity)
        .flatMap(
          (journey) =>
            journey.resumeStarts?.(run) ?? [
              { address: run.email, starts: journey.emailCodeBudget },
            ],
        )
        .filter((need) => need.address === run.email)
        .reduce((sum, need) => sum + need.starts, 0);
      expect(own, identity).toBeLessThanOrEqual(MAX_STARTS_PER_HOUR);
    }
  });

  it("keep the resume check within the hourly limit while it still signs a shared user in again", () => {
    const from = JOURNEYS.findIndex((journey) => journey.name === RESUME_SELF_CHECK);
    const resumed = JOURNEYS.slice(from);
    // A full run and then the resume check can both fall inside one hour.
    const starts = new Map<string, number>();
    for (const journey of [...JOURNEYS, ...resumed]) {
      if (journey.identity.startsWith("owner")) continue;
      const email = `${journey.identity}@example.test`;
      const needs = journey.resumeStarts?.({
        email,
        ownerEmail: "owner@example.test",
        store: new SecretStore(),
      }) ?? [{ address: email, starts: journey.emailCodeBudget }];
      for (const need of needs) {
        starts.set(need.address, (starts.get(need.address) ?? 0) + need.starts);
      }
    }
    for (const [address, count] of starts) {
      expect(count, address).toBeLessThanOrEqual(MAX_STARTS_PER_HOUR);
    }
    // One of them has a staff user an earlier journey of the full run made, and is not the last.
    const signsInAgain = resumed.findIndex((journey) =>
      JOURNEYS.slice(0, JOURNEYS.indexOf(journey)).some(
        (earlier) => earlier.identity === journey.identity,
      ),
    );
    expect(from).toBeGreaterThan(-1);
    expect(signsInAgain).toBeGreaterThan(-1);
    expect(resumed.length - 1).toBeGreaterThan(signsInAgain);
  });

  it("give each identity its own address", () => {
    const domain = "inbox.staging.example.invalid";
    const identities = new Set(JOURNEYS.map((journey) => journey.identity));
    const addresses = JOURNEYS.map((journey) => addressFor(journey, "abcdefgh", domain));
    expect(new Set(addresses).size).toBe(identities.size);
    for (const journey of JOURNEYS) {
      expect(addressFor(journey, "abcdefgh", domain)).toBe(
        `${identityFor(journey, "abcdefgh")}@${domain}`,
      );
    }
  });

  it("use staff for the sign-in invitees and the owner for the first journey", () => {
    expect(JOURNEYS[0]?.role).toBe("owner");
    expect(JOURNEYS.slice(1, 3).every((journey) => journey.role === "staff")).toBe(true);
    // Only an owner or an Organisation Admin may reset another person's second step (ADR 0023).
    expect(JOURNEYS[3]?.role).toBe("org_admin");
  });

  it("order the journeys by their order number, starting at 1 with no gaps", () => {
    expect(JOURNEYS.map((journey) => journey.order)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);
  });

  const byName = (name: string) => JOURNEYS.find((journey) => journey.name === name);

  it("give the people and Mass Times journeys a Community Admin, who alone holds their permissions", () => {
    // Family Records: only a guardian or the Community Admin may view a minor (ADR 0017). All
    // Contacts add and delete, and Mass Times, need permissions that Staff does not hold.
    for (const name of [
      "office",
      "list-email",
      "membership",
      "shop",
      "settings",
      "people-contacts",
      "people-family",
      "people-children",
      "pictures",
      "engagement-mass-times",
      "engagement-public",
      "forms-public",
      "app-member",
      "giving",
      "payments",
    ]) {
      expect(byName(name)?.role).toBe("community_admin");
    }
  });

  it("run the billing journeys as the owner, because invites and accepts are refused when read-only", () => {
    for (const name of ["billing-readonly", "billing-checkout"]) {
      expect(byName(name)?.role).toBe("owner");
    }
  });

  it("run every journey by default: none is opt-in", () => {
    expect(JOURNEYS.every((journey) => !("optIn" in journey))).toBe(true);
  });

  it("run the billing chain before the People and Mass Times journeys, which need billing-checkout", () => {
    const names = JOURNEYS.map((journey) => journey.name);
    const checkout = names.indexOf("billing-checkout");
    expect(names.indexOf("billing-readonly")).toBeLessThan(checkout);
    for (const name of [
      "office",
      "list-email",
      "membership",
      "shop",
      "settings",
      "people-contacts",
      "people-family",
      "people-children",
      "pictures",
      "engagement-mass-times",
      "engagement-public",
      "forms-public",
      "app-member",
      "giving",
      "payments",
    ]) {
      expect(names.indexOf(name)).toBeGreaterThan(checkout);
      expect(byName(name)?.needs).toBe("billing-checkout");
    }
    expect(byName("billing-checkout")?.needs).toBeUndefined();
  });

  it("ask for the self-serve step before the first billing journey, and only on the billing journeys", () => {
    const flagged = JOURNEYS.filter((journey) => journey.needsSelfServe === true).map(
      (journey) => journey.name,
    );
    expect(flagged).toEqual(["billing-readonly", "billing-checkout"]);
    // Invitations and acceptances are writes, so the steps before the first flagged journey must
    // all run while the organisation can still write.
    expect(JOURNEYS[4]?.name).toBe("billing-readonly");
  });

  it("keep the owner at exactly the four email-code starts the server allows in an hour", () => {
    const starts = JOURNEYS.flatMap((journey) => {
      const count = journey.role === "owner" ? journey.emailCodeBudget : (journey.ownerStarts ?? 0);
      return count === 0 ? [] : [[journey.name, count] as const];
    });
    expect(starts).toEqual([
      ["auth-owner", 1],
      ["billing-readonly", 1],
      ["billing-checkout", 1],
      ["settings", 1],
    ]);
    expect(starts.reduce((total, [, count]) => total + count, 0)).toBe(MAX_STARTS_PER_HOUR);
  });

  it("give each invitee journey one email-code start, because it signs in once", () => {
    for (const name of [
      "list-email",
      "people-contacts",
      "people-family",
      "engagement-mass-times",
      "engagement-public",
      "pictures",
      "membership",
      "shop",
    ]) {
      expect(byName(name)?.emailCodeBudget).toBe(1);
    }
  });

  it("give two email-code starts to the journeys in which a second person signs in", () => {
    for (const name of ["office", "people-children", "forms-public", "app-member", "giving"]) {
      expect(byName(name)?.emailCodeBudget).toBe(2);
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

  it("allow only the refusals each journey asks for, by status and method", () => {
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
    // Each refusal these journeys set out to see, and nothing beside it.
    const refusals = (paths: readonly string[]) => ({
      console: paths.map((path) => ({ path, status: 403 })),
      requests: paths.map((path) => ({ path, status: 403, method: "POST" })),
    });
    expect(byName("office")?.allow).toEqual({
      console: [
        { path: "/v1/records/documents/add", status: 400 },
        { path: "/v1/volunteers/documents/add", status: 400 },
        { path: "/v1/volunteers/create", status: 409 },
        { path: "/v1/volunteers/status", status: 409 },
      ],
      requests: [
        { path: "/v1/records/documents/add", status: 400, method: "POST" },
        { path: "/v1/volunteers/documents/add", status: 400, method: "POST" },
        { path: "/v1/volunteers/create", status: 409, method: "POST" },
        { path: "/v1/volunteers/status", status: 409, method: "POST" },
      ],
    });
    // The emails of the two daily-held journeys go after the office, whose reminders go to every
    // Community Admin there is by then.
    const order = JOURNEYS.map((journey) => journey.name);
    expect(order.indexOf("office")).toBe(order.indexOf("billing-checkout") + 1);
    // Membership and the shop sit between the list emails and giving, and the shop's refusal of an
    // order is seen before giving connects an account.
    expect(order.slice(order.indexOf("list-email"), order.indexOf("payments") + 1)).toEqual([
      "list-email",
      "membership",
      "shop",
      "giving",
      "payments",
    ]);
    expect(order.indexOf("payments")).toBeLessThan(order.indexOf("settings"));
    expect(byName("people-children")?.allow).toEqual(refusals(["/v1/people/minors/view"]));
    expect(byName("forms-public")?.allow).toEqual(refusals(["/v1/enquiries/child-field/view"]));
    const unconfirmed = ["/v1/engagement/events/create", "/v1/people/life-events/create"].map(
      (path) => ({ path, status: 422 }),
    );
    expect(byName("pictures")?.allow).toEqual({
      console: unconfirmed,
      requests: unconfirmed.map((refusal) => ({ ...refusal, method: "POST" })),
    });
    expect(byName("giving")?.allow).toEqual(
      refusals([
        "/v1/giving/settings/onboarding-link",
        "/v1/giving/recurring/cancel",
        "/v1/giving/donations/refund",
        "/v1/giving/donations/export",
      ]),
    );
    expect(byName("auth-invite-passkey")?.allow).toEqual(refusals(["/v1/invitations/accept"]));
    const reset = [
      { path: "/v1/auth/second-factor/totp/remove", status: 409 },
      { path: "/v1/auth/second-factor/verify", status: 401 },
      { path: "/v1/access/second-factor/reset", status: 403 },
    ];
    expect(byName("auth-reset")?.allow).toEqual({
      console: reset,
      requests: reset.map((refusal) => ({ ...refusal, method: "POST" })),
    });
    // No other journey allows anything.
    const allowing = [
      "auth-invite-passkey",
      "auth-reset",
      "people-family",
      "people-children",
      "office",
      "membership",
      "billing-checkout",
      "settings",
      "pictures",
      "forms-public",
      "giving",
      "membership",
      "payments",
    ];
    for (const journey of JOURNEYS) {
      if (!allowing.includes(journey.name)) {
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
