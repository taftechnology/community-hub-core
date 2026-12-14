import { describe, expect, it } from "vitest";

import {
  campaignStatus,
  slugFromTitle,
  takesGifts,
  todayInZone,
  uniqueSlug,
  validateCampaign,
  validatePresets,
  validateSplits,
  validateTitle,
  type CampaignInput,
} from "./campaign.js";
import { GivingError } from "./error.js";

const base: CampaignInput = {
  title: "Roof appeal",
  description: "Help us fix the roof.",
  status: "active",
  goalCents: 500_000,
  startDate: null,
  endDate: null,
  presetAmountsCents: [2500, 5000],
  allowRecurring: false,
  showGoal: true,
  showRaised: true,
  splits: [],
};

function refused(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GivingError);
    expect((error as GivingError).code).toBe("invalid_input");
    return;
  }
  throw new Error("expected invalid_input");
}

describe("campaign title", () => {
  it("accepts 1 to 120 characters and trims", () => {
    expect(validateTitle("  Roof appeal  ")).toBe("Roof appeal");
    expect(validateTitle("a".repeat(120))).toHaveLength(120);
  });

  it("refuses an empty or a 121-character title", () => {
    refused(() => validateTitle("   "));
    refused(() => validateTitle("a".repeat(121)));
  });

  it("counts code points, not UTF-16 units", () => {
    expect(validateTitle("\u{1F600}".repeat(120))).toBeTruthy();
    refused(() => validateTitle("\u{1F600}".repeat(121)));
  });

  it("refuses an at sign, a web address and a run of seven digits (it goes to Stripe)", () => {
    refused(() => validateTitle("Write to office@example.org"));
    refused(() => validateTitle("See https://example.org/give"));
    refused(() => validateTitle("Call 0412345"));
    expect(validateTitle("Appeal 123456")).toBe("Appeal 123456");
  });
});

describe("campaign presets", () => {
  it("accepts none, or up to eight unique amounts from A$1 to A$100,000, in order", () => {
    expect(validatePresets(undefined)).toEqual([]);
    expect(validatePresets([5000, 100, 10_000_000, 2500])).toEqual([5000, 100, 10_000_000, 2500]);
  });

  it("refuses nine, a duplicate, below A$1, above A$100,000 and a fraction of a cent", () => {
    refused(() => validatePresets([100, 200, 300, 400, 500, 600, 700, 800, 900]));
    refused(() => validatePresets([500, 500]));
    refused(() => validatePresets([99]));
    refused(() => validatePresets([10_000_001]));
    refused(() => validatePresets([100.5]));
    refused(() => validatePresets(["$25"]));
  });
});

describe("campaign splits", () => {
  it("accepts up to eight named splits", () => {
    expect(validateSplits([{ name: "Roof", description: "Tiles" }])).toEqual([
      { name: "Roof", description: "Tiles", iconFileId: null },
    ]);
  });

  it("refuses a ninth, a long name, a long description and a repeated name", () => {
    refused(() => validateSplits(Array.from({ length: 9 }, (_, i) => ({ name: `S${i}` }))));
    refused(() => validateSplits([{ name: "n".repeat(61) }]));
    refused(() => validateSplits([{ name: "ok", description: "d".repeat(201) }]));
    refused(() => validateSplits([{ name: "Same" }, { name: "Same" }]));
    refused(() => validateSplits([{ name: "ok", iconFileId: "not-a-uuid" }]));
  });
});

describe("campaign as a whole", () => {
  it("accepts the base campaign", () => {
    expect(validateCampaign(base).title).toBe("Roof appeal");
  });

  it("refuses an end date before the start date", () => {
    refused(() => validateCampaign({ ...base, startDate: "2026-12-10", endDate: "2026-12-09" }));
    expect(
      validateCampaign({ ...base, startDate: "2026-12-10", endDate: "2026-12-10" }).endDate,
    ).toBe("2026-12-10");
  });

  it("refuses a goal outside A$1 to A$10,000,000 and an impossible date", () => {
    refused(() => validateCampaign({ ...base, goalCents: 99 }));
    refused(() => validateCampaign({ ...base, goalCents: 1_000_000_001 }));
    refused(() => validateCampaign({ ...base, startDate: "2026-02-30" }));
  });

  it("refuses an empty description and a description over 10,000 characters", () => {
    refused(() => validateCampaign({ ...base, description: " " }));
    refused(() => validateCampaign({ ...base, description: "d".repeat(10_001) }));
  });
});

describe("slug", () => {
  it("is built from the title", () => {
    expect(slugFromTitle("Roof Appeal 2026!")).toBe("roof-appeal-2026");
    expect(slugFromTitle("Café & Hall")).toBe("cafe-hall");
    expect(slugFromTitle("!!!")).toBe("campaign");
  });

  it("is unique within a community", () => {
    expect(uniqueSlug("roof", new Set())).toBe("roof");
    expect(uniqueSlug("roof", new Set(["roof"]))).toBe("roof-2");
    expect(uniqueSlug("roof", new Set(["roof", "roof-2", "roof-3"]))).toBe("roof-4");
  });

  it("stays within 120 characters when it takes a suffix", () => {
    const long = "a".repeat(120);
    const next = uniqueSlug(long, new Set([long]));
    expect(next.length).toBeLessThanOrEqual(120);
    expect(next.endsWith("-2")).toBe(true);
  });
});

describe("computed status", () => {
  const today = "2026-12-14";
  const row = { status: "active" as const, goalCents: 1000, endDate: null as string | null };

  it("is Active by default", () => {
    expect(campaignStatus(row, 0, today)).toBe("active");
  });

  it("is Ended once the end date has passed, and not on the end date", () => {
    expect(campaignStatus({ ...row, endDate: "2026-12-13" }, 0, today)).toBe("ended");
    expect(campaignStatus({ ...row, endDate: "2026-12-14" }, 0, today)).toBe("active");
  });

  it("is Completed when the goal is met, and Ended wins over Completed", () => {
    expect(campaignStatus(row, 1000, today)).toBe("completed");
    expect(campaignStatus(row, 999, today)).toBe("active");
    expect(campaignStatus({ ...row, endDate: "2026-12-01" }, 5000, today)).toBe("ended");
  });

  it("is Inactive when switched off, unless it has ended or completed", () => {
    expect(campaignStatus({ ...row, status: "inactive" }, 0, today)).toBe("inactive");
    expect(campaignStatus({ ...row, status: "inactive" }, 1000, today)).toBe("completed");
    expect(campaignStatus({ ...row, goalCents: null }, 99_999, today)).toBe("active");
  });

  it("takes gifts only when Active, started and not ended; Completed still takes them", () => {
    const gate = { ...row, startDate: null as string | null };
    expect(takesGifts(gate, today)).toBe(true);
    expect(takesGifts({ ...gate, status: "inactive" }, today)).toBe(false);
    expect(takesGifts({ ...gate, startDate: "2026-12-15" }, today)).toBe(false);
    expect(takesGifts({ ...gate, endDate: "2026-12-13" }, today)).toBe(false);
    expect(takesGifts({ ...gate, endDate: "2026-12-14" }, today)).toBe(true);
  });

  it("reads today in Sydney", () => {
    expect(todayInZone(new Date("2026-12-13T14:30:00Z"), "Australia/Sydney")).toBe("2026-12-14");
  });
});
