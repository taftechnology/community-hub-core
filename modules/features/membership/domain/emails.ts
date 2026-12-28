// The three emails to members: their first words, when each is due, and how one is put together.

import { addMonths, daysBetween } from "./dates.js";
import { MembershipError, UnknownFillInsError } from "./error.js";
import { fillIn, fillValues, unknownFillIns, type FillIn } from "./fill-ins.js";
import { line, paragraph } from "./text.js";
import type { EmailKind } from "./values.js";

export const MAX_EMAIL_SUBJECT = 150;
export const MAX_EMAIL_BODY = 10_000;
/** How long before the end the renewal email goes. */
export const RENEWAL_DAYS = 30;
/** A term of this many days or fewer is told only `SHORT_RENEWAL_DAYS` before. */
export const SHORT_TERM_DAYS = 60;
export const SHORT_RENEWAL_DAYS = 5;
/** The expired email goes no later than this many days after the end. */
export const EXPIRED_DAYS = 7;
export const WELCOME_HOURS = 48;
/** Renewal and Expired wait for this hour of the community's own day. */
export const EMAILS_FROM_HOUR = 8;
/** How many lines of the log one page holds. */
export const EMAILS_PAGE = 50;

export interface EmailWords {
  readonly subject: string;
  readonly body: string;
}

export const DEFAULT_TEMPLATES: Record<EmailKind, EmailWords> = {
  welcome: {
    subject: "Welcome to Our Community!",
    body: "Dear {{member_name}},\n\nWelcome to our community! We're thrilled to have you join us.\n\nYour membership details:\n- Membership Number: {{membership_number}}\n- Start Date: {{start_date}}\n\nThank you for being part of our community!",
  },
  renewal: {
    subject: "Your Membership Renewal is Due",
    body: "Dear {{member_name}},\n\nThis is a friendly reminder that your membership is due for renewal on {{renewal_date}}.\n\nTo continue enjoying all the benefits of our community, please renew your membership.\n\nThank you!",
  },
  expired: {
    subject: "Your Membership Has Expired",
    body: "Dear {{member_name}},\n\nWe notice that your membership expired on {{expiration_date}}.\n\nWe'd love to have you continue as part of our community. Please renew your membership to continue enjoying all the benefits.\n\nThank you!",
  },
};

/**
 * The subject on one line and the text with its line breaks. `UnknownFillInsError` names each
 * `{{…}}` that is not a fill-in.
 */
export function parseTemplate(input: EmailWords): EmailWords {
  const subject = line(input.subject, MAX_EMAIL_SUBJECT);
  const body = paragraph(input.body, MAX_EMAIL_BODY);
  if (subject === null || body === null) {
    throw new MembershipError("invalid_input");
  }
  const unknown = unknownFillIns(`${subject}\n${body}`);
  if (unknown.length > 0) {
    throw new UnknownFillInsError(unknown);
  }
  return { subject, body };
}

/** How many days before its end a term's renewal email is due. */
export function renewalLead(startsOn: string, endsOn: string): number {
  return daysBetween(startsOn, endsOn) + 1 <= SHORT_TERM_DAYS ? SHORT_RENEWAL_DAYS : RENEWAL_DAYS;
}

/** Made-up details for "Send me a test". */
export function sampleValues(today: string): Record<FillIn, string> {
  const end = new Date(`${addMonths(today, 12)}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  return fillValues({
    memberName: "Alex Sample",
    membershipNumber: 1,
    startsOn: today,
    endsOn: end.toISOString().slice(0, 10),
  });
}

export function closingLine(canReply: boolean): string {
  return canReply
    ? "To stop emails about your membership, reply to this email."
    : "To stop emails about your membership, contact the community.";
}

/** The plain-text email: the filled words, who sent it, and how to stop these emails. */
export function composeEmail(input: {
  readonly words: EmailWords;
  readonly values: Record<FillIn, string>;
  readonly communityName: string;
  readonly postalAddress: string | null;
  /** True when a reply reaches the community. */
  readonly canReply: boolean;
}): { subject: string; text: string } {
  const signature = [input.communityName, input.postalAddress].filter((part) => part !== null);
  return {
    subject: fillIn(input.words.subject, input.values),
    text: `${fillIn(input.words.body, input.values)}\n\n--\n${signature.join("\n")}\n\n${closingLine(input.canReply)}\n`,
  };
}
