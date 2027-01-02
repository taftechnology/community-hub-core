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
  "payments_not_set_up",
  "payments_not_ready",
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

// ---- Giving settings -------------------------------------------------------------------------

export const GIVING_ACCOUNT_STATUSES = [
  "not_set_up",
  "in_progress",
  "ready",
  "restricted",
] as const;
export type GivingAccountStatus = (typeof GIVING_ACCOUNT_STATUSES)[number];
export const GIVING_RECEIPT_WORDING_MAX = 2000;
export const GIVING_LEGAL_NAME_MAX = 120;

const abn = z
  .string()
  .transform((value) => value.replace(/\s+/g, ""))
  .pipe(z.string().regex(/^[0-9]{11}$/));

export const givingSettingsGetBody = z.strictObject({ communitySlug: slug });

/** The receipt details a parish sets. Payments set-up is not part of this body. */
export const givingSettingsSaveBody = z.strictObject({
  communitySlug: slug,
  legalName: z
    .string()
    .min(1)
    .max(GIVING_LEGAL_NAME_MAX * 2)
    .nullable(),
  abn: abn.nullable(),
  isDgr: z.boolean(),
  receiptPrefix: z.string().regex(/^[A-Za-z0-9]{1,10}$/),
  useDefaultWording: z.boolean(),
  wording: z
    .string()
    .min(1)
    .max(GIVING_RECEIPT_WORDING_MAX * 2)
    .nullable(),
});

export const givingSettingsLinkBody = z.strictObject({ communitySlug: slug });
export const givingSettingsRefreshBody = z.strictObject({ communitySlug: slug });

/** The platform fee as GivingJar reports it. Read-only here. */
export const givingFee = z.strictObject({
  type: z.enum(["none", "percent", "fixed"]),
  percentBasisPoints: z.number().int().nullable(),
  fixedMinor: z.number().int().nullable(),
  gstInclusive: z.boolean(),
});

export const givingSettingsResponse = z.strictObject({
  accountStatus: z.enum(GIVING_ACCOUNT_STATUSES),
  requirementsDue: z.number().int().min(0),
  /** True once the operator has recorded that Stripe's own donor emails are off. */
  stripeEmailsOff: z.boolean(),
  /** Payments can take gifts: Ready and the Stripe-emails step done. */
  paymentsReady: z.boolean(),
  legalName: z.string().nullable(),
  abn: z.string().nullable(),
  isDgr: z.boolean(),
  receiptPrefix: z.string(),
  useDefaultWording: z.boolean(),
  wording: z.string().nullable(),
  /** The operator's default wording, shown read-only. Null until an operator sets one. */
  defaultWording: z.string().nullable(),
  /** True with no ABN: receipts are sent without the ABN line. */
  abnMissing: z.boolean(),
});
export type GivingSettingsResponse = z.infer<typeof givingSettingsResponse>;

export const givingSettingsLinkResponse = z.strictObject({ url: z.string().url() });

export const givingSettingsRefreshResponse = z.strictObject({
  accountStatus: z.enum(GIVING_ACCOUNT_STATUSES),
  requirementsDue: z.number().int().min(0),
  refreshed: z.boolean(),
  /** Present when this call read the account. */
  fee: givingFee.nullable(),
});
export type GivingSettingsRefreshResponse = z.infer<typeof givingSettingsRefreshResponse>;

// ---- Public checkout (spec "Checkout") -----------------------------------------------------
// The public island speaks snake_case, as the spec writes it. Nothing here is personal data: the
// donor's name, email and card are collected by Stripe's own page.

export const GIVING_CHECKOUT_FREQUENCIES = ["once", "week", "month", "year"] as const;

export const GIVING_CHECKOUT_ERROR_CODES = [
  "turnstile_failed",
  "rate_limited",
  "campaign_not_found",
  "campaign_closed",
  "payments_not_ready",
  "amount_out_of_range",
  "recurring_not_allowed",
  "recurring_not_available",
  "splits_invalid",
  "provider_unavailable",
  "unavailable",
] as const;
export type GivingCheckoutErrorCode = (typeof GIVING_CHECKOUT_ERROR_CODES)[number];

/** A path on the community's own site: one slash first, no query, no fragment, no second slash. */
const returnPath = z
  .string()
  .min(1)
  .max(200)
  .regex(/^\/(?!\/)[A-Za-z0-9\-._~/%]*$/);

export const givingCheckoutBody = z
  .object({
    community: uuid,
    campaign: z.string().min(1).max(120),
    amount_cents: z.number().int(),
    frequency: z.enum(GIVING_CHECKOUT_FREQUENCIES),
    splits: z
      .array(z.object({ name: z.string().min(1).max(60), cents: z.number().int() }).strict())
      .max(8)
      .optional(),
    anonymous: z.boolean(),
    turnstile_token: z.string().min(1).max(2048),
    return_path: returnPath,
  })
  .strict();
export type GivingCheckoutBody = z.infer<typeof givingCheckoutBody>;

/**
 * The checkout the app's give page starts (spec 2026-12-22-app-giving). The community is the host's,
 * and the split names are the ones the page showed.
 */
export const givingAppCheckoutBody = z
  .object({
    campaign: uuid,
    amount_cents: z.number().int(),
    frequency: z.enum(GIVING_CHECKOUT_FREQUENCIES),
    splits: z
      .array(z.object({ name: z.string().min(1).max(60), cents: z.number().int() }).strict())
      .max(8),
    anonymous: z.boolean(),
    turnstile_token: z.string().min(1).max(2048),
  })
  .strict();
export type GivingAppCheckoutBody = z.infer<typeof givingAppCheckoutBody>;

export const givingCheckoutResponse = z.object({ url: z.string().url() }).strict();
export type GivingCheckoutResponse = z.infer<typeof givingCheckoutResponse>;

/** A Stripe Checkout Session id as it appears in the success URL. */
export const givingCheckoutSessionId = z.string().regex(/^[A-Za-z0-9_]{1,200}$/);

export const givingCheckoutReadQuery = z.object({ community: uuid }).strict();

export const givingCheckoutReadResponse = z
  .object({
    status: z.enum(["pending", "paid", "failed"]),
    amount_cents: z.number().int(),
    campaign_title: z.string().nullable(),
    frequency: z.enum(GIVING_CHECKOUT_FREQUENCIES),
  })
  .strict();
export type GivingCheckoutReadResponse = z.infer<typeof givingCheckoutReadResponse>;

// ---- Donations, refunds and Finance (spec "Donations") --------------------------------------
//
// Every route is a POST with the community slug in the body. No body carries an organisation, a
// community id, an amount for a recurring gift or anything the server decides. A donor's name is
// returned only where a person with `giving.view` may read it, and an anonymous gift shows the
// label "Anonymous" in a list. The donor's email is returned only by the one-donation read.

export const GIVING_DONATION_PAGE_SIZE = 25;
export const GIVING_DONATION_BULK_MAX = 100;
export const GIVING_EXPORT_MAX_ROWS = 50_000;

export const GIVING_DONATION_STATUSES = [
  "pending",
  "paid",
  "failed",
  "refunded",
  "partly_refunded",
  "disputed",
  "review",
  "expired",
] as const;
export type GivingDonationStatus = (typeof GIVING_DONATION_STATUSES)[number];

export const GIVING_DONATION_ERROR_CODES = [
  ...GIVING_CAMPAIGN_ERROR_CODES,
  "amount_too_large",
  "already_refunded",
  "refund_pending",
  "not_refundable",
  "not_cancellable",
  "export_too_large",
  "contact_gone",
  "campaign_gone",
  "date_out_of_range",
  "likely_duplicate",
  "daily_limit",
  "id_conflict",
  "legal_name_required",
  "no_receipt",
  "link_first",
  "no_email",
  "no_gifts",
  "statement_queued",
  "year_not_ended",
  "run_going",
  "nobody_to_email",
  "statement_changed",
  "fresh_required",
  "recovery_session",
  "provider_unavailable",
] as const;

/** How a gift was paid. Every online gift is `card`; the others are added by hand. */
export const GIVING_DONATION_METHODS = ["card", "cash", "cheque", "bank"] as const;

const donationFilterFields = {
  status: z.enum(GIVING_DONATION_STATUSES).optional(),
  campaignId: uuid.optional(),
  frequency: z.enum(["once", "recurring"]).optional(),
  method: z.enum(GIVING_DONATION_METHODS).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  /** An exact donor email. Matched through the blind index, never by a partial or a name. */
  email: z.string().min(3).max(254).optional(),
};

export const givingDonationsListBody = z
  .object({
    communitySlug: slug,
    ...donationFilterFields,
    /** Only the gifts that belong to nobody in this financial year. An export doesn't take it. */
    nobodyInYear: z.number().int().min(2000).max(9999).optional(),
    page: z.number().int().min(1).max(GIVING_CAMPAIGN_PAGE_MAX).optional(),
  })
  .strict();
export type GivingDonationsListBody = z.infer<typeof givingDonationsListBody>;

export const givingDonationsExportBody = z
  .object({ communitySlug: slug, ...donationFilterFields })
  .strict();
export type GivingDonationsExportBody = z.infer<typeof givingDonationsExportBody>;

export const givingDonationsGetBody = z.object({ communitySlug: slug, id: uuid }).strict();
export const givingDonationsResendBody = givingDonationsGetBody;

export const givingDonationsRefundBody = z
  .object({
    communitySlug: slug,
    id: uuid,
    /** In cents. A full refund sends the refundable amount the view returned. */
    amountCents: z.number().int().min(1).max(GIVING_GIFT_MAX_CENTS),
  })
  .strict();
export type GivingDonationsRefundBody = z.infer<typeof givingDonationsRefundBody>;

export const givingDonationsDeleteBody = z
  .object({
    communitySlug: slug,
    ids: z.array(uuid).min(1).max(GIVING_DONATION_BULK_MAX),
  })
  .strict();

export const givingRecurringCancelBody = z
  .object({ communitySlug: slug, recurringId: uuid })
  .strict();

export const givingFinanceBody = z.object({ communitySlug: slug }).strict();

/** `none` is a gift added by hand that was given no receipt. */
export const GIVING_RECEIPT_STATUSES = ["sent", "not_sent", "failed", "none"] as const;

export const givingDonationRow = z
  .object({
    id: uuid,
    /** The donor's name, "Anonymous" for an anonymous gift, or null before Stripe sent it. */
    donor: z.string().nullable(),
    anonymous: z.boolean(),
    campaignId: uuid,
    campaignTitle: z.string(),
    campaignDeleted: z.boolean(),
    frequency: z.enum(GIVING_CHECKOUT_FREQUENCIES),
    amountCents: z.number().int(),
    refundedCents: z.number().int(),
    status: z.enum(GIVING_DONATION_STATUSES),
    createdAt: z.string(),
    receiptStatus: z.enum(GIVING_RECEIPT_STATUSES),
    receiptNumber: z.string().nullable(),
    method: z.enum(GIVING_DONATION_METHODS),
  })
  .strict();
export type GivingDonationRow = z.infer<typeof givingDonationRow>;

export const givingDonationsListResponse = z
  .object({
    donations: z.array(givingDonationRow),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
  })
  .strict();
export type GivingDonationsListResponse = z.infer<typeof givingDonationsListResponse>;

export const givingRefundRow = z
  .object({
    id: uuid,
    amountCents: z.number().int(),
    status: z.enum(["pending", "done", "failed"]),
    createdAt: z.string(),
  })
  .strict();

export const givingRecurringDetail = z
  .object({
    id: uuid,
    interval: z.enum(["week", "month", "year"]),
    amountCents: z.number().int(),
    status: z.enum(["pending", "active", "past_due", "cancelled"]),
    nextPaymentAt: z.string().nullable(),
    cancelledAt: z.string().nullable(),
    payments: z.array(
      z
        .object({
          donationId: uuid,
          amountCents: z.number().int(),
          status: z.enum(GIVING_DONATION_STATUSES),
          createdAt: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export const givingDonationDetail = givingDonationRow
  .extend({
    donorName: z.string().nullable(),
    donorEmail: z.string().nullable(),
    reference: z.string(),
    splits: z.array(z.object({ name: z.string(), cents: z.number().int() }).strict()),
    receiptSentAt: z.string().nullable(),
    refunds: z.array(givingRefundRow),
    /** What can still be refunded: the amount less every refund already made. Zero when none. */
    refundableCents: z.number().int().min(0),
    /** A refund that was started and has not finished. A retry must use the same amount. */
    pendingRefund: givingRefundRow.nullable(),
    recurring: givingRecurringDetail.nullable(),
    /** What staff wrote when they added the gift. */
    note: z.string().nullable(),
    /**
     * The linked contact, for those who may see contacts only: left out for others, null when the
     * gift is not linked. `name` is null for a contact who has been deleted since.
     */
    contact: z
      .object({ personId: uuid, name: z.string().nullable() })
      .strict()
      .nullable()
      .optional(),
    /** The other gifts from this address that are linked to nobody. As `contact`. */
    sameEmail: z
      .object({ count: z.number().int().min(0), names: z.array(z.string()) })
      .strict()
      .optional(),
  })
  .strict();
export type GivingDonationDetail = z.infer<typeof givingDonationDetail>;

export const givingDonationsRefundResponse = z
  .object({
    refundId: uuid,
    amountCents: z.number().int(),
    refundedCents: z.number().int(),
    status: z.enum(["refunded", "partly_refunded"]),
  })
  .strict();
export type GivingDonationsRefundResponse = z.infer<typeof givingDonationsRefundResponse>;

export const givingDonationsDeleteResponse = z
  .object({ deleted: z.number().int().min(0) })
  .strict();

export const givingDonationsResendResponse = z
  .object({ outcome: z.enum(["sent", "waiting", "failed", "skipped"]) })
  .strict();

export const givingRecurringCancelResponse = z.object({ cancelled: z.literal(true) }).strict();

export const givingFinanceResponse = z
  .object({
    totals: z
      .object({
        grossCents: z.number().int(),
        refundedCents: z.number().int(),
        netCents: z.number().int(),
        gifts: z.number().int(),
        donors: z.number().int(),
      })
      .strict(),
    byType: z
      .object({
        once: z.object({ netCents: z.number().int(), gifts: z.number().int() }).strict(),
        recurring: z.object({ netCents: z.number().int(), gifts: z.number().int() }).strict(),
      })
      .strict(),
    campaigns: z.array(
      z
        .object({
          id: uuid,
          title: z.string(),
          goalCents: z.number().int().nullable(),
          raisedCents: z.number().int(),
          gifts: z.number().int(),
        })
        .strict(),
    ),
    topDonors: z.array(
      z
        .object({
          /** "Anonymous" when any of the donor's gifts is anonymous. */
          donor: z.string().nullable(),
          netCents: z.number().int(),
          gifts: z.number().int(),
        })
        .strict(),
    ),
    receipts: z
      .object({
        sent: z.number().int(),
        notSent: z.number().int(),
        failed: z.number().int(),
        recent: z.array(
          z
            .object({
              donationId: uuid,
              number: z.string(),
              status: z.enum(GIVING_RECEIPT_STATUSES),
              amountCents: z.number().int(),
              createdAt: z.string(),
            })
            .strict(),
        ),
      })
      .strict(),
  })
  .strict();
export type GivingFinanceResponse = z.infer<typeof givingFinanceResponse>;

/** The Dashboard's week totals. Two whole cents figures and nothing else: no donor, gift or campaign. */
export const givingFinanceWeekBody = z.object({ communitySlug: slug }).strict();

export const givingFinanceWeekResponse = z
  .object({
    thisWeekCents: z.number().int(),
    lastWeekCents: z.number().int(),
  })
  .strict();
export type GivingFinanceWeekResponse = z.infer<typeof givingFinanceWeekResponse>;

// ---- gifts added by hand, donors as contacts, and the yearly statement -----------------------
//
// Spec 2026-12-31-gifts-by-hand. No body carries an address to send to, and a gift for a contact
// carries their id only: the server reads their name and address itself.

export const GIVING_MANUAL_GIFT_METHODS = ["cash", "cheque", "bank"] as const;
export const GIVING_MANUAL_GIFT_NAME_MAX = 200;
export const GIVING_MANUAL_GIFT_NOTE_MAX = 200;

const financialYear = z.number().int().min(2000).max(9999);

export const givingDonationsAddBody = z
  .object({
    communitySlug: slug,
    /** A new id for each filled form. A retry sends the same one and records one gift. */
    id: uuid,
    campaignId: uuid,
    amountCents: z.number().int().min(GIVING_GIFT_MIN_CENTS).max(GIVING_GIFT_MAX_CENTS),
    method: z.enum(GIVING_MANUAL_GIFT_METHODS),
    receivedOn: isoDate,
    donor: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("contact"), personId: uuid }).strict(),
      z
        .object({
          kind: z.literal("other"),
          name: z.string().min(1).max(GIVING_MANUAL_GIFT_NAME_MAX),
          email: z.string().max(254).nullable(),
        })
        .strict(),
      z.object({ kind: z.literal("none") }).strict(),
    ]),
    anonymous: z.boolean(),
    note: z.string().max(GIVING_MANUAL_GIFT_NOTE_MAX).nullable(),
    emailReceipt: z.boolean(),
    /** Add it although it looks like a gift that is there already. */
    confirmDuplicate: z.boolean(),
  })
  .strict();
export type GivingDonationsAddBody = z.infer<typeof givingDonationsAddBody>;

export const givingDonationsAddResponse = z
  .object({
    donationId: uuid,
    /** Null for a gift with no name. */
    receipt: z
      .object({ number: z.string(), status: z.enum(["sent", "not_sent", "failed"]) })
      .strict()
      .nullable(),
    /** Receipts can't be sent or printed until Giving settings has the legal name. */
    legalNameMissing: z.boolean(),
    /** This form's gift had been saved already. */
    repeated: z.boolean(),
  })
  .strict();
export type GivingDonationsAddResponse = z.infer<typeof givingDonationsAddResponse>;

export const givingDonationsLinkBody = z
  .object({
    communitySlug: slug,
    id: uuid,
    /** Null removes the link. */
    personId: uuid.nullable(),
    includeSameEmail: z.boolean().optional(),
  })
  .strict();
export type GivingDonationsLinkBody = z.infer<typeof givingDonationsLinkBody>;

export const givingDonationsLinkResponse = z
  .object({
    linked: z.number().int().min(1),
    /** There are more gifts from the address than one call links: send it again. */
    more: z.boolean(),
  })
  .strict();
export type GivingDonationsLinkResponse = z.infer<typeof givingDonationsLinkResponse>;

export const givingDonationsReceiptPrintBody = z.object({ communitySlug: slug, id: uuid }).strict();

export const givingDonationsReceiptPrintResponse = z
  .object({ number: z.string(), subject: z.string(), text: z.string() })
  .strict();
export type GivingDonationsReceiptPrintResponse = z.infer<
  typeof givingDonationsReceiptPrintResponse
>;

export const givingContactBody = z.object({ communitySlug: slug, personId: uuid }).strict();

export const givingContactResponse = z
  .object({
    /** The financial year it is now, named by the year it ends in: 2027 is 2026-27. */
    financialYear,
    thisYearCents: z.number().int(),
    lastYearCents: z.number().int(),
    /** Newest first, at most 100. */
    gifts: z.array(
      z
        .object({
          id: uuid,
          receivedOn: isoDate,
          campaignTitle: z.string(),
          method: z.enum(GIVING_DONATION_METHODS),
          amountCents: z.number().int(),
          refundedCents: z.number().int(),
          status: z.enum(GIVING_DONATION_STATUSES),
          receiptNumber: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type GivingContactResponse = z.infer<typeof givingContactResponse>;

/** Exactly one of a contact or a gift. A gift stands for its contact, or else its address. */
export const givingStatementReadBody = z
  .object({
    communitySlug: slug,
    personId: uuid.optional(),
    donationId: uuid.optional(),
    /** Left out: the newest year that has gifts. */
    financialYear: financialYear.optional(),
  })
  .strict()
  .refine((body) => (body.personId === undefined) !== (body.donationId === undefined));
export type GivingStatementReadBody = z.infer<typeof givingStatementReadBody>;

export const givingStatementSendBody = z
  .object({
    communitySlug: slug,
    personId: uuid.optional(),
    donationId: uuid.optional(),
    financialYear,
  })
  .strict()
  .refine((body) => (body.personId === undefined) !== (body.donationId === undefined));
export type GivingStatementSendBody = z.infer<typeof givingStatementSendBody>;

export const givingStatementResponse = z
  .object({
    financialYear,
    /** The years with gifts, newest first. */
    years: z.array(financialYear),
    madeOn: isoDate,
    donorName: z.string().nullable(),
    /** Where Send would email it, to show first. Null: it can only be printed. */
    email: z.string().nullable(),
    legalName: z.string(),
    abn: z.string().nullable(),
    lines: z.array(
      z
        .object({
          receivedOn: isoDate,
          campaignTitle: z.string(),
          method: z.enum(GIVING_DONATION_METHODS),
          receiptNumber: z.string().nullable(),
          amountCents: z.number().int(),
          refundedCents: z.number().int(),
          donorName: z.string().nullable(),
        })
        .strict(),
    ),
    totalCents: z.number().int(),
    /** The statement as the email has it: the page prints this. */
    subject: z.string(),
    text: z.string(),
  })
  .strict();
export type GivingStatementResponse = z.infer<typeof givingStatementResponse>;

export const givingStatementSendResponse = z
  // `unsure`: no clear answer from the mail service, so it may have been sent.
  .object({ outcome: z.enum(["sent", "failed", "unsure"]) })
  .strict();

// Statements for all donors (spec 2027-01-02-statements-for-all-donors).

export const GIVING_STATEMENT_DONOR_STATES = [
  "to_email",
  "to_print",
  "waiting",
  "sent",
  "changed",
  "not_sent",
  "unsure",
] as const;

const donorState = z.enum(GIVING_STATEMENT_DONOR_STATES);
const count = z.number().int().min(0);
const cursor = z.string().min(1).max(100);

export const givingStatementsListBody = z
  .strictObject({
    communitySlug: slug,
    /** Left out: the newest year that can be chosen. */
    financialYear: financialYear.optional(),
    state: donorState.optional(),
    cursor: cursor.optional(),
    /** For the refresh while a run goes: no donors, no name opened, no audit row. */
    progressOnly: z.literal(true).optional(),
  })
  .refine(
    (body) =>
      body.progressOnly === undefined || (body.state === undefined && body.cursor === undefined),
  );
export type GivingStatementsListBody = z.infer<typeof givingStatementsListBody>;

export const givingStatementsListResponse = z.strictObject({
  /** The year listed, or null when no year can be chosen. */
  financialYear: financialYear.nullable(),
  /** The years that have ended and have gifts, newest first. */
  years: z.array(financialYear),
  /** No legal name in Giving settings: no statement can be made or sent. */
  legalNameMissing: z.boolean(),
  counts: z.strictObject({
    states: z.record(donorState, count),
    nobodyGifts: count,
    deletedContacts: count,
    mixedAddresses: count,
    /** Of those changed since, the ones with an address: what a run can email. */
    changedToEmail: count,
  }),
  donors: z.array(
    z.strictObject({
      key: uuid,
      /** One of the two is the contact or gift the single statement is asked for with. */
      personId: uuid.nullable(),
      donationId: uuid.nullable(),
      name: z.string().nullable(),
      gifts: count,
      totalCents: z.number().int(),
      state: donorState,
      sentOn: isoDate.nullable(),
    }),
  ),
  nextCursor: cursor.nullable(),
  /** The run that is going, or the one that went last. */
  run: z
    .strictObject({
      financialYear,
      startedAt: z.iso.datetime(),
      endedAt: z.iso.datetime().nullable(),
      endReason: z.enum(["finished", "stopped", "too_old"]).nullable(),
      waiting: count,
      sent: count,
      failed: count,
      unsure: count,
      /** Going, and waiting for the daily email limit. */
      held: z.boolean(),
    })
    .nullable(),
});
export type GivingStatementsListResponse = z.infer<typeof givingStatementsListResponse>;

export const givingStatementsStartBody = z.strictObject({
  communitySlug: slug,
  financialYear,
  /** Also those whose statement has changed since it was sent. */
  includeChanged: z.boolean(),
});
export type GivingStatementsStartBody = z.infer<typeof givingStatementsStartBody>;

export const givingStatementsStartResponse = z.strictObject({ queued: count });
export type GivingStatementsStartResponse = z.infer<typeof givingStatementsStartResponse>;

export const givingStatementsStopBody = z.strictObject({ communitySlug: slug });
export type GivingStatementsStopBody = z.infer<typeof givingStatementsStopBody>;

/** False: no run was going. */
export const givingStatementsStopResponse = z.strictObject({ stopped: z.boolean() });
export type GivingStatementsStopResponse = z.infer<typeof givingStatementsStopResponse>;

export const GIVING_STATEMENT_ACTIONS = ["try_again", "send_again", "mark_sent"] as const;

export const givingStatementsSettleBody = z
  .strictObject({
    communitySlug: slug,
    financialYear,
    personId: uuid.optional(),
    donationId: uuid.optional(),
    action: z.enum(GIVING_STATEMENT_ACTIONS),
  })
  .refine((body) => (body.personId === undefined) !== (body.donationId === undefined));
export type GivingStatementsSettleBody = z.infer<typeof givingStatementsSettleBody>;

export const givingStatementsSettleResponse = givingStatementSendResponse;
export type GivingStatementsSettleResponse = z.infer<typeof givingStatementsSettleResponse>;

export const givingStatementsPrintBody = z.strictObject({
  communitySlug: slug,
  financialYear,
  cursor: cursor.optional(),
});
export type GivingStatementsPrintBody = z.infer<typeof givingStatementsPrintBody>;

/** At most 50 statements of donors without an address, each as the email would have had it. */
export const givingStatementsPrintResponse = z.strictObject({
  statements: z.array(z.strictObject({ key: uuid, subject: z.string(), text: z.string() })).max(50),
  nextCursor: cursor.nullable(),
});
export type GivingStatementsPrintResponse = z.infer<typeof givingStatementsPrintResponse>;
