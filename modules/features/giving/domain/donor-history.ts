import { donationStatus } from "./donation.js";
import { GivingError } from "./error.js";

/** The three statuses the app's "My giving" knows. */
export type DonorGiftStatus = "completed" | "refunded" | "processing";

export interface DonorGiftView {
  readonly status: DonorGiftStatus;
  /** Cents, after any part refund. A gift with nothing left shows its original amount. */
  readonly amountCents: number;
}

/**
 * What a donor's own history shows for one ledger row (app giving spec, "Donation history"). Only
 * gifts that were paid at some point have a view; any other status is refused.
 */
export function donorGiftView(payment: {
  status: string;
  amountCents: number;
  refundedCents: number;
}): DonorGiftView {
  let status: DonorGiftStatus;
  switch (donationStatus(payment)) {
    case "paid":
    case "partly_refunded":
      status = "completed";
      break;
    case "refunded":
      status = "refunded";
      break;
    case "review":
    case "disputed":
      status = "processing";
      break;
    default:
      throw new GivingError("invalid_input");
  }
  const net = payment.amountCents - payment.refundedCents;
  return {
    status,
    amountCents: status === "refunded" || net <= 0 ? payment.amountCents : net,
  };
}
