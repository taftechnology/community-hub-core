import { campaignStatus, takesGifts, type CampaignStoredStatus } from "./campaign.js";

/** Public-class campaign columns. The projection test ties this list to the manifest. */
export const PUBLIC_CAMPAIGN_COLUMNS = [
  "title",
  "description",
  "slug",
  "goal_cents",
  "start_date",
  "end_date",
  "preset_amounts_cents",
  "allow_recurring",
  "show_goal",
  "show_raised",
  "splits",
] as const;

/**
 * Columns read only to filter or derive. None is returned as it is stored, except `id`, the
 * opaque campaign id. `status` and `deleted_at` decide whether a campaign appears at all.
 */
export const PUBLIC_CAMPAIGN_STRUCTURAL_COLUMNS = ["id", "status", "deleted_at"] as const;

/**
 * The fields of the item that are not `public` columns, returned on purpose: the opaque id, the
 * computed `state`, and `raisedCents`, which comes from the ledger and only when the parish
 * shows it.
 */
export const PUBLIC_CAMPAIGN_DERIVED = ["id", "state", "raisedCents"] as const;

export interface CampaignSourceSplit {
  readonly name: string;
  readonly description?: string | null;
  readonly iconFileId?: string | null;
}

/** What the projection reads. A row from the database carries more; none of it is used. */
export interface CampaignSourceRow {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly slug: string;
  readonly status: CampaignStoredStatus;
  readonly goal_cents: number | null;
  /** YYYY-MM-DD. */
  readonly start_date: string | null;
  readonly end_date: string | null;
  readonly preset_amounts_cents: readonly number[];
  readonly allow_recurring: boolean;
  readonly show_goal: boolean;
  readonly show_raised: boolean;
  readonly splits: readonly CampaignSourceSplit[];
  readonly deleted_at: Date | null;
  /** Paid gifts net of refunds. The projection decides whether it may be shown. */
  readonly raised_cents: number;
}

export interface PublicCampaignSplit {
  readonly name: string;
  readonly description?: string;
  readonly icon?: string;
}

export interface PublicCampaign {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly presetAmountsCents: number[];
  readonly allowRecurring: boolean;
  readonly splits: PublicCampaignSplit[];
  readonly startDate: string | null;
  readonly endDate: string | null;
  /** `active` or `completed`: an ended, inactive or not-yet-started campaign is not an item. */
  readonly state: "active" | "completed";
  readonly goalCents?: number;
  readonly raisedCents?: number;
}

function toSplit(split: CampaignSourceSplit): PublicCampaignSplit {
  const out: { name: string; description?: string; icon?: string } = { name: split.name };
  if (typeof split.description === "string" && split.description.length > 0) {
    out.description = split.description;
  }
  if (typeof split.iconFileId === "string" && split.iconFileId.length > 0) {
    out.icon = split.iconFileId;
  }
  return out;
}

/**
 * The `giving.campaigns` collection: campaigns that take gifts, built field by field. A row is
 * never spread, so a new column cannot reach the open web by accident. A campaign appears only
 * when it is Active, started, not ended and not deleted. The goal appears only when the parish
 * shows it, and the amount raised only when the parish shows that. `today` is a YYYY-MM-DD date.
 *
 * Order: by title, then id, so the answer is stable.
 */
export function toPublicCampaigns(
  rows: readonly CampaignSourceRow[],
  today: string,
): PublicCampaign[] {
  const items: PublicCampaign[] = [];
  for (const row of rows) {
    if (row.deleted_at !== null) {
      continue;
    }
    const gate = {
      status: row.status,
      goalCents: row.goal_cents,
      startDate: row.start_date,
      endDate: row.end_date,
    };
    if (!takesGifts(gate, today)) {
      continue;
    }
    const state = campaignStatus(gate, row.raised_cents, today);
    if (state !== "active" && state !== "completed") {
      continue;
    }
    const base = {
      id: row.id,
      slug: row.slug,
      title: row.title,
      description: row.description,
      presetAmountsCents: [...row.preset_amounts_cents],
      allowRecurring: row.allow_recurring,
      splits: row.splits.map(toSplit),
      startDate: row.start_date,
      endDate: row.end_date,
      state,
    };
    const withGoal = row.show_goal && row.goal_cents !== null ? { goalCents: row.goal_cents } : {};
    const withRaised = row.show_raised ? { raisedCents: row.raised_cents } : {};
    items.push({ ...base, ...withGoal, ...withRaised });
  }
  items.sort((a, b) => {
    if (a.title !== b.title) {
      return a.title < b.title ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return items;
}
