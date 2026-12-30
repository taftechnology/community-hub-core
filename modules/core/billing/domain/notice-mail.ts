// Billing notices to an organisation's billing contacts (spec "ops-special-pricing", "The notice
// email"). The port sends one email to one address. `BillingContacts` finds the addresses: the
// holders of `billing.manage` in one organisation. Neither ever returns, logs or stores an address
// outside the send itself.

export type SpecialPriceKindForNotice = "percent_off" | "amount_off" | "custom_price";

export interface SpecialPricingSetNotice {
  readonly to: string;
  readonly planName: string;
  readonly kind: SpecialPriceKindForNotice;
  // The percentage, the amount off each monthly bill, or the custom price per community; amounts
  // are in AUD cents.
  readonly percentOff: number | null;
  readonly amountMinor: number | null;
  readonly invoiceLabel: string;
  // YYYY-MM-DD in Sydney, or null for "at your next paid invoice".
  readonly startsOn: string | null;
  // YYYY-MM-DD, or null when the date is not known yet.
  readonly endsOn: string | null;
  // The number of months it runs for, or null for "no end date". Used when `endsOn` is not known
  // yet (the client has no subscription): the email says it runs for that long from the first paid
  // invoice, and returns to the list price after.
  readonly durationMonths?: number | null;
  // The list price per community the client returns to, AUD cents.
  readonly listPriceMinor: number;
  readonly quantity: number;
  // Set for a client who has no plan yet: the price waits for them to choose that plan and pay.
  readonly beforeFirstPlan?: boolean;
}

export interface PriceMoveNotice {
  readonly to: string;
  readonly planName: string;
  readonly fromAmountMinor: number;
  readonly toAmountMinor: number;
  readonly quantity: number;
  readonly startsOn: string;
}

export interface PriceMoveCancelledNotice {
  readonly to: string;
  readonly planName: string;
}

export interface SpecialPricingEndingNotice {
  readonly to: string;
  readonly planName: string;
  readonly fromMonthlyTotalMinor: number;
  readonly toMonthlyTotalMinor: number;
  readonly endsOn: string;
}

export interface BillingNoticeMail {
  sendSpecialPricingSet(notice: SpecialPricingSetNotice): Promise<void>;
  sendPriceMoveNotice(notice: PriceMoveNotice): Promise<void>;
  sendPriceMoveCancelled(notice: PriceMoveCancelledNotice): Promise<void>;
  sendSpecialPricingEnding(notice: SpecialPricingEndingNotice): Promise<void>;
}

export interface BillingContacts {
  // The addresses of the organisation's `billing.manage` holders. Empty when there are none.
  addressesFor(organisationId: string): Promise<readonly string[]>;
}

export type BillingNoticeErrorCode = "no_billing_contact" | "mail_unavailable";

export class BillingNoticeError extends Error {
  readonly code: BillingNoticeErrorCode;

  constructor(code: BillingNoticeErrorCode) {
    super(code);
    this.name = "BillingNoticeError";
    this.code = code;
  }
}

export class BillingNoticeMailUnavailable extends Error {
  constructor(message = "billing_notice_mail_unavailable") {
    super(message);
    this.name = "BillingNoticeMailUnavailable";
  }
}

export const rejectingBillingNoticeMail: BillingNoticeMail = {
  sendSpecialPricingSet: () => Promise.reject(new BillingNoticeMailUnavailable()),
  sendPriceMoveNotice: () => Promise.reject(new BillingNoticeMailUnavailable()),
  sendPriceMoveCancelled: () => Promise.reject(new BillingNoticeMailUnavailable()),
  sendSpecialPricingEnding: () => Promise.reject(new BillingNoticeMailUnavailable()),
};
