import { z } from "zod";

const slug = z.string().min(1);
const planKey = z
  .string()
  .min(1)
  .regex(/^[a-z][a-z0-9_]{1,31}$/);

export const checkoutBody = z
  .object({
    communitySlug: slug,
    planKey: planKey,
  })
  .strict();

export const portalBody = z
  .object({
    communitySlug: slug,
  })
  .strict();

export const statusBody = z
  .object({
    communitySlug: slug,
  })
  .strict();

export const plansBody = z
  .object({
    communitySlug: slug,
  })
  .strict();

export const plansResponse = z
  .object({
    plans: z.array(
      z
        .object({
          key: z.string(),
          trialAvailable: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

export const urlResponse = z
  .object({
    url: z.string(),
  })
  .strict();

export const checkoutResponse = urlResponse;

// A 409 from checkout with this body means a sign-up is open or just finished. An empty 409 means
// the account already has a subscription.
export const checkoutConflictResponse = z
  .object({
    error: z.enum(["checkout_open", "checkout_busy"]),
  })
  .strict();
export const portalResponse = urlResponse;

export const billingStateSchema = z.enum([
  "invoiced",
  "none",
  "ok",
  "retrying",
  "grace",
  "read_only",
]);

export const bannerStatusResponse = z
  .object({
    state: billingStateSchema,
    trial_end: z.string().nullable(),
    grace_until: z.string().nullable(),
    canView: z.boolean(),
    canManage: z.boolean(),
  })
  .strict();

// Special pricing as the client sees it. `endsOn` is a Sydney calendar date, or null for one with no
// end ("ongoing"). Nothing here names the operator, the reason or the ticket.
export const statusSpecialPricing = z
  .object({
    invoiceLabel: z.string(),
    kind: z.enum(["percent_off", "amount_off", "custom_price"]),
    percentOff: z.number().int().nullable(),
    amountMinor: z.number().int().nullable(),
    endsOn: z.string().nullable(),
  })
  .strict();

// A scheduled price change: the new monthly price per community, excluding GST, from `startsOn`.
export const statusPriceChange = z
  .object({
    newPricePerCommunityMinor: z.number().int(),
    startsOn: z.string(),
  })
  .strict();

export const fullStatusResponse = z
  .object({
    state: billingStateSchema,
    planKey: z.string().nullable(),
    quantity: z.number().int().nullable(),
    current_period_end: z.string().nullable(),
    trial_end: z.string().nullable(),
    grace_until: z.string().nullable(),
    canView: z.boolean(),
    canManage: z.boolean(),
    specialPricing: statusSpecialPricing.optional(),
    priceChange: statusPriceChange.optional(),
  })
  .strict();

export const statusResponse = z.union([fullStatusResponse, bannerStatusResponse]);
