import { GivingError, PAYMENT_NOT_SUCCEEDED } from "@community-hub/giving";
import { PAYMENT_ERROR_CODES, PaymentError } from "@community-hub/payments";

/**
 * What a request's log line adds when the payments provider is why it failed, so that a revoked
 * key, an unknown payment and an outage can be told apart. The value is one of a fixed set, never
 * anything the error itself says.
 */
export function providerLogFields(error: unknown): { errorCode?: string } {
  const checkFailed = error instanceof GivingError && error.code === "provider_unavailable";
  if (!checkFailed && !(error instanceof PaymentError)) {
    return {};
  }
  const cause: unknown = checkFailed ? error.cause : error;
  if (cause === PAYMENT_NOT_SUCCEEDED) {
    return { errorCode: "PAYMENT_NOT_SUCCEEDED" };
  }
  return cause instanceof PaymentError && PAYMENT_ERROR_CODES.includes(cause.code)
    ? { errorCode: cause.code.toUpperCase() }
    : { errorCode: "PROVIDER_UNKNOWN" };
}
