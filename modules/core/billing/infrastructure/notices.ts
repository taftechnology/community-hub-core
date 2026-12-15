import {
  BillingNoticeError,
  type BillingContacts,
  type BillingNoticeMail,
  type PriceMoveCancelledNotice,
  type PriceMoveNotice,
  type SpecialPricingEndingNotice,
  type SpecialPricingSetNotice,
} from "../domain/notice-mail.js";

export interface NoticeLogFields {
  readonly kind: string;
  readonly recipients: number;
  readonly failed: number;
  readonly errorClass?: string;
}

export interface BillingNotices {
  specialPricingSet(
    organisationId: string,
    notice: Omit<SpecialPricingSetNotice, "to">,
  ): Promise<NoticeResult>;
  priceMoveNotice(
    organisationId: string,
    notice: Omit<PriceMoveNotice, "to">,
  ): Promise<NoticeResult>;
  priceMoveCancelled(
    organisationId: string,
    notice: Omit<PriceMoveCancelledNotice, "to">,
  ): Promise<NoticeResult>;
  specialPricingEnding(
    organisationId: string,
    notice: Omit<SpecialPricingEndingNotice, "to">,
  ): Promise<NoticeResult>;
}

// A count only: never an address.
export interface NoticeResult {
  readonly recipients: number;
}

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

// Only the class name of a provider error is ever logged; its message may hold the address.
function errorClassOf(error: unknown): string {
  try {
    if (error instanceof Error && typeof error.name === "string" && ERROR_CLASS.test(error.name)) {
      return error.name;
    }
  } catch {
    // fall through
  }
  return "Error";
}

/**
 * Sends one notice email to each of the organisation's billing contacts. With no contact it throws
 * `no_billing_contact` and sends nothing. If any send fails it throws `mail_unavailable`: a notice
 * counts as sent only when every contact was reached, and a retry sends to everyone again. The
 * result is the number of contacts reached. The log gets the kind and counts, never an address.
 */
export function createBillingNotices(deps: {
  contacts: BillingContacts;
  mail: BillingNoticeMail;
  log?: (fields: NoticeLogFields) => void;
}): BillingNotices {
  async function send<N>(
    kind: string,
    organisationId: string,
    notice: N,
    one: (to: string, notice: N) => Promise<void>,
  ): Promise<NoticeResult> {
    let addresses: readonly string[];
    try {
      addresses = [...new Set(await deps.contacts.addressesFor(organisationId))];
    } catch (error) {
      deps.log?.({ kind, recipients: 0, failed: 0, errorClass: errorClassOf(error) });
      throw new BillingNoticeError("mail_unavailable");
    }
    if (addresses.length === 0) {
      deps.log?.({ kind, recipients: 0, failed: 0 });
      throw new BillingNoticeError("no_billing_contact");
    }
    let sent = 0;
    let failed = 0;
    let errorClass: string | undefined;
    for (const to of addresses) {
      try {
        await one(to, notice);
        sent += 1;
      } catch (error) {
        failed += 1;
        errorClass = errorClassOf(error);
      }
    }
    deps.log?.({
      kind,
      recipients: sent,
      failed,
      ...(errorClass === undefined ? {} : { errorClass }),
    });
    if (failed > 0) {
      throw new BillingNoticeError("mail_unavailable");
    }
    return { recipients: sent };
  }

  return {
    specialPricingSet: (organisationId, notice) =>
      send("special_pricing_set", organisationId, notice, (to, n) =>
        deps.mail.sendSpecialPricingSet({ ...n, to }),
      ),
    priceMoveNotice: (organisationId, notice) =>
      send("price_move_notice", organisationId, notice, (to, n) =>
        deps.mail.sendPriceMoveNotice({ ...n, to }),
      ),
    priceMoveCancelled: (organisationId, notice) =>
      send("price_move_cancelled", organisationId, notice, (to, n) =>
        deps.mail.sendPriceMoveCancelled({ ...n, to }),
      ),
    specialPricingEnding: (organisationId, notice) =>
      send("special_pricing_ending", organisationId, notice, (to, n) =>
        deps.mail.sendSpecialPricingEnding({ ...n, to }),
      ),
  };
}
