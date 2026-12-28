import { z } from "zod";

// The staff routes of membership (spec 2026-12-27-membership). Every id travels in a body. No body
// takes an amount or an end date for a membership: the server works out both from the plan.

const uuid = z.string().uuid();
const communitySlug = z.string().min(1).max(100);
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const version = z.number().int().min(1);

export const MEMBERSHIP_PLAN_TYPES = ["monthly", "annual"] as const;
export const MEMBERSHIP_PLAN_STATUSES = ["draft", "published"] as const;
/** What staff see. Expired follows the date of the last term. */
export const MEMBERSHIP_STATE_VALUES = ["pending", "active", "expired", "inactive"] as const;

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
  .object({ communitySlug, id: uuid, status: z.enum(["active", "inactive"]) })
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
export const membershipsPlansListResponse = z.object({ plans: z.array(plan) }).strict();
export const membershipsPlansCreateResponse = z.object({ id: uuid }).strict();
export const membershipsPlansUpdateResponse = z.object({ updated: z.literal(true) }).strict();
export const membershipsPlansDeleteResponse = z.object({ deleted: z.literal(true) }).strict();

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
