import { addMonths, isDateOnly } from "./dates.js";
import { MembershipError } from "./error.js";
import { paragraph } from "./text.js";
import type { MembershipStatus } from "./values.js";

export const MAX_MEMBERSHIP_NOTES = 2000;
export const MEMBERSHIPS_PAGE = 50;
export const MAX_SEARCH = 100;

/** What staff see. Expired is worked out from the last term, never stored. */
export const MEMBERSHIP_STATES = ["pending", "active", "expired", "inactive"] as const;
export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

export function statusOf(
  status: MembershipStatus,
  lastTerm: { readonly endsOn: string },
  today: string,
): MembershipState {
  return status === "active" && lastTerm.endsOn < today ? "expired" : status;
}

/**
 * Activate brings back a Pending or Inactive membership whose last term has not ended: after that
 * it is renewed instead. Make inactive ends one that is not Inactive already.
 */
export function canSetStatus(
  from: MembershipStatus,
  to: "active" | "inactive",
  lastTerm: { readonly endsOn: string },
  today: string,
): boolean {
  if (from === to) {
    return false;
  }
  return to === "inactive" || lastTerm.endsOn >= today;
}

/** Notes keep their line breaks. Null when empty. */
export function parseNotes(value: string | null | undefined): string | null {
  return paragraph(value, MAX_MEMBERSHIP_NOTES);
}

/** A start date: any past day, and up to a year ahead. */
export function parseStartDate(value: string, today: string): string {
  if (!isDateOnly(value) || value > addMonths(today, 12)) {
    throw new MembershipError("invalid_input");
  }
  return value;
}

const padded = (prefix: string, number: number) => `${prefix}${String(number).padStart(6, "0")}`;

export function formatMembershipNumber(number: number): string {
  return padded("MEM", number);
}

export function formatInvoiceNumber(number: number): string {
  return padded("INV", number);
}

/** The number a search term names, or null when it is not a membership number. */
export function parseMembershipNumber(term: string): number | null {
  const digits = /^(?:mem)?(\d{1,9})$/i.exec(term)?.[1];
  return digits === undefined ? null : Number(digits);
}
