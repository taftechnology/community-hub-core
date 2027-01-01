// A gift added by hand (spec 2026-12-31-gifts-by-hand, "Adding a gift"). Pure: no database, no clock.

import { GIFT_MAX_CENTS, GIFT_MIN_CENTS } from "./campaign.js";
import type { DonationMethod } from "./donation.js";
import { GivingError } from "./error.js";

export const MANUAL_GIFT_METHODS = ["cash", "cheque", "bank"] as const;
export type ManualGiftMethod = Exclude<DonationMethod, "card">;

export const MANUAL_GIFT_NAME_MAX = 200;
export const MANUAL_GIFT_NOTE_MAX = 200;
/** The most gifts one community adds by hand in a day. */
export const MANUAL_GIFTS_PER_DAY = 300;
export const MANUAL_GIFT_MAX_AGE_YEARS = 7;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;
// Control characters and line separators. A donor's name goes into a plain-text email.
const CONTROLS_RE = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

/** A contact's name as a gift takes it: staff can't correct it there, so nothing is refused. */
export function oneLine(name: string): string {
  return name.replace(CONTROLS_RE, " ").trim();
}

export type ManualGiftDonor =
  | { readonly kind: "contact"; readonly personId: string }
  | { readonly kind: "other"; readonly name: string; readonly email: string | null }
  | { readonly kind: "none" };

export interface ManualGiftFields {
  /** The id the form made. One id is one gift. */
  readonly id: string;
  readonly campaignId: string;
  readonly amountCents: number;
  readonly method: ManualGiftMethod;
  /** `YYYY-MM-DD` in Giving's zone. */
  readonly receivedOn: string;
  readonly donor: ManualGiftDonor;
  readonly anonymous: boolean;
  readonly note: string | null;
  readonly emailReceipt: boolean;
  /** Add it although it looks like a gift that is there already. */
  readonly confirmDuplicate: boolean;
}

function invalid(): never {
  throw new GivingError("invalid_input");
}

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(value);
}

/** The earliest day a gift can have been received on, seen from `today`. */
export function oldestReceivedOn(today: string): string {
  const year = Number(today.slice(0, 4)) - MANUAL_GIFT_MAX_AGE_YEARS;
  const day = `${year}${today.slice(4)}`;
  return isDate(day) ? day : `${year}-02-28`;
}

function parseDonor(donor: ManualGiftDonor): ManualGiftDonor {
  if (donor.kind === "none") {
    return { kind: "none" };
  }
  if (donor.kind === "contact") {
    return UUID_RE.test(donor.personId)
      ? { kind: "contact", personId: donor.personId.toLowerCase() }
      : invalid();
  }
  const name = donor.name.trim();
  if (
    name.length === 0 ||
    [...name].length > MANUAL_GIFT_NAME_MAX ||
    name.search(CONTROLS_RE) !== -1
  ) {
    invalid();
  }
  const email = donor.email === null ? "" : donor.email.trim().toLowerCase();
  if (email !== "" && (email.length > 254 || !EMAIL_RE.test(email))) {
    invalid();
  }
  return { kind: "other", name, email: email === "" ? null : email };
}

/** The fields as they are stored, or a refusal. `today` is the day it is in Giving's zone. */
export function parseManualGift(input: ManualGiftFields, today: string): ManualGiftFields {
  if (
    !UUID_RE.test(input.id) ||
    !UUID_RE.test(input.campaignId) ||
    !Number.isInteger(input.amountCents) ||
    input.amountCents < GIFT_MIN_CENTS ||
    input.amountCents > GIFT_MAX_CENTS ||
    !MANUAL_GIFT_METHODS.includes(input.method) ||
    !isDate(input.receivedOn)
  ) {
    invalid();
  }
  if (input.receivedOn > today || input.receivedOn < oldestReceivedOn(today)) {
    throw new GivingError("date_out_of_range");
  }
  const note = input.note?.trim() ?? "";
  if ([...note].length > MANUAL_GIFT_NOTE_MAX) {
    invalid();
  }
  return {
    ...input,
    id: input.id.toLowerCase(),
    donor: parseDonor(input.donor),
    note: note === "" ? null : note,
  };
}
