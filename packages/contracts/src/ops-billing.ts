import { z } from "zod";

import { opsBillingOrganisationGetResponse, passkeyAuthenticateVerifyBody } from "./ops.js";

// Special pricing, setup fee override and price moves in the ops console (spec
// 2026-12-15-ops-special-pricing). Every route is a POST on the ops hostname with a strict JSON body.
// Every write names a ticket and carries the operator's fresh passkey, as the billing writes do
// (`continue` on a price move run is the one exception: it needs the same operator and a live
// session). No answer carries a name or an address: organisation IDs, Stripe IDs, amounts, dates and
// counts only.

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const ticketReference = z.string().regex(/^[A-Za-z0-9-]{3,32}$/);
const isoInstant = z.string().datetime({ offset: true });
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const OPS_SPECIAL_PRICE_KINDS = ["percent_off", "amount_off", "custom_price"] as const;
export const OPS_SPECIAL_PRICE_DURATIONS = ["once", "months", "forever"] as const;
export const OPS_SPECIAL_PRICE_STARTS = ["next_invoice", "on_date"] as const;
export const OPS_SPECIAL_PRICE_REASONS = [
  "partner",
  "hardship",
  "promotion",
  "migration",
  "other",
] as const;
export const OPS_SPECIAL_PRICE_STATES = [
  "waiting",
  "scheduled",
  "active",
  "ending",
  "ended",
  "cancelled",
  "failed",
] as const;
export const OPS_PRICE_MOVE_STATES = [
  "queued",
  "noticing",
  "noticed",
  "scheduled",
  "applied",
  "cancelled",
  "failed",
] as const;

// S11: the name on the client's invoice.
export const OPS_INVOICE_LABEL_PATTERN = /^[A-Za-z0-9 ]{1,40}$/;

const opsAmountMinor = z.number().int().min(1).max(10_000_000);

export const OPS_PRICE_MOVE_PLAN_KEYS = ["starter", "growth"] as const;
const planKey = z.enum(OPS_PRICE_MOVE_PLAN_KEYS);

export const opsSpecialPriceSetBody = z.strictObject({
  organisationId: uuid,
  kind: z.enum(OPS_SPECIAL_PRICE_KINDS),
  percentOff: z.number().int().min(1).max(100).nullable(),
  amountMinor: opsAmountMinor.nullable(),
  duration: z.enum(OPS_SPECIAL_PRICE_DURATIONS),
  durationMonths: z.number().int().min(2).max(36).nullable(),
  starts: z.enum(OPS_SPECIAL_PRICE_STARTS),
  startsOn: calendarDate.nullable(),
  reason: z.enum(OPS_SPECIAL_PRICE_REASONS),
  invoiceLabel: z.string().regex(OPS_INVOICE_LABEL_PATTERN),
  // The plan the special price is for: required when the client has no plan, refused when they do.
  planKey: planKey.optional(),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

const organisationWrite = {
  organisationId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
};

export const opsSpecialPriceCancelBody = z.strictObject(organisationWrite);
export const opsSpecialPriceEndBody = z.strictObject(organisationWrite);

export const OPS_SETUP_FEE_MODES = ["waive", "reduce", "clear"] as const;

export const opsSetupFeeOverrideBody = z.strictObject({
  organisationId: uuid,
  mode: z.enum(OPS_SETUP_FEE_MODES),
  // Only for `reduce`: more than 0 and less than the setup fee's list price.
  amountMinor: opsAmountMinor.nullable(),
  // Required for `waive` and `reduce`; ignored by `clear`.
  reason: z.enum(OPS_SPECIAL_PRICE_REASONS).nullable(),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsSpecialPriceSetBody = z.infer<typeof opsSpecialPriceSetBody>;
export type OpsSetupFeeOverrideBody = z.infer<typeof opsSetupFeeOverrideBody>;

// The organisation's special price as the panel shows it. `noticeSent` is the one fact the panel
// needs about the set-up email: a forever special price that went ahead without it reads "Client
// not emailed".
export const opsSpecialPriceView = z.strictObject({
  id: uuid,
  kind: z.enum(OPS_SPECIAL_PRICE_KINDS),
  percentOff: z.number().int().nullable(),
  amountMinor: z.number().int().nullable(),
  planKey: z.string(),
  duration: z.enum(OPS_SPECIAL_PRICE_DURATIONS),
  durationMonths: z.number().int().nullable(),
  starts: z.enum(OPS_SPECIAL_PRICE_STARTS),
  startsOn: calendarDate.nullable(),
  reason: z.enum(OPS_SPECIAL_PRICE_REASONS),
  invoiceLabel: z.string(),
  state: z.enum(OPS_SPECIAL_PRICE_STATES),
  failureCode: z.string().nullable(),
  endsOn: calendarDate.nullable(),
  setNoticeSentAt: isoInstant.nullable(),
  setNoticeRecipients: z.number().int().nullable(),
  endNoticeSentAt: isoInstant.nullable(),
  endNoticeRecipients: z.number().int().nullable(),
  createdAt: isoInstant,
  // What the client pays each month excluding GST with this special price, and without it.
  monthlyTotalMinor: z.number().int().nullable(),
  listMonthlyTotalMinor: z.number().int().nullable(),
});
export type OpsSpecialPriceView = z.infer<typeof opsSpecialPriceView>;

export const opsPriceMoveView = z.strictObject({
  id: uuid,
  runId: uuid.nullable(),
  planKey: z.string(),
  fromAmountMinor: z.number().int(),
  toAmountMinor: z.number().int(),
  quantity: z.number().int(),
  state: z.enum(OPS_PRICE_MOVE_STATES),
  failureCode: z.string().nullable(),
  noticeSentAt: isoInstant.nullable(),
  noticeRecipients: z.number().int().nullable(),
  startsOn: calendarDate.nullable(),
  createdAt: isoInstant,
});
export type OpsPriceMoveView = z.infer<typeof opsPriceMoveView>;

export const opsSetupFeeOverrideView = z.strictObject({
  // 0 waives the fee; null means no override.
  amountMinor: z.number().int().nullable(),
  reason: z.enum(OPS_SPECIAL_PRICE_REASONS).nullable(),
});
export type OpsSetupFeeOverrideView = z.infer<typeof opsSetupFeeOverrideView>;

// `organisations/get` with the special pricing, the setup fee override and the price move added.
export const opsBillingOrganisationDetailResponse = opsBillingOrganisationGetResponse.extend({
  specialPricing: opsSpecialPriceView.nullable(),
  setupFeeOverride: opsSetupFeeOverrideView,
  priceMove: opsPriceMoveView.nullable(),
  // The plan's current list price per community, so the console can show "on the current price".
  listPriceMinor: z.number().int().nullable(),
  onCurrentPrice: z.boolean(),
  setupFeePriceMinor: z.number().int().nullable(),
  // False for a client with no billing record. They pay by invoice, and it was never set.
  hasBillingRecord: z.boolean(),
  // The plans a special price can be for, with their list prices per community. Empty when the
  // client has a plan.
  planChoices: z.array(z.strictObject({ planKey, listPriceMinor: z.number().int().nullable() })),
});
export type OpsBillingOrganisationDetailResponse = z.infer<
  typeof opsBillingOrganisationDetailResponse
>;

export const opsSpecialPriceSetResponse = z.strictObject({
  specialPriceId: uuid,
  state: z.enum(OPS_SPECIAL_PRICE_STATES),
  // False when the set-up email was not sent. Only a forever special price goes ahead without it.
  noticeSent: z.boolean(),
});
export const opsSpecialPriceCancelResponse = z.strictObject({ cancelled: z.literal(true) });
export const opsSpecialPriceEndResponse = z.strictObject({ endsOn: calendarDate });
export const opsSetupFeeOverrideResponse = z.strictObject({
  setupFeeOverride: opsSetupFeeOverrideView,
});

// The error words these routes answer, as `{ "error": word }`.
export const OPS_SPECIAL_PRICING_ERROR_CODES = [
  "not_found",
  "invoiced",
  "invalid",
  "open_change",
  "no_plan",
  "no_plan_price",
  "no_plan_product",
  "no_subscription",
  "not_open",
  "not_active",
  "already_started",
  "fee_paid",
  "has_subscription",
  "already_current",
  "run_not_found",
  "not_run_operator",
  "nothing_to_move",
  "no_billing_contact",
  "mail_unavailable",
  "mail_claimed",
  "notice_in_progress",
  "stripe_unavailable",
  "stripe_schedule_foreign",
  "stripe_discount_foreign",
  "unavailable",
] as const;
export type OpsSpecialPricingErrorCode = (typeof OPS_SPECIAL_PRICING_ERROR_CODES)[number];

export const opsSpecialPricingErrorResponse = z.strictObject({
  error: z.enum(OPS_SPECIAL_PRICING_ERROR_CODES),
  // For `invalid`: the rule that refused, so the console can name the field.
  refusal: z.string().optional(),
});

// ---------------------------------------------------------------------------------------------
// Price moves (spec "Price moves"). `continue` is the one write with no passkey: it needs the same
// operator and a live session, and it only advances moves frozen when the run started.

export const opsPriceMoveStartBody = z.strictObject(organisationWrite);
export const opsPriceMoveCancelBody = z.strictObject(organisationWrite);

// No passkey, ticket or event, like `prices/sync`: the preview only reads.
export const opsPriceMovesPreviewBody = z.strictObject({ planKey });

export const opsPriceMoveRunStartBody = z.strictObject({
  action: z.literal("start"),
  planKey,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export const opsPriceMoveRunContinueBody = z.strictObject({
  action: z.literal("continue"),
  runId: uuid,
});
export const opsPriceMoveRunResumeBody = z.strictObject({
  action: z.literal("resume"),
  runId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export const opsPriceMoveRunBody = z.discriminatedUnion("action", [
  opsPriceMoveRunStartBody,
  opsPriceMoveRunContinueBody,
  opsPriceMoveRunResumeBody,
]);

export const opsPriceMoveCancelRunBody = z.strictObject({
  runId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const opsPriceMoveRunsListBody = z.strictObject({});

export type OpsPriceMoveRunBody = z.infer<typeof opsPriceMoveRunBody>;

export const opsPriceMoveStartResponse = z.strictObject({
  priceMoveId: uuid,
  startsOn: calendarDate,
});
export const opsPriceMoveCancelResponse = z.strictObject({
  cancelled: z.literal(true),
  // False when the "price change cancelled" email was not sent: the move is cancelled either way.
  noticeSent: z.boolean(),
});

export const opsPriceMovesPreviewResponse = z.strictObject({
  planKey,
  targetAmountMinor: z.number().int(),
  toMove: z.number().int(),
  skipped: z.strictObject({
    specialPricing: z.number().int(),
    invoiced: z.number().int(),
    openChange: z.number().int(),
    noSubscription: z.number().int(),
    alreadyCurrent: z.number().int(),
    priceUnknown: z.number().int(),
  }),
});

export const opsPriceMoveRunProgress = z.strictObject({
  total: z.number().int(),
  moved: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
  cancelled: z.number().int(),
  remaining: z.number().int(),
  done: z.boolean(),
});
export type OpsPriceMoveRunProgress = z.infer<typeof opsPriceMoveRunProgress>;

export const opsPriceMoveRunResponse = z.strictObject({
  runId: uuid,
  // The moves this call handled.
  processed: z.number().int(),
  // True when the operator event for a move could not be written and the batch stopped.
  stopped: z.boolean(),
  progress: opsPriceMoveRunProgress,
});

export const opsPriceMoveCancelRunResponse = z.strictObject({
  runId: uuid,
  cancelled: z.number().int(),
  remaining: z.number().int(),
  progress: opsPriceMoveRunProgress,
});

export const opsPriceMoveRunSummary = z.strictObject({
  id: uuid,
  planKey,
  toAmountMinor: z.number().int().nullable(),
  createdAt: isoInstant,
  finishedAt: isoInstant.nullable(),
  progress: opsPriceMoveRunProgress,
});
export const opsPriceMoveRunsListResponse = z.strictObject({
  runs: z.array(opsPriceMoveRunSummary),
});
export type OpsPriceMoveRunSummary = z.infer<typeof opsPriceMoveRunSummary>;
