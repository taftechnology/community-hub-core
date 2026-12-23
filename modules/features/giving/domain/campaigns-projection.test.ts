import { describe, expect, it } from "vitest";

import manifest from "../module.manifest.js";
import {
  PUBLIC_CAMPAIGN_COLUMNS,
  PUBLIC_CAMPAIGN_DERIVED,
  PUBLIC_CAMPAIGN_STRUCTURAL_COLUMNS,
  toPublicCampaigns,
  type CampaignSourceRow,
} from "./campaigns-projection.js";

const TODAY = "2026-12-14";
const AUTHOR = "00000000-0000-4000-8000-0000000000aa";
const ORG = "00000000-0000-4000-8000-0000000000cc";
const COMMUNITY = "00000000-0000-4000-8000-0000000000dd";
const DONOR_NAME = "DONOR-" + "SENTINEL";
const DONOR_EMAIL = "donor-sentinel@" + "example.test";
const CREATED = "2025-01-02T03:04:05.000Z";

let counter = 0;

/** An open campaign by default. Rows also carry every internal field a spread would leak. */
function row(over: Record<string, unknown> = {}): CampaignSourceRow {
  counter += 1;
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`,
    title: `Campaign ${counter}`,
    description: `About ${counter}`,
    slug: `campaign-${counter}`,
    status: "active",
    goal_cents: 100_000,
    start_date: null,
    end_date: null,
    preset_amounts_cents: [2500, 5000],
    allow_recurring: true,
    show_goal: true,
    show_raised: true,
    splits: [{ name: "Roof", description: "Tiles", iconFileId: null }],
    deleted_at: null,
    raised_cents: 40_000,
    // Internal fields: never part of the item.
    author_user_id: AUTHOR,
    org_id: ORG,
    community_id: COMMUNITY,
    created_at: new Date(CREATED),
    updated_at: new Date(CREATED),
    donor_name: DONOR_NAME,
    donor_email: DONOR_EMAIL,
    ...over,
  } as unknown as CampaignSourceRow;
}

const titles = (rows: readonly CampaignSourceRow[]): string[] =>
  toPublicCampaigns(rows, TODAY).map((item) => item.title);

describe("campaigns projection: which campaigns appear", () => {
  it("shows an open campaign", () => {
    expect(titles([row({ title: "Open" })])).toEqual(["Open"]);
  });

  it("never shows an inactive campaign", () => {
    expect(titles([row({ status: "inactive" })])).toEqual([]);
  });

  it("never shows an inactive campaign, even one that has reached its goal", () => {
    expect(titles([row({ status: "inactive", goal_cents: 1000, raised_cents: 1000 })])).toEqual([]);
  });

  it("never shows a deleted campaign", () => {
    expect(titles([row({ deleted_at: new Date(CREATED) })])).toEqual([]);
  });

  it("never shows an ended campaign, or one that has not started", () => {
    expect(titles([row({ end_date: "2026-12-13" })])).toEqual([]);
    expect(titles([row({ start_date: "2026-12-15" })])).toEqual([]);
    expect(
      titles([row({ start_date: "2026-12-14", end_date: "2026-12-14", title: "Today" })]),
    ).toEqual(["Today"]);
  });

  it("shows a completed campaign, as it still takes gifts", () => {
    const [item] = toPublicCampaigns([row({ raised_cents: 100_000 })], TODAY);
    expect(item?.state).toBe("completed");
  });

  it("is empty for no rows", () => {
    expect(toPublicCampaigns([], TODAY)).toEqual([]);
  });

  it("orders by title, then id", () => {
    expect(titles([row({ title: "B" }), row({ title: "A" })])).toEqual(["A", "B"]);
  });
});

describe("campaigns projection: goal and raised follow their flags", () => {
  it("hides the goal when show_goal is off", () => {
    const [item] = toPublicCampaigns([row({ show_goal: false })], TODAY);
    expect(item).not.toHaveProperty("goalCents");
    expect(item?.raisedCents).toBe(40_000);
  });

  it("hides the amount raised when show_raised is off", () => {
    const [item] = toPublicCampaigns([row({ show_raised: false })], TODAY);
    expect(item).not.toHaveProperty("raisedCents");
    expect(item?.goalCents).toBe(100_000);
  });

  it("hides both when both are off, and never invents a goal that is not set", () => {
    const [off] = toPublicCampaigns([row({ show_goal: false, show_raised: false })], TODAY);
    expect(off).not.toHaveProperty("goalCents");
    expect(off).not.toHaveProperty("raisedCents");
    const [none] = toPublicCampaigns([row({ goal_cents: null })], TODAY);
    expect(none).not.toHaveProperty("goalCents");
  });
});

describe("campaigns projection: the item", () => {
  it("is built field by field and carries no stored status, author, deleted time or donor data", () => {
    const items = toPublicCampaigns(
      [row(), row({ show_goal: false, show_raised: false }), row({ status: "inactive" })],
      TODAY,
    );
    expect(items).toHaveLength(2);
    const text = JSON.stringify(items);
    for (const word of [
      "status",
      "author",
      "deleted",
      "org_id",
      "community_id",
      "created_at",
      AUTHOR,
      ORG,
      COMMUNITY,
      CREATED,
      DONOR_NAME,
      DONOR_EMAIL,
      "donor",
    ]) {
      expect(text).not.toContain(word);
    }
    for (const item of items) {
      expect(Object.keys(item)).not.toContain("status");
    }
  });

  it("has the public columns (renamed) plus the derived fields, and nothing else", () => {
    const publicColumns = Object.entries(manifest.dataClasses ?? {})
      .filter(([key, cls]) => key.startsWith("giving_campaigns.") && cls === "public")
      .map(([key]) => key.replace("giving_campaigns.", ""))
      .sort();
    expect([...PUBLIC_CAMPAIGN_COLUMNS].sort()).toEqual(publicColumns);
    expect([...PUBLIC_CAMPAIGN_STRUCTURAL_COLUMNS]).toEqual(["id", "status", "deleted_at"]);
    expect([...PUBLIC_CAMPAIGN_DERIVED]).toEqual(["id", "state", "raisedCents"]);

    const rename: Record<string, string> = {
      goal_cents: "goalCents",
      start_date: "startDate",
      end_date: "endDate",
      preset_amounts_cents: "presetAmountsCents",
      allow_recurring: "allowRecurring",
    };
    // show_goal and show_raised steer what is shown; they are not returned.
    const returned = [
      ...publicColumns
        .filter((c) => c !== "show_goal" && c !== "show_raised")
        .map((c) => rename[c] ?? c),
      "id",
      "state",
      "raisedCents",
    ].sort();
    const [item] = toPublicCampaigns([row()], TODAY);
    expect(Object.keys(item ?? {}).sort()).toEqual(returned);
  });

  it("returns a split's name, and its description and icon only when set", () => {
    const icon = "00000000-0000-4000-8000-0000000000ee";
    const [item] = toPublicCampaigns(
      [
        row({
          splits: [
            { name: "A", description: null, iconFileId: null },
            { name: "B", description: "Tiles", iconFileId: icon },
          ],
        }),
      ],
      TODAY,
    );
    expect(item?.splits).toEqual([{ name: "A" }, { name: "B", description: "Tiles", icon }]);
  });
});
