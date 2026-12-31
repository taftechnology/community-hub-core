import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import {
  BillingNoticeMailUnavailable,
  type BillingNoticeMail,
  type PriceMoveCancelledNotice,
  type PriceMoveNotice,
  type SpecialPricingEndingNotice,
  type SpecialPricingSetNotice,
} from "@community-hub/billing";
import { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields } from "./ses-otp-mail.js";

export { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields };

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const QUESTIONS = "Questions? Reply to this email or contact support.";

class TimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "TimeoutError";
  }
}

// Only the class name of a provider error is ever logged; its message may hold the address.
function errorClassOf(error: unknown): string | undefined {
  try {
    if (!(error instanceof Error)) {
      return undefined;
    }
    const name: unknown = error.name;
    return typeof name === "string" && ERROR_CLASS.test(name) ? name : "Error";
  } catch {
    return "Error";
  }
}

// AUD cents as "AUD 220" or "AUD 220.50". Amounts are always excluding GST.
export function formatAud(minor: number): string {
  const dollars = Math.floor(minor / 100);
  const cents = minor % 100;
  const grouped = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return cents === 0 ? `AUD ${grouped}` : `AUD ${grouped}.${cents.toString().padStart(2, "0")}`;
}

// "2027-03-01" as "1 March 2027". The date is already a Sydney calendar date.
export function formatDate(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const month = match === null ? undefined : MONTHS[Number(match[2]) - 1];
  if (match === null || month === undefined) {
    throw new Error("Invalid date");
  }
  return `${Number(match[3])} ${month} ${match[1]}`;
}

// A dated percentage or amount off starts with a bill, with nothing back for the days before it. A
// custom price starts on its date, and the part period is credited (ADR 0036).
function startsWithBill(notice: SpecialPricingSetNotice): boolean {
  return notice.kind !== "custom_price";
}

function setBody(notice: SpecialPricingSetNotice): { subject: string; text: string } {
  let what: string;
  if (notice.kind === "percent_off") {
    what = `${notice.percentOff}% off`;
  } else if (notice.kind === "amount_off") {
    what = `${formatAud(notice.amountMinor ?? 0)} off each month`;
  } else {
    what = `a special price of ${formatAud(notice.amountMinor ?? 0)} per community per month`;
  }
  const start =
    notice.startsOn === null
      ? "starting with your next paid invoice"
      : startsWithBill(notice)
        ? `starting with your first paid bill on or after ${formatDate(notice.startsOn)}`
        : `starting on ${formatDate(notice.startsOn)}`;
  const months = notice.durationMonths ?? null;
  // With a start date, a discount's months count from the bill it starts with. A custom price set
  // before the client has a plan counts from its own start.
  let from = "from your first paid invoice";
  if (notice.startsOn !== null && startsWithBill(notice)) {
    from = "from that bill";
  } else if (notice.startsOn !== null && notice.beforeFirstPlan === true) {
    from = "from its start";
  }
  const end =
    notice.endsOn === null && months === null
      ? "There is no end date."
      : notice.endsOn === null
        ? `It runs for ${months} ${months === 1 ? "month" : "months"} ${from}. After that your price returns to ${formatAud(notice.listPriceMinor)} per community per month. You will not get another notice.`
        : `It ends on ${formatDate(notice.endsOn)}. After that your price returns to ${formatAud(notice.listPriceMinor)} per community per month. You will not get another notice.`;
  if (notice.beforeFirstPlan === true) {
    return beforeFirstPlanBody(notice, what, end);
  }
  return {
    subject: `Special pricing on your Community Hub ${notice.planName} plan`,
    text: [
      `Your Community Hub ${notice.planName} plan has special pricing: ${what}, shown on your invoices as "${notice.invoiceLabel}", ${start}.`,
      end,
      `Your plan covers ${notice.quantity} ${notice.quantity === 1 ? "community" : "communities"}. All amounts are excluding GST. GST is added.`,
      QUESTIONS,
    ].join("\n\n"),
  };
}

// A client with no plan yet: nothing has started and there is no invoice or plan to speak of.
function beforeFirstPlanBody(
  notice: SpecialPricingSetNotice,
  what: string,
  end: string,
): { subject: string; text: string } {
  const plan = `${notice.planName} plan`;
  // A dated discount starts with a paid bill. A dated custom price starts on its date, or with the
  // first paid invoice if a trial or a late payment puts that later.
  const where = "in Community Hub, under Settings, General Settings. It applies to that plan only.";
  const starting =
    notice.startsOn === null
      ? `It starts with your first paid invoice, after you choose the ${plan} ${where}`
      : startsWithBill(notice)
        ? `It starts with your first paid bill on or after ${formatDate(notice.startsOn)}. Choose the ${plan} ${where}`
        : `It starts on ${formatDate(notice.startsOn)}, or with your first paid invoice if that is later. Choose the ${plan} ${where}`;
  // An amount off comes off the bill once, not once for each community.
  const whose = {
    percent_off: "",
    amount_off: "The amount comes off your whole monthly bill, not off each community. ",
    custom_price: "The price is for each community. ",
  }[notice.kind];
  return {
    subject: `Special pricing for you on the Community Hub ${plan}`,
    text: [
      `We have set special pricing for you on the Community Hub ${plan}: ${what}, shown on your invoices as "${notice.invoiceLabel}".`,
      starting,
      end,
      `${whose}All amounts are excluding GST. GST is added.`,
      QUESTIONS,
    ].join("\n\n"),
  };
}

function moveBody(notice: PriceMoveNotice): { subject: string; text: string } {
  const total = notice.toAmountMinor * notice.quantity;
  return {
    subject: `Your Community Hub ${notice.planName} price is changing`,
    text: [
      `The price of your Community Hub ${notice.planName} plan changes on ${formatDate(notice.startsOn)}.`,
      `Your current price is ${formatAud(notice.fromAmountMinor)} per community per month. The new price is ${formatAud(notice.toAmountMinor)} per community per month.`,
      `Your plan covers ${notice.quantity} ${notice.quantity === 1 ? "community" : "communities"}, so the new monthly total is ${formatAud(total)}. All amounts are excluding GST. GST is added.`,
      QUESTIONS,
    ].join("\n\n"),
  };
}

function cancelledBody(notice: PriceMoveCancelledNotice): { subject: string; text: string } {
  return {
    subject: `Your Community Hub ${notice.planName} price change is cancelled`,
    text: [
      `The price change we told you about for your Community Hub ${notice.planName} plan is cancelled. Your price stays as it is.`,
      QUESTIONS,
    ].join("\n\n"),
  };
}

function endingBody(notice: SpecialPricingEndingNotice): { subject: string; text: string } {
  return {
    subject: `Special pricing on your Community Hub ${notice.planName} plan is ending`,
    text: [
      `The special pricing on your Community Hub ${notice.planName} plan ends on ${formatDate(notice.endsOn)}.`,
      `Your monthly total is now ${formatAud(notice.fromMonthlyTotalMinor)}. From that date it is ${formatAud(notice.toMonthlyTotalMinor)}. All amounts are excluding GST. GST is added.`,
      QUESTIONS,
    ].join("\n\n"),
  };
}

export function createSesBillingNoticeMail(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): BillingNoticeMail {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  async function send(to: string, body: { subject: string; text: string }): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const sesClient = options.client();
      const command = new SendEmailCommand({
        FromEmailAddress: options.from,
        Destination: { ToAddresses: [to] },
        ConfigurationSetName: options.configurationSet,
        Content: {
          Simple: {
            Subject: { Data: body.subject },
            Body: { Text: { Data: body.text } },
          },
        },
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new TimeoutError());
        }, deadlineMs);
      });

      const sendPromise = sesClient.send(command, { abortSignal: controller.signal });
      sendPromise.catch(() => {});

      await Promise.race([sendPromise, timeoutPromise]);
      clearTimeout(timer);
      options.info({ operation: "send_email", outcome: "ok" });
    } catch (error) {
      clearTimeout(timer);
      controller.abort();
      if (error instanceof TimeoutError) {
        options.info({ operation: "send_email", outcome: "timeout" });
      } else {
        const errorClass = errorClassOf(error);
        const fields: SesInfoFields = { operation: "send_email", outcome: "failed" };
        if (errorClass !== undefined) {
          fields.errorClass = errorClass;
        }
        options.info(fields);
      }
      throw new BillingNoticeMailUnavailable();
    }
  }

  return {
    sendSpecialPricingSet: (notice) => send(notice.to, setBody(notice)),
    sendPriceMoveNotice: (notice) => send(notice.to, moveBody(notice)),
    sendPriceMoveCancelled: (notice) => send(notice.to, cancelledBody(notice)),
    sendSpecialPricingEnding: (notice) => send(notice.to, endingBody(notice)),
  };
}
