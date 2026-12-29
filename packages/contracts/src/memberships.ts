import { z } from "zod";

// The staff routes of membership (spec 2026-12-27-membership). Every id travels in a body. No body
// takes an amount or an end date for a membership: the server works out both from the plan. The one
// amount a body takes is how much of a payment to refund.

const uuid = z.string().uuid();
const communitySlug = z.string().min(1).max(100);
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const version = z.number().int().min(1);

export const MEMBERSHIP_PLAN_TYPES = ["monthly", "annual"] as const;
export const MEMBERSHIP_PLAN_STATUSES = ["draft", "published"] as const;
export const MEMBERSHIP_EMAIL_KINDS = ["welcome", "renewal", "expired"] as const;
export const MEMBERSHIP_EMAIL_STATUSES = ["waiting", "sent", "failed", "not_sent"] as const;
export const MEMBERSHIP_EMAIL_REASONS = [
  "no_address",
  "contact_unavailable",
  "switched_off",
  "too_late",
] as const;
/** What staff see. Expired follows the date of the last term. */
export const MEMBERSHIP_STATE_VALUES = ["pending", "active", "expired", "inactive"] as const;

export const MEMBERSHIP_RECEIPT_STATUSES = ["pending", "sent", "failed"] as const;
export const MEMBERSHIP_REPEAT_STATUSES = ["pending", "active", "past_due", "cancelled"] as const;
/** Why a paid request waits in "Needs attention". */
export const MEMBERSHIP_ATTENTION_REASONS = [
  "no_single_contact",
  "already_has_plan",
  "amount_differs",
  "second_repeat",
  "membership_gone",
] as const;

/** Why a write was refused with 409. */
export const MEMBERSHIP_CONFLICT_CODES = [
  "conflict",
  "limit_reached",
  "name_taken",
  "contact_gone",
  "already_member",
  "plan_unavailable",
  "invalid_status",
  "term_ended",
  "term_not_started",
  "overlaps_term",
  "abn_missing",
] as const;

/** The server trims and measures the text; these bounds only limit the request. */
const notes = z.string().max(5000).nullable();

const byId = z.object({ communitySlug, id: uuid }).strict();

export const membershipsListBody = z
  .object({
    communitySlug,
    /** A name, a membership number or a whole email address. */
    search: z.string().max(500).optional(),
    status: z.enum(MEMBERSHIP_STATE_VALUES).optional(),
    cursor: z.string().max(500).optional(),
  })
  .strict();
export const membershipsReadBody = byId;
export const membershipsQuoteBody = z.discriminatedUnion("kind", [
  z
    .object({
      communitySlug,
      kind: z.literal("join"),
      planId: uuid,
      startsOn: dateOnly,
    })
    .strict(),
  z
    .object({
      communitySlug,
      kind: z.literal("renew"),
      membershipId: uuid,
      planId: uuid,
      /** Left out: the day after the last term, or today when that has passed. */
      startsOn: dateOnly.optional(),
    })
    .strict(),
  z
    .object({
      communitySlug,
      kind: z.literal("edit"),
      membershipId: uuid,
      planId: uuid,
      startsOn: dateOnly,
    })
    .strict(),
]);
export const membershipsCreateBody = z
  .object({
    communitySlug,
    personId: uuid,
    planId: uuid,
    startsOn: dateOnly,
    status: z.enum(["active", "pending"]),
    notes: notes.optional(),
    /** Send the welcome email. Only an Active membership gets one. */
    sendWelcome: z.boolean().optional(),
  })
  .strict();
export const membershipsUpdateBody = z
  .object({
    communitySlug,
    id: uuid,
    version,
    planId: uuid,
    startsOn: dateOnly,
    notes,
    /** The member's own switch for the three emails. */
    emailsEnabled: z.boolean(),
  })
  .strict();
export const membershipsRenewBody = z
  .object({ communitySlug, id: uuid, version, planId: uuid, startsOn: dateOnly.optional() })
  .strict();
export const membershipsStatusBody = z
  .object({
    communitySlug,
    id: uuid,
    status: z.enum(["active", "inactive"]),
    /** Send the welcome email when activating. */
    sendWelcome: z.boolean().optional(),
  })
  .strict();
export const membershipsDeleteBody = byId;

const planFields = {
  name: z.string().max(1000),
  type: z.enum(MEMBERSHIP_PLAN_TYPES),
  priceCents: z.number().int(),
  partYearPrice: z.boolean(),
  termStartMonth: z.number().int().nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  features: z.array(z.string().max(500)).max(100).optional(),
  status: z.enum(MEMBERSHIP_PLAN_STATUSES),
};

export const membershipsPlansListBody = z.object({ communitySlug }).strict();
export const membershipsPlansCreateBody = z.object({ communitySlug, ...planFields }).strict();
export const membershipsPlansUpdateBody = z
  .object({ communitySlug, id: uuid, version, ...planFields })
  .strict();
export const membershipsPlansDeleteBody = byId;

export const membershipsEmailsListBody = z
  .object({ communitySlug, cursor: z.string().max(500).optional() })
  .strict();
export const membershipsEmailsRemoveBody = z
  .object({ communitySlug, ids: z.array(uuid).min(1).max(50) })
  .strict();
export const membershipsTemplatesListBody = z.object({ communitySlug }).strict();
/** The server trims and measures the words; these bounds only limit the request. */
export const membershipsTemplatesSaveBody = z
  .object({
    communitySlug,
    kind: z.enum(MEMBERSHIP_EMAIL_KINDS),
    enabled: z.boolean(),
    subject: z.string().max(1000),
    body: z.string().max(20_000),
  })
  .strict();
/** No address: a test goes to the caller's own. */
export const membershipsTemplatesTestBody = z
  .object({ communitySlug, kind: z.enum(MEMBERSHIP_EMAIL_KINDS) })
  .strict();

// ---- Joining on the parish's website (no session) ------------------------------------------

/**
 * Joining. No amount: the server works it out from the plan, and `.strict` refuses one. The typed
 * fields are only bounded here; the server judges each and names the wrong one.
 */
export const publicMembershipJoinBody = z
  .object({
    community: uuid,
    plan_id: uuid,
    name: z.string().max(1000),
    email: z.string().max(1000),
    phone: z.string().max(1000),
    notes: z.string().max(20_000).nullable().optional(),
    /** The "I am 18 or older" box, which must be ticked. */
    adult: z.literal(true),
    /** An Annual plan only. */
    starts_on: z.string().max(20).optional(),
    /** As a gift's: a path on the parish's own site, one slash first. */
    return_path: z
      .string()
      .min(1)
      .max(200)
      .regex(/^\/(?!\/)[A-Za-z0-9\-._~/%]*$/),
    turnstile_token: z.string().min(1).max(2048),
  })
  .strict();
export type PublicMembershipJoinBody = z.infer<typeof publicMembershipJoinBody>;

/** `url` is the payment page. `saved` means the parish will be in touch. */
export const publicMembershipJoinResponse = z.union([
  z.object({ url: z.string() }).strict(),
  z.object({ saved: z.literal(true) }).strict(),
]);
export type PublicMembershipJoinResponse = z.infer<typeof publicMembershipJoinResponse>;

export const publicMembershipQuery = z.object({ community: uuid }).strict();

/** The published plans, by an allow-list. No counts, no status. */
export const publicMembershipPlansResponse = z
  .object({
    plans: z.array(
      z
        .object({
          id: uuid,
          name: z.string(),
          type: z.enum(MEMBERSHIP_PLAN_TYPES),
          priceCents: z.number().int(),
          termStartMonth: z.number().int().nullable(),
          partYearPrice: z.boolean(),
          description: z.string().nullable(),
          features: z.array(z.string()),
        })
        .strict(),
    ),
  })
  .strict();
export type PublicMembershipPlansResponse = z.infer<typeof publicMembershipPlansResponse>;

/** What the return page is told: nothing about the person, and no membership number. */
export const publicMembershipJoinReadResponse = z
  .object({
    status: z.enum(["pending", "paid", "failed"]),
    amountCents: z.number().int(),
    planName: z.string(),
  })
  .strict();
export type PublicMembershipJoinReadResponse = z.infer<typeof publicMembershipJoinReadResponse>;

export type MembershipsListBody = z.infer<typeof membershipsListBody>;
export type MembershipsQuoteBody = z.infer<typeof membershipsQuoteBody>;
export type MembershipsCreateBody = z.infer<typeof membershipsCreateBody>;
export type MembershipsUpdateBody = z.infer<typeof membershipsUpdateBody>;
export type MembershipsRenewBody = z.infer<typeof membershipsRenewBody>;
export type MembershipsStatusBody = z.infer<typeof membershipsStatusBody>;
export type MembershipsPlansCreateBody = z.infer<typeof membershipsPlansCreateBody>;
export type MembershipsPlansUpdateBody = z.infer<typeof membershipsPlansUpdateBody>;

const rowShape = {
  id: uuid,
  version: z.number().int(),
  /** As shown: `MEM000001`. */
  number: z.string(),
  personId: uuid,
  name: z.string(),
  email: z.string().nullable(),
  planId: uuid,
  planName: z.string(),
  planType: z.enum(MEMBERSHIP_PLAN_TYPES),
  startsOn: dateOnly,
  endsOn: dateOnly,
  renewalDate: dateOnly,
  /** Of the last term, as shown: `INV000001`. */
  invoiceNumber: z.string(),
  status: z.enum(MEMBERSHIP_STATE_VALUES),
  emailsEnabled: z.boolean(),
  createdAt: z.string(),
};

const term = z
  .object({
    id: uuid,
    planId: uuid,
    planName: z.string(),
    planType: z.enum(MEMBERSHIP_PLAN_TYPES),
    startsOn: dateOnly,
    endsOn: dateOnly,
    renewalDate: dateOnly,
    amountCents: z.number().int(),
    invoiceNumber: z.string(),
    createdAt: z.string(),
    /** For a term paid online. */
    payment: z
      .object({
        /** What a refund names. */
        requestId: uuid,
        paidAt: z.string().nullable(),
        takenCents: z.number().int().nullable(),
        refundedCents: z.number().int(),
        disputed: z.boolean(),
        refundableCents: z.number().int(),
        receiptStatus: z.enum(MEMBERSHIP_RECEIPT_STATUSES).nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

const plan = z
  .object({
    id: uuid,
    version: z.number().int(),
    name: z.string(),
    type: z.enum(MEMBERSHIP_PLAN_TYPES),
    priceCents: z.number().int(),
    partYearPrice: z.boolean(),
    termStartMonth: z.number().int().nullable(),
    description: z.string().nullable(),
    features: z.array(z.string()),
    status: z.enum(MEMBERSHIP_PLAN_STATUSES),
    activeMembers: z.number().int(),
  })
  .strict();

export const membershipsListResponse = z
  .object({
    memberships: z.array(z.object(rowShape).strict()),
    nextCursor: z.string().nullable(),
    /** Of the whole community, whatever the search and filter. */
    cards: z
      .object({
        total: z.number().int(),
        joinedThisMonth: z.number().int(),
        active: z.number().int(),
        publishedPlans: z.number().int(),
        monthlyFeesCents: z.number().int(),
      })
      .strict(),
    timeZone: z.string(),
  })
  .strict();
export const membershipsReadResponse = z
  .object({
    membership: z
      .object({
        ...rowShape,
        phone: z.string().nullable(),
        notes: z.string().nullable(),
        /** The newest first. */
        terms: z.array(term),
        /** The repeating payment made online. */
        repeat: z
          .object({
            amountCents: z.number().int(),
            nextPaymentAt: z.string().nullable(),
            status: z.enum(MEMBERSHIP_REPEAT_STATUSES),
            /** A cancel is waiting for the payment provider to confirm it. */
            cancelPending: z.boolean(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    timeZone: z.string(),
  })
  .strict();
export const membershipsQuoteResponse = z
  .object({
    startsOn: dateOnly,
    endsOn: dateOnly,
    renewalDate: dateOnly,
    amountCents: z.number().int(),
  })
  .strict();
export const membershipsCreateResponse = z.object({ id: uuid }).strict();
export const membershipsUpdateResponse = z.object({ updated: z.literal(true) }).strict();
export const membershipsRenewResponse = z.object({ renewed: z.literal(true) }).strict();
export const membershipsDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export const membershipsPlansListResponse = z
  .object({
    plans: z.array(plan),
    settings: z
      .object({
        pricesIncludeGst: z.boolean(),
        /** The parish's giving settings hold an ABN, so GST can be turned on. */
        hasAbn: z.boolean(),
      })
      .strict(),
  })
  .strict();
export const membershipsPlansCreateResponse = z.object({ id: uuid }).strict();
export const membershipsPlansUpdateResponse = z.object({ updated: z.literal(true) }).strict();
export const membershipsPlansDeleteResponse = z.object({ deleted: z.literal(true) }).strict();

export const membershipsEmailsListResponse = z
  .object({
    emails: z.array(
      z
        .object({
          id: uuid,
          membershipId: uuid,
          kind: z.enum(MEMBERSHIP_EMAIL_KINDS),
          status: z.enum(MEMBERSHIP_EMAIL_STATUSES),
          reason: z.enum(MEMBERSHIP_EMAIL_REASONS).nullable(),
          /** The contact's, as they are now. */
          name: z.string(),
          email: z.string().nullable(),
          /** When it was last tried, or else when it was queued. */
          date: z.string(),
        })
        .strict(),
    ),
    nextCursor: z.string().nullable(),
    /** How many of the lines in the log were sent. */
    sent: z.number().int(),
  })
  .strict();
export const membershipsEmailsRemoveResponse = z.object({ removed: z.number().int() }).strict();
export const membershipsTemplatesListResponse = z
  .object({
    templates: z.array(
      z
        .object({
          kind: z.enum(MEMBERSHIP_EMAIL_KINDS),
          enabled: z.boolean(),
          subject: z.string(),
          body: z.string(),
        })
        .strict(),
    ),
  })
  .strict();
export const membershipsTemplatesSaveResponse = z.object({ updated: z.literal(true) }).strict();
export const membershipsTemplatesTestResponse = z.object({ sent: z.literal(true) }).strict();

export const membershipsAttentionListBody = z
  .object({ communitySlug, cursor: z.string().max(500).optional() })
  .strict();
export const membershipsAttentionResolveBody = z
  .object({ communitySlug, id: uuid, personId: uuid })
  .strict();
export const membershipsAttentionRemoveBody = byId;
export const membershipsPaymentsRefundBody = z
  .object({
    communitySlug,
    /** The request's id. */
    id: uuid,
    /** Left out, all that is left to refund. */
    amountCents: z.number().int().min(1).max(10_000_000).optional(),
  })
  .strict();
/** `id` is the membership's. */
export const membershipsPaymentsCancelRepeatBody = byId;
/** `id` is the request's. */
export const membershipsPaymentsResendReceiptBody = byId;
export const membershipsSettingsSaveBody = z
  .object({ communitySlug, pricesIncludeGst: z.boolean() })
  .strict();

export const membershipsAttentionListResponse = z
  .object({
    /** The oldest first. */
    requests: z.array(
      z
        .object({
          id: uuid,
          /** Null, with the email, when the payer was erased before the payment came. */
          name: z.string().nullable(),
          email: z.string().nullable(),
          phone: z.string().nullable(),
          planName: z.string(),
          planType: z.enum(MEMBERSHIP_PLAN_TYPES),
          startsOn: dateOnly,
          endsOn: dateOnly,
          /** What was asked. */
          amountCents: z.number().int(),
          /** 0 without a payment, and null when core doesn't know it. */
          takenCents: z.number().int().nullable(),
          paidAt: z.string().nullable(),
          refundedCents: z.number().int(),
          reason: z.enum(MEMBERSHIP_ATTENTION_REASONS),
          repeats: z.boolean(),
          canRefund: z.boolean(),
          canFinish: z.boolean(),
          canRemove: z.boolean(),
        })
        .strict(),
    ),
    nextCursor: z.string().nullable(),
    total: z.number().int(),
  })
  .strict();
export const membershipsAttentionResolveResponse = z.object({ finished: z.literal(true) }).strict();
export const membershipsAttentionRemoveResponse = z.object({ removed: z.literal(true) }).strict();
export const membershipsPaymentsRefundResponse = z
  .object({
    /** All refunds of this payment so far. */
    refundedCents: z.number().int(),
    status: z.enum(["refunded", "partly_refunded"]),
  })
  .strict();
export const membershipsPaymentsCancelRepeatResponse = z
  .object({ cancelled: z.literal(true) })
  .strict();
export const membershipsPaymentsResendReceiptResponse = z
  .object({ queued: z.literal(true) })
  .strict();
export const membershipsSettingsSaveResponse = z.object({ saved: z.literal(true) }).strict();

export type MembershipsAttentionListResponse = z.infer<typeof membershipsAttentionListResponse>;
export type MembershipsAttentionResolveResponse = z.infer<
  typeof membershipsAttentionResolveResponse
>;
export type MembershipsAttentionRemoveResponse = z.infer<typeof membershipsAttentionRemoveResponse>;
export type MembershipsPaymentsRefundResponse = z.infer<typeof membershipsPaymentsRefundResponse>;
export type MembershipsPaymentsCancelRepeatResponse = z.infer<
  typeof membershipsPaymentsCancelRepeatResponse
>;
export type MembershipsPaymentsResendReceiptResponse = z.infer<
  typeof membershipsPaymentsResendReceiptResponse
>;
export type MembershipsSettingsSaveResponse = z.infer<typeof membershipsSettingsSaveResponse>;
export type MembershipsEmailsListResponse = z.infer<typeof membershipsEmailsListResponse>;
export type MembershipsEmailsRemoveResponse = z.infer<typeof membershipsEmailsRemoveResponse>;
export type MembershipsTemplatesListResponse = z.infer<typeof membershipsTemplatesListResponse>;
export type MembershipsTemplatesSaveResponse = z.infer<typeof membershipsTemplatesSaveResponse>;
export type MembershipsTemplatesTestResponse = z.infer<typeof membershipsTemplatesTestResponse>;
export type MembershipsListResponse = z.infer<typeof membershipsListResponse>;
export type MembershipsReadResponse = z.infer<typeof membershipsReadResponse>;
export type MembershipsQuoteResponse = z.infer<typeof membershipsQuoteResponse>;
export type MembershipsCreateResponse = z.infer<typeof membershipsCreateResponse>;
export type MembershipsUpdateResponse = z.infer<typeof membershipsUpdateResponse>;
export type MembershipsRenewResponse = z.infer<typeof membershipsRenewResponse>;
export type MembershipsDeleteResponse = z.infer<typeof membershipsDeleteResponse>;
export type MembershipsPlansListResponse = z.infer<typeof membershipsPlansListResponse>;
export type MembershipsPlansCreateResponse = z.infer<typeof membershipsPlansCreateResponse>;
export type MembershipsPlansUpdateResponse = z.infer<typeof membershipsPlansUpdateResponse>;
export type MembershipsPlansDeleteResponse = z.infer<typeof membershipsPlansDeleteResponse>;
