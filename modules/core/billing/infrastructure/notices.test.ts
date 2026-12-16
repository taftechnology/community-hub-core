import { describe, expect, it, vi } from "vitest";

import {
  BillingNoticeError,
  BillingNoticeMailUnavailable,
  type BillingContacts,
  type BillingNoticeMail,
} from "../domain/notice-mail.js";
import { createBillingNotices, type NoticeLogFields } from "./notices.js";

const ORG = "11111111-1111-4111-8111-111111111111";
const A = "treasurer.one@example.test";
const B = "treasurer.two@example.test";

function mailSpy(failFor: readonly string[] = []) {
  const sent: { to: string; method: string }[] = [];
  const make = (method: string) => async (notice: { to: string }) => {
    if (failFor.includes(notice.to)) {
      throw new BillingNoticeMailUnavailable(`could not reach ${notice.to}`);
    }
    sent.push({ to: notice.to, method });
  };
  const mail: BillingNoticeMail = {
    sendSpecialPricingSet: make("set"),
    sendPriceMoveNotice: make("move"),
    sendPriceMoveCancelled: make("cancelled"),
    sendSpecialPricingEnding: make("ending"),
  };
  return { mail, sent };
}

function contacts(addresses: readonly string[]): BillingContacts {
  return { addressesFor: async () => addresses };
}

const MOVE = {
  planName: "Starter",
  fromAmountMinor: 20000,
  toAmountMinor: 22000,
  quantity: 2,
  startsOn: "2027-03-01",
};

describe("createBillingNotices", () => {
  it("sends one email to each recipient and returns a count only", async () => {
    const { mail, sent } = mailSpy();
    const notices = createBillingNotices({ contacts: contacts([A, B]), mail });
    const result = await notices.priceMoveNotice(ORG, MOVE);
    expect(result).toEqual({ recipients: 2 });
    expect(sent).toEqual([
      { to: A, method: "move" },
      { to: B, method: "move" },
    ]);
    expect(JSON.stringify(result)).not.toContain("example.test");
  });

  it("sends each of the four notices through its own method", async () => {
    const { mail, sent } = mailSpy();
    const notices = createBillingNotices({ contacts: contacts([A]), mail });
    await notices.specialPricingSet(ORG, {
      planName: "Starter",
      kind: "percent_off",
      percentOff: 20,
      amountMinor: null,
      invoiceLabel: "Partner discount",
      startsOn: null,
      endsOn: "2027-06-30",
      listPriceMinor: 20000,
      quantity: 1,
    });
    await notices.priceMoveNotice(ORG, MOVE);
    await notices.priceMoveCancelled(ORG, { planName: "Starter" });
    await notices.specialPricingEnding(ORG, {
      planName: "Starter",
      fromMonthlyTotalMinor: 16000,
      toMonthlyTotalMinor: 20000,
      endsOn: "2027-06-30",
    });
    expect(sent.map((s) => s.method)).toEqual(["set", "move", "cancelled", "ending"]);
  });

  it("sends once to an address that is listed twice", async () => {
    const { mail, sent } = mailSpy();
    const notices = createBillingNotices({ contacts: contacts([A, A]), mail });
    expect(await notices.priceMoveNotice(ORG, MOVE)).toEqual({ recipients: 1 });
    expect(sent).toHaveLength(1);
  });

  it("answers no_billing_contact and sends nothing when nobody holds billing.manage", async () => {
    const { mail, sent } = mailSpy();
    const notices = createBillingNotices({ contacts: contacts([]), mail });
    await expect(notices.priceMoveNotice(ORG, MOVE)).rejects.toMatchObject({
      name: "BillingNoticeError",
      code: "no_billing_contact",
    });
    expect(sent).toEqual([]);
  });

  it("answers mail_unavailable when every send fails", async () => {
    const { mail } = mailSpy([A, B]);
    const notices = createBillingNotices({ contacts: contacts([A, B]), mail });
    await expect(notices.priceMoveNotice(ORG, MOVE)).rejects.toMatchObject({
      code: "mail_unavailable",
    });
  });

  it("does not count a notice as sent when any one recipient's send fails", async () => {
    const { mail, sent } = mailSpy([A]);
    const notices = createBillingNotices({ contacts: contacts([A, B]), mail });
    await expect(notices.priceMoveNotice(ORG, MOVE)).rejects.toMatchObject({
      code: "mail_unavailable",
    });
    // The other recipient was still tried; a retry sends to everyone again.
    expect(sent).toEqual([{ to: B, method: "move" }]);
  });

  it("answers mail_unavailable when the contact lookup fails", async () => {
    const { mail } = mailSpy();
    const notices = createBillingNotices({
      contacts: {
        addressesFor: async () => {
          throw new Error(`lookup failed for ${A}`);
        },
      },
      mail,
    });
    const error = await notices.priceMoveNotice(ORG, MOVE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BillingNoticeError);
    expect((error as BillingNoticeError).code).toBe("mail_unavailable");
    expect((error as BillingNoticeError).message).not.toContain(A);
  });

  it("never puts an address in the log, on success or failure", async () => {
    const log = vi.fn<(fields: NoticeLogFields) => void>();
    const ok = createBillingNotices({ contacts: contacts([A, B]), mail: mailSpy().mail, log });
    await ok.priceMoveNotice(ORG, MOVE);
    const failing = createBillingNotices({
      contacts: contacts([A, B]),
      mail: mailSpy([A, B]).mail,
      log,
    });
    await failing.priceMoveNotice(ORG, MOVE).catch(() => undefined);
    const lookup = createBillingNotices({
      contacts: {
        addressesFor: async () => {
          throw new Error(`lookup failed for ${A}`);
        },
      },
      mail: mailSpy().mail,
      log,
    });
    await lookup.priceMoveNotice(ORG, MOVE).catch(() => undefined);
    const none = createBillingNotices({ contacts: contacts([]), mail: mailSpy().mail, log });
    await none.priceMoveNotice(ORG, MOVE).catch(() => undefined);

    expect(log).toHaveBeenCalled();
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain("example.test");
    expect(logged).not.toContain("@");
    expect(logged).not.toContain(ORG);
    expect(log.mock.calls[0]?.[0]).toEqual({ kind: "price_move_notice", recipients: 2, failed: 0 });
  });
});
