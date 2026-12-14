import { GIFT_MAX_CENTS, GIFT_MIN_CENTS, takesGifts } from "./campaign.js";

export const CHECKOUT_FREQUENCIES = ["once", "week", "month", "year"] as const;
export type CheckoutFrequency = (typeof CHECKOUT_FREQUENCIES)[number];

/** What a failed public checkout check is called. The route turns each into a status and a code. */
export const CHECKOUT_REFUSALS = [
  "campaign_not_found",
  "campaign_closed",
  "payments_not_ready",
  "amount_out_of_range",
  "recurring_not_allowed",
  "splits_invalid",
] as const;
export type CheckoutRefusalCode = (typeof CHECKOUT_REFUSALS)[number];

export class CheckoutRefusal extends Error {
  readonly code: CheckoutRefusalCode;

  constructor(code: CheckoutRefusalCode) {
    super(code);
    this.name = "CheckoutRefusal";
    this.code = code;
  }
}

export interface CheckoutCampaign {
  readonly status: "active" | "inactive";
  readonly goalCents: number | null;
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly allowRecurring: boolean;
  readonly splitNames: readonly string[];
}

export interface CheckoutSplitInput {
  readonly name: string;
  readonly cents: number;
}

export interface CheckoutInput {
  readonly amountCents: number;
  readonly frequency: CheckoutFrequency;
  readonly splits: readonly CheckoutSplitInput[] | undefined;
}

/**
 * The checks of the spec's "Checkout", in order, from the campaign on: Active and started,
 * payments Ready, the amount from A$1 to A$100,000, a recurring frequency only if the campaign
 * allows it, and splits that name the campaign's own splits and add up. The first failure throws.
 * Returns the splits to store, or null when the gift names none.
 */
export function checkCheckout(
  campaign: CheckoutCampaign,
  paymentsReady: boolean,
  input: CheckoutInput,
  today: string,
): CheckoutSplitInput[] | null {
  if (!takesGifts(campaign, today)) {
    throw new CheckoutRefusal("campaign_closed");
  }
  if (!paymentsReady) {
    throw new CheckoutRefusal("payments_not_ready");
  }
  if (
    !Number.isInteger(input.amountCents) ||
    input.amountCents < GIFT_MIN_CENTS ||
    input.amountCents > GIFT_MAX_CENTS
  ) {
    throw new CheckoutRefusal("amount_out_of_range");
  }
  if (input.frequency !== "once" && !campaign.allowRecurring) {
    throw new CheckoutRefusal("recurring_not_allowed");
  }
  if (input.splits === undefined || input.splits.length === 0) {
    return null;
  }
  const known = new Set(campaign.splitNames);
  const seen = new Set<string>();
  let total = 0;
  for (const split of input.splits) {
    if (
      !known.has(split.name) ||
      seen.has(split.name) ||
      !Number.isInteger(split.cents) ||
      split.cents < 1
    ) {
      throw new CheckoutRefusal("splits_invalid");
    }
    seen.add(split.name);
    total += split.cents;
  }
  if (total !== input.amountCents) {
    throw new CheckoutRefusal("splits_invalid");
  }
  return input.splits.map((s) => ({ name: s.name, cents: s.cents }));
}
