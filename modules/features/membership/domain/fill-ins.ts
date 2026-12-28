// The words staff may put in an email's subject or text.

import { addDays, longDate } from "./dates.js";
import { formatMembershipNumber } from "./membership.js";

export const FILL_INS = [
  "member_name",
  "membership_number",
  "start_date",
  "renewal_date",
  "expiration_date",
] as const;
export type FillIn = (typeof FILL_INS)[number];

const FILL_RE = /\{\{([^{}]*)\}\}/g;

function isFillIn(name: string): name is FillIn {
  return (FILL_INS as readonly string[]).includes(name);
}

/** Every `{{…}}` that is not a fill-in, as written, once each. */
export function unknownFillIns(text: string): string[] {
  const unknown = [...text.matchAll(FILL_RE)].filter((match) => !isFillIn(match[1] ?? ""));
  return [...new Set(unknown.map((match) => match[0]))];
}

/** What each fill-in stands for, from the last term. */
export function fillValues(input: {
  readonly memberName: string;
  readonly membershipNumber: number;
  readonly startsOn: string;
  readonly endsOn: string;
}): Record<FillIn, string> {
  return {
    member_name: input.memberName,
    membership_number: formatMembershipNumber(input.membershipNumber),
    start_date: longDate(input.startsOn),
    renewal_date: longDate(addDays(input.endsOn, 1)),
    expiration_date: longDate(input.endsOn),
  };
}

/** One pass over the text, so a value that looks like a fill-in stays as it is. */
export function fillIn(text: string, values: Record<FillIn, string>): string {
  return text.replace(FILL_RE, (whole, name: string) => (isFillIn(name) ? values[name] : whole));
}
