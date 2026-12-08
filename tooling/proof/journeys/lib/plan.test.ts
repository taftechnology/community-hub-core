import { describe, expect, it } from "vitest";

import { describeError } from "../../src/out.js";
import { fakeContext } from "./fake-context.js";
import { fakePage } from "./fake-page.js";
import {
  PlanNotAssigned,
  SubscriptionNotActive,
  waitForActiveSubscription,
  waitForPlan,
} from "./plan.js";

/** A clock that moves 20 seconds each time it is read, so a wait ends without sleeping. */
function steppedClock() {
  let at = 0;
  return () => {
    at += 20_000;
    return at;
  };
}

const NAV_FAMILY = 'css(nav) > text("Family Records",exact)';
const NAV_ENGAGEMENT = 'css(nav) > text("Engagement",exact) > first';
const NAV_MASS = 'css(nav) > text("Mass Times",exact)';

describe("waitForPlan", () => {
  it("returns at once, with no reload, when the nav already shows the item", async () => {
    const { page, log } = fakePage();
    await waitForPlan(page, fakeContext(), { label: "Family Records" });
    expect(log).toEqual([`waitFor ${NAV_FAMILY} > first`]);
  });

  it("opens the group to find an item under it, and needs no click when the item is already in the nav", async () => {
    const { page, log } = fakePage();
    await waitForPlan(page, fakeContext(), { group: "Engagement", label: "Mass Times" });
    expect(log).toEqual([`waitFor ${NAV_ENGAGEMENT}`]);
  });

  it("clicks the group once when its item is not yet in the nav, then looks for the item", async () => {
    const { page, log } = fakePage({ counts: { [NAV_MASS]: 0 } });
    await waitForPlan(page, fakeContext(), { group: "Engagement", label: "Mass Times" });
    expect(log).toEqual([
      `waitFor ${NAV_ENGAGEMENT}`,
      `click ${NAV_ENGAGEMENT}`,
      `waitFor ${NAV_MASS} > first`,
    ]);
  });

  it("reloads the admin root and waits for the community again, round after round, then fails with the named reason", async () => {
    const { page, log } = fakePage({ rejectWaitFor: (target) => target.startsWith("css(nav)") });
    const ctx = fakeContext();
    const error = await waitForPlan(
      page,
      ctx,
      { label: "Family Records" },
      { timeoutMs: 60_000, now: steppedClock() },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlanNotAssigned);
    expect((error as Error).message).toBe("plan not assigned after checkout");
    expect(log.filter((entry) => entry === "goto").length).toBeGreaterThanOrEqual(2);
    expect(
      log.filter((entry) => entry === 'waitFor role(navigation,"Admin",exact) > role(link) > first')
        .length,
    ).toBeGreaterThanOrEqual(2);
    expect(describeError(error, "people-family")).toBe(
      "PlanNotAssigned at people-family: plan not assigned after checkout",
    );
  });

  it("succeeds on a later round when the item appears after a reload", async () => {
    let seen = 0;
    const { page, log } = fakePage({
      rejectWaitFor: (target) => target.startsWith("css(nav)") && (seen += 1) <= 2,
    });
    await waitForPlan(
      page,
      fakeContext(),
      { label: "Family Records" },
      { timeoutMs: 600_000, now: steppedClock() },
    );
    expect(log.filter((entry) => entry === "goto")).toHaveLength(2);
  });
});

describe("waitForActiveSubscription", () => {
  it("opens General Settings and returns when the state shows Active", async () => {
    const { page, log } = fakePage();
    await waitForActiveSubscription(page, fakeContext());
    expect(log.some((entry) => entry.includes('text("Active",exact)'))).toBe(true);
    expect(log).not.toContain("goto");
  });

  it("fails with the named reason when it never shows Active", async () => {
    const { page } = fakePage({ rejectWaitFor: (target) => target.includes('text("Active"') });
    const error = await waitForActiveSubscription(page, fakeContext(), {
      timeoutMs: 60_000,
      now: steppedClock(),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SubscriptionNotActive);
    expect((error as Error).message).toBe("subscription not active after checkout");
  });
});
