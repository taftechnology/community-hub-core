// What the joining form asks for, and the months a repeating payment buys (spec "Joining and
// paying online").

import { normaliseEmail, normaliseName, normalisePhone, PeopleError } from "@community-hub/people";

import { addDays, addMonths } from "./dates.js";
import { MembershipError } from "./error.js";
import { parseNotes } from "./membership.js";
import { line } from "./text.js";

/** Two names of 80 characters and the space between them. */
const MAX_FULL_NAME = 161;
const MAX_EMAIL = 254;
const MAX_PHONE = 40;

export interface JoinDetails {
  /** The full name as one line. */
  readonly name: string;
  readonly email: string;
  /** Without brackets and hyphens, as a contact's phone is checked. */
  readonly phone: string;
  readonly notes: string | null;
}

export interface RawJoinDetails {
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly notes?: string | null | undefined;
}

/** The given and family names, split at the first space, or null when there are not two. */
export function splitName(name: string): { given: string; family: string } | null {
  const at = name.indexOf(" ");
  if (at <= 0) {
    return null;
  }
  const family = name.slice(at + 1).trim();
  return family === "" ? null : { given: name.slice(0, at), family };
}

/**
 * The details as they are kept, or `invalid_input`. A name, email and phone pass the rules a
 * contact is held to, so that a paid request is not refused later for what was typed.
 */
export function parseJoinDetails(input: RawJoinDetails): JoinDetails {
  const name = line(input.name, MAX_FULL_NAME);
  const names = name === null ? null : splitName(name);
  const typedEmail = line(input.email, MAX_EMAIL);
  const typedPhone = line(input.phone, MAX_PHONE);
  if (name === null || names === null || typedEmail === null || typedPhone === null) {
    throw new MembershipError("invalid_input");
  }
  try {
    normaliseName(names.given);
    normaliseName(names.family);
    const email = normaliseEmail(typedEmail);
    const phone = typedPhone.replace(/[()-]/g, "").trim();
    normalisePhone(phone);
    return { name, email, phone, notes: parseNotes(input.notes) };
  } catch (error) {
    if (error instanceof PeopleError) {
      throw new MembershipError("invalid_input");
    }
    throw error;
  }
}

/**
 * The last day of a repeat's month that starts on `startsOn`: the day before the first monthly
 * date, counted from `anchor` (the first term's start), that is a calendar month or more on. From
 * 31 January: 31 January, 28 February, 31 March, with no gap.
 */
function anchoredEnd(anchor: string, startsOn: string): string {
  const atLeast = addMonths(startsOn, 1);
  let months = 1;
  while (addMonths(anchor, months) < atLeast) {
    months += 1;
  }
  return addDays(addMonths(anchor, months), -1);
}

/**
 * The month a later payment of a repeat buys. It follows `lastEndsOn`; a month that had ended
 * before `paidOn` was paid by nobody and is passed over.
 */
export function repeatTerm(input: {
  readonly anchor: string;
  readonly lastEndsOn: string;
  readonly paidOn: string;
}): { readonly startsOn: string; readonly endsOn: string } {
  let startsOn = addDays(input.lastEndsOn, 1);
  let endsOn = anchoredEnd(input.anchor, startsOn);
  while (endsOn < input.paidOn) {
    startsOn = addDays(endsOn, 1);
    endsOn = anchoredEnd(input.anchor, startsOn);
  }
  return { startsOn, endsOn };
}
