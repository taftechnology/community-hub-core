import { z } from "zod";

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoInstant = z.string().datetime({ offset: true });
const slug = z.string().min(1);

// Amounts are integer cents in AUD. A gift is A$1 to A$100,000; a goal is up to A$10,000,000.
export const GIVING_GIFT_MIN_CENTS = 100;
export const GIVING_GIFT_MAX_CENTS = 10_000_000;
export const GIVING_GOAL_MAX_CENTS = 1_000_000_000;
export const GIVING_CAMPAIGN_TITLE_MAX = 120;
export const GIVING_CAMPAIGN_DESCRIPTION_MAX = 10_000;
export const GIVING_CAMPAIGN_SEARCH_MAX = 200;
export const GIVING_CAMPAIGN_PAGE_MAX = 100_000;
export const GIVING_CAMPAIGN_PRESET_MAX = 8;
export const GIVING_CAMPAIGN_SPLIT_MAX = 8;
export const GIVING_SPLIT_NAME_MAX = 60;
export const GIVING_SPLIT_DESCRIPTION_MAX = 200;

/** The status staff see: computed from the dates, the goal and the Active switch. */
export const GIVING_CAMPAIGN_STATUSES = ["active", "completed", "ended", "inactive"] as const;
export type GivingCampaignStatus = (typeof GIVING_CAMPAIGN_STATUSES)[number];

export const GIVING_CAMPAIGN_STORED_STATUSES = ["active", "inactive"] as const;

export const GIVING_CAMPAIGN_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "stale",
  "campaign_has_recurring_gifts",
] as const;

/**
 * One item of the `giving.campaigns` collection (architecture 15.5). An allow-list: the public
 * columns, the opaque `id`, and the computed `state`. The stored status, the author, the deleted
 * time and every donor field are not part of it. `goalCents` appears only when the parish shows
 * its goal, and `raisedCents` only when it shows the amount raised. Only a campaign that takes
 * gifts is ever an item, so `state` is `active` or `completed`.
 */
export const givingCampaignsCollectionItem = z
  .object({
    id: uuid,
    slug: z.string().min(1),
    title: z.string(),
    description: z.string(),
    presetAmountsCents: z.array(z.number().int()).max(GIVING_CAMPAIGN_PRESET_MAX),
    allowRecurring: z.boolean(),
    splits: z
      .array(
        z
          .object({
            name: z.string(),
            description: z.string().optional(),
            /** A media library file id. */
            icon: uuid.optional(),
          })
          .strict(),
      )
      .max(GIVING_CAMPAIGN_SPLIT_MAX),
    startDate: isoDate.nullable(),
    endDate: isoDate.nullable(),
    state: z.enum(["active", "completed"]),
    goalCents: z.number().int().optional(),
    raisedCents: z.number().int().optional(),
  })
  .strict();
export type GivingCampaignsCollectionItem = z.infer<typeof givingCampaignsCollectionItem>;

// ---- Admin routes (Giving -> Campaigns) ------------------------------------------------------
//
// Every route is a POST with a JSON body: the community slug in the body, never an id or a name
// in a path. No body has a field for the stored slug, the author, the totals, the organisation or
// the community id: the server decides each of them.

const splitBody = z
  .object({
    name: z
      .string()
      .min(1)
      .max(GIVING_SPLIT_NAME_MAX * 4),
    description: z
      .string()
      .max(GIVING_SPLIT_DESCRIPTION_MAX * 4)
      .nullable()
      .optional(),
    iconFileId: uuid.nullable().optional(),
  })
  .strict();

const campaignFields = {
  title: z
    .string()
    .min(1)
    .max(GIVING_CAMPAIGN_TITLE_MAX * 4),
  description: z
    .string()
    .min(1)
    .max(GIVING_CAMPAIGN_DESCRIPTION_MAX * 4),
  status: z.enum(GIVING_CAMPAIGN_STORED_STATUSES),
  goalCents: z.number().int().min(100).max(GIVING_GOAL_MAX_CENTS).nullable().optional(),
  startDate: isoDate.nullable().optional(),
  endDate: isoDate.nullable().optional(),
  presetAmountsCents: z
    .array(z.number().int().min(GIVING_GIFT_MIN_CENTS).max(GIVING_GIFT_MAX_CENTS))
    .max(GIVING_CAMPAIGN_PRESET_MAX),
  allowRecurring: z.boolean(),
  showGoal: z.boolean(),
  showRaised: z.boolean(),
  splits: z.array(splitBody).max(GIVING_CAMPAIGN_SPLIT_MAX),
};

function endNotBeforeStart(
  body: { startDate?: string | null | undefined; endDate?: string | null | undefined },
  ctx: z.RefinementCtx,
): void {
  if (
    body.startDate !== undefined &&
    body.startDate !== null &&
    body.endDate !== undefined &&
    body.endDate !== null &&
    body.endDate < body.startDate
  ) {
    ctx.addIssue({ code: "custom", path: ["endDate"], message: "before_start_date" });
  }
}

export const givingCampaignsListBody = z
  .object({
    communitySlug: slug,
    search: z.string().max(GIVING_CAMPAIGN_SEARCH_MAX).optional(),
    status: z.enum(GIVING_CAMPAIGN_STATUSES).optional(),
    page: z.number().int().min(1).max(GIVING_CAMPAIGN_PAGE_MAX).optional(),
  })
  .strict();
export type GivingCampaignsListBody = z.infer<typeof givingCampaignsListBody>;

const oneCampaignBody = z.object({ communitySlug: slug, id: uuid }).strict();
export const givingCampaignsGetBody = oneCampaignBody;
export const givingCampaignsDeleteBody = oneCampaignBody;
export type GivingCampaignsOneBody = z.infer<typeof oneCampaignBody>;

export const givingCampaignsCreateBody = z
  .object({ communitySlug: slug, ...campaignFields })
  .strict()
  .superRefine(endNotBeforeStart);
export type GivingCampaignsCreateBody = z.infer<typeof givingCampaignsCreateBody>;

export const givingCampaignsUpdateBody = z
  .object({
    communitySlug: slug,
    id: uuid,
    /** The version (`updatedAt`) the editor was looking at. */
    expectedUpdatedAt: isoInstant,
    ...campaignFields,
  })
  .strict()
  .superRefine(endNotBeforeStart);
export type GivingCampaignsUpdateBody = z.infer<typeof givingCampaignsUpdateBody>;

export const givingCampaignRow = z
  .object({
    id: uuid,
    title: z.string(),
    slug: z.string(),
    /** Active, Completed, Ended or Inactive: computed when the campaign is read. */
    status: z.enum(GIVING_CAMPAIGN_STATUSES),
    goalCents: z.number().int().nullable(),
    raisedCents: z.number().int(),
    donors: z.number().int().min(0),
    donations: z.number().int().min(0),
    startDate: isoDate.nullable(),
    endDate: isoDate.nullable(),
    createdAt: z.string(),
    /** The version used by update. */
    updatedAt: z.string(),
  })
  .strict();
export type GivingCampaignRow = z.infer<typeof givingCampaignRow>;

export const givingCampaignDetail = givingCampaignRow
  .extend({
    /** The stored Active or Inactive switch, as the form shows it. */
    isActive: z.boolean(),
    description: z.string(),
    presetAmountsCents: z.array(z.number().int()),
    allowRecurring: z.boolean(),
    showGoal: z.boolean(),
    showRaised: z.boolean(),
    splits: z.array(
      z
        .object({
          name: z.string(),
          description: z.string().nullable(),
          iconFileId: uuid.nullable(),
        })
        .strict(),
    ),
    splitTotals: z.array(z.object({ name: z.string(), cents: z.number().int() }).strict()),
  })
  .strict();
export type GivingCampaignDetail = z.infer<typeof givingCampaignDetail>;

export const givingCampaignsListResponse = z
  .object({
    campaigns: z.array(givingCampaignRow),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
  })
  .strict();
export type GivingCampaignsListResponse = z.infer<typeof givingCampaignsListResponse>;

export const givingCampaignsDeleteResponse = z
  .object({ deleted: z.literal(true), donations: z.number().int().min(0) })
  .strict();
export type GivingCampaignsDeleteResponse = z.infer<typeof givingCampaignsDeleteResponse>;
