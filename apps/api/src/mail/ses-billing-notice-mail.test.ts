import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { BillingNoticeMailUnavailable } from "@community-hub/billing";
import { describe, expect, it, vi } from "vitest";
import {
  createSesBillingNoticeMail,
  formatAud,
  formatDate,
  type SesClientLike,
  type SesInfoFields,
} from "./ses-billing-notice-mail.js";

const from = "no-reply@mail.example.test";
const configurationSet = "community-hub-billing";
const to = "treasurer@example.test";

function setup(send?: SesClientLike["send"]) {
  const commands: SendEmailCommand[] = [];
  const info: SesInfoFields[] = [];
  const client: SesClientLike = {
    send:
      send ??
      vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-billing-12345" };
      }),
  };
  const mail = createSesBillingNoticeMail({
    client: () => client,
    from,
    configurationSet,
    info: (fields) => info.push(fields),
  });
  return { mail, commands, info };
}

function textOf(command: SendEmailCommand | undefined): { subject: string; text: string } {
  const simple = command?.input.Content?.Simple;
  return { subject: simple?.Subject?.Data ?? "", text: simple?.Body?.Text?.Data ?? "" };
}

describe("formatting", () => {
  it("writes AUD cents and Sydney dates the way a person reads them", () => {
    expect(formatAud(22000)).toBe("AUD 220");
    expect(formatAud(22050)).toBe("AUD 220.50");
    expect(formatAud(5)).toBe("AUD 0.05");
    expect(formatAud(1234567)).toBe("AUD 12,345.67");
    expect(formatDate("2027-03-01")).toBe("1 March 2027");
    expect(formatDate("2027-12-31")).toBe("31 December 2027");
    expect(() => formatDate("2027-13-01")).toThrow();
  });
});

describe("createSesBillingNoticeMail", () => {
  it("the price move notice has each amount in AUD, the total, 'GST is added' and no id or link", async () => {
    const { mail, commands } = setup();
    await mail.sendPriceMoveNotice({
      to,
      planName: "Starter",
      fromAmountMinor: 20000,
      toAmountMinor: 22000,
      quantity: 3,
      startsOn: "2027-03-01",
    });
    expect(commands).toHaveLength(1);
    const command = commands[0];
    expect(command?.input).toMatchObject({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      ConfigurationSetName: configurationSet,
    });
    const { subject, text } = textOf(command);
    expect(subject).toContain("Starter");
    for (const part of [
      "Your current price is AUD 200 per community per month.",
      "The new price is AUD 220 per community per month.",
      "AUD 660",
      "1 March 2027",
      "3 communities",
      "GST is added",
    ]) {
      expect(text).toContain(part);
    }
    expect(text).toContain("Questions? Reply to this email or contact support.");
    expect(text).not.toMatch(/https?:|[0-9a-f]{8}-[0-9a-f]{4}-|price_|sub_|cus_|org_/i);
  });

  it("the special pricing notice says the kind, the label, the start and the end, and GST is added", async () => {
    const { mail, commands } = setup();
    await mail.sendSpecialPricingSet({
      to,
      planName: "Growth",
      kind: "percent_off",
      percentOff: 20,
      amountMinor: null,
      invoiceLabel: "Partner discount",
      startsOn: null,
      endsOn: "2027-06-30",
      listPriceMinor: 30000,
      quantity: 1,
    });
    await mail.sendSpecialPricingSet({
      to,
      planName: "Growth",
      kind: "custom_price",
      percentOff: null,
      amountMinor: 15000,
      invoiceLabel: "Hardship",
      startsOn: "2027-01-15",
      endsOn: null,
      listPriceMinor: 30000,
      quantity: 2,
    });
    const first = textOf(commands[0]).text;
    for (const part of [
      "20% off",
      "Partner discount",
      "next paid invoice",
      "30 June 2027",
      "AUD 300",
      "GST is added",
      "1 community",
    ]) {
      expect(first).toContain(part);
    }
    const second = textOf(commands[1]).text;
    for (const part of ["AUD 150", "Hardship", "15 January 2027", "no end date", "GST is added"]) {
      expect(second.toLowerCase()).toContain(part.toLowerCase());
    }
    expect(`${first}${second}`).not.toMatch(/https?:|price_|sub_|cus_/i);
  });

  it("a time-limited price with no date yet says how long it runs from the first paid invoice", async () => {
    const { mail, commands } = setup();
    await mail.sendSpecialPricingSet({
      to,
      planName: "Starter",
      kind: "percent_off",
      percentOff: 50,
      amountMinor: null,
      invoiceLabel: "Migration",
      startsOn: null,
      endsOn: null,
      durationMonths: 6,
      listPriceMinor: 20000,
      quantity: 1,
    });
    const text = textOf(commands[0]).text;
    expect(text).toContain("6 months from your first paid invoice");
    expect(text).toContain("AUD 200");
    expect(text.toLowerCase()).not.toContain("no end date");
  });

  it("the amount-off notice reads 'AUD X off each month'", async () => {
    const { mail, commands } = setup();
    await mail.sendSpecialPricingSet({
      to,
      planName: "Starter",
      kind: "amount_off",
      percentOff: null,
      amountMinor: 5000,
      invoiceLabel: "Promotion",
      startsOn: null,
      endsOn: null,
      listPriceMinor: 20000,
      quantity: 1,
    });
    expect(textOf(commands[0]).text).toContain("AUD 50 off each month");
  });

  // With a plan: a custom price and anything without a date read as before, byte for byte. A dated
  // discount has its own words.
  it.each([
    [
      "a percentage from the next invoice with an end date",
      { startsOn: null, endsOn: "2027-06-30", durationMonths: 6, quantity: 1 },
      {
        first: "starting with your next paid invoice.",
        end: "It ends on 30 June 2027. After that your price returns to AUD 200 per community per month. You will not get another notice.",
        covers: "Your plan covers 1 community.",
      },
    ],
    [
      "a start date with no end",
      { startsOn: "2027-02-01", endsOn: null, durationMonths: null, quantity: 2 },
      {
        first: "starting with your first paid bill on or after 1 February 2027.",
        end: "There is no end date.",
        covers: "Your plan covers 2 communities.",
      },
    ],
    [
      "a start date and a length with no end date yet",
      { startsOn: "2027-02-01", endsOn: null, durationMonths: 6, quantity: 1 },
      {
        first: "starting with your first paid bill on or after 1 February 2027.",
        end: "It runs for 6 months from that bill. After that your price returns to AUD 200 per community per month. You will not get another notice.",
        covers: "Your plan covers 1 community.",
      },
    ],
    [
      "a custom price with a start date and no end date yet, worded as before",
      {
        kind: "custom_price" as const,
        percentOff: null,
        amountMinor: 15000,
        startsOn: "2027-02-01",
        endsOn: null,
        durationMonths: 6,
        quantity: 1,
      },
      {
        what: "a special price of AUD 150 per community per month",
        first: "starting on 1 February 2027.",
        end: "It runs for 6 months from your first paid invoice. After that your price returns to AUD 200 per community per month. You will not get another notice.",
        covers: "Your plan covers 1 community.",
      },
    ],
    [
      "an amount off with a start date",
      {
        kind: "amount_off" as const,
        percentOff: null,
        amountMinor: 5000,
        startsOn: "2027-02-01",
        endsOn: "2027-08-15",
        durationMonths: 6,
        quantity: 1,
      },
      {
        what: "AUD 50 off each month",
        first: "starting with your first paid bill on or after 1 February 2027.",
        end: "It ends on 15 August 2027. After that your price returns to AUD 200 per community per month. You will not get another notice.",
        covers: "Your plan covers 1 community.",
      },
    ],
    [
      "a custom price with a start date, worded as before",
      {
        kind: "custom_price" as const,
        percentOff: null,
        amountMinor: 15000,
        startsOn: "2027-02-01",
        endsOn: "2027-08-15",
        durationMonths: 6,
        quantity: 1,
      },
      {
        what: "a special price of AUD 150 per community per month",
        first: "starting on 1 February 2027.",
        end: "It ends on 15 August 2027. After that your price returns to AUD 200 per community per month. You will not get another notice.",
        covers: "Your plan covers 1 community.",
      },
    ],
    [
      "a length with no date yet",
      { startsOn: null, endsOn: null, durationMonths: 1, quantity: 1, beforeFirstPlan: false },
      {
        first: "starting with your next paid invoice.",
        end: "It runs for 1 month from your first paid invoice. After that your price returns to AUD 200 per community per month. You will not get another notice.",
        covers: "Your plan covers 1 community.",
      },
    ],
  ])("says exactly this to a client with a plan: %s", async (_name, over, expected) => {
    const { mail, commands } = setup();
    await mail.sendSpecialPricingSet({
      to,
      planName: "Starter",
      kind: "percent_off",
      percentOff: 50,
      amountMinor: null,
      invoiceLabel: "Partner price",
      listPriceMinor: 20000,
      ...over,
    });
    expect(textOf(commands[0])).toEqual({
      subject: "Special pricing on your Community Hub Starter plan",
      text: [
        `Your Community Hub Starter plan has special pricing: ${"what" in expected ? expected.what : "50% off"}, shown on your invoices as "Partner price", ${expected.first}`,
        expected.end,
        `${expected.covers} All amounts are excluding GST. GST is added.`,
        "Questions? Reply to this email or contact support.",
      ].join("\n\n"),
    });
  });

  describe("special pricing set before the client has a plan", () => {
    const kinds = [
      ["percent_off", { percentOff: 50, amountMinor: null }, "50% off", ""],
      [
        "amount_off",
        { percentOff: null, amountMinor: 5000 },
        "AUD 50 off each month",
        "The amount comes off your whole monthly bill, not off each community. ",
      ],
      [
        "custom_price",
        { percentOff: null, amountMinor: 15000 },
        "a special price of AUD 150 per community per month",
        "The price is for each community. ",
      ],
    ] as const;
    const after =
      "After that your price returns to AUD 200 per community per month. You will not get another notice.";
    const starts = [
      [
        "no start date",
        null,
        "It starts with your first paid invoice, after you choose the Starter plan in Community Hub, under Settings, General Settings. It applies to that plan only.",
        "from your first paid invoice",
      ],
      [
        "a start date",
        "2027-02-01",
        "It starts on 1 February 2027, or with your first paid invoice if that is later. Choose the Starter plan in Community Hub, under Settings, General Settings. It applies to that plan only.",
        "from its start",
      ],
    ] as const;
    const durations = [
      ["once", 1, "1 month"],
      ["for 6 months", 6, "6 months"],
      ["with no end", null, null],
    ] as const;
    const cases = kinds.flatMap(([kind, amounts, what, whose]) =>
      durations.flatMap(([length, durationMonths, runs]) =>
        starts.map(([start, startsOn, starting, from]) => ({
          name: `${kind}, ${length}, ${start}`,
          notice: { kind, ...amounts, durationMonths, startsOn },
          what,
          whose,
          // A dated discount starts with a bill; a custom price credits the part period.
          starting:
            startsOn !== null && kind !== "custom_price"
              ? "It starts with your first paid bill on or after 1 February 2027. Choose the Starter plan in Community Hub, under Settings, General Settings. It applies to that plan only."
              : starting,
          end:
            runs === null
              ? "There is no end date."
              : `It runs for ${runs} ${startsOn !== null && kind !== "custom_price" ? "from that bill" : from}. ${after}`,
        })),
      ),
    );

    it.each(cases)("$name", async ({ notice, what, whose, starting, end }) => {
      const { mail, commands } = setup();
      await mail.sendSpecialPricingSet({
        to,
        planName: "Starter",
        invoiceLabel: "Partner price",
        endsOn: null,
        listPriceMinor: 20000,
        quantity: 1,
        beforeFirstPlan: true,
        ...notice,
      });
      expect(textOf(commands[0])).toEqual({
        subject: "Special pricing for you on the Community Hub Starter plan",
        text: [
          `We have set special pricing for you on the Community Hub Starter plan: ${what}, shown on your invoices as "Partner price".`,
          starting,
          end,
          `${whose}All amounts are excluding GST. GST is added.`,
          "Questions? Reply to this email or contact support.",
        ].join("\n\n"),
      });
    });
  });

  it("the cancelled and ending notices carry the amounts and no id", async () => {
    const { mail, commands } = setup();
    await mail.sendPriceMoveCancelled({ to, planName: "Starter" });
    await mail.sendSpecialPricingEnding({
      to,
      planName: "Starter",
      fromMonthlyTotalMinor: 16000,
      toMonthlyTotalMinor: 20000,
      endsOn: "2027-06-30",
    });
    expect(textOf(commands[0]).text).toContain("cancelled");
    const ending = textOf(commands[1]).text;
    for (const part of ["AUD 160", "AUD 200", "30 June 2027", "GST is added"]) {
      expect(ending).toContain(part);
    }
    expect(`${textOf(commands[0]).text}${ending}`).not.toMatch(/https?:|price_|sub_|cus_/i);
  });

  it("answers BillingNoticeMailUnavailable and logs no address when SES fails", async () => {
    class ProviderError extends Error {
      constructor() {
        super(`could not deliver to ${to}`);
        this.name = "MessageRejected";
      }
    }
    const { mail, info } = setup(async () => {
      throw new ProviderError();
    });
    const error = await mail
      .sendPriceMoveCancelled({ to, planName: "Starter" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BillingNoticeMailUnavailable);
    expect((error as Error).message).not.toContain("example.test");
    expect(info).toEqual([
      { operation: "send_email", outcome: "failed", errorClass: "MessageRejected" },
    ]);
    expect(JSON.stringify(info)).not.toContain("example.test");
  });

  it("logs a timeout without the address", async () => {
    vi.useFakeTimers();
    try {
      const info: SesInfoFields[] = [];
      const mail = createSesBillingNoticeMail({
        client: () => ({ send: () => new Promise(() => {}) }),
        from,
        configurationSet,
        deadlineMs: 50,
        info: (fields) => info.push(fields),
      });
      const result = mail
        .sendPriceMoveCancelled({ to, planName: "Starter" })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await result).toBeInstanceOf(BillingNoticeMailUnavailable);
      expect(info).toEqual([{ operation: "send_email", outcome: "timeout" }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
