// The rules of a volunteer and their checks (spec 2026-12-27-volunteers). Dates are calendar days
// written `YYYY-MM-DD`; which day it is depends on the community's time zone.

import { VolunteersError } from "./error.js";
import {
  CHECK_KINDS,
  CHECK_RESULTS,
  CHECK_STATES,
  MINISTRY_AREAS,
  type CheckKind,
  type CheckResult,
  type CheckStateCode,
  type MinistryArea,
  type VolunteerStatus,
} from "./values.js";

export const VOLUNTEER_LIMIT = 1000;
/** The zone of a community that has not saved one. */
export const DEFAULT_VOLUNTEERS_ZONE = "Australia/Sydney";
export const ADULT_AGE = 18;
/** A current check with this many days left or fewer is expiring soon. */
export const EXPIRING_DAYS = 30;
/** Only these cover work with children. A police check and Other never do. */
export const CHILD_CHECK_KINDS: readonly CheckKind[] = [
  "working_with_children",
  "blue_card",
  "ochre_card",
  "vulnerable_people",
];

export const MAX_ROLE = 120;
export const MAX_NOTES = 2000;
export const MAX_PREVIOUS_NAMES = 200;
export const MAX_EMERGENCY_NAME = 120;
export const MAX_EMERGENCY_PHONE = 40;
export const MAX_EMERGENCY_RELATIONSHIP = 60;
export const MAX_CHECK_NUMBER = 50;

const DATE_RE = /^(19|[2-9]\d)\d\d-\d\d-\d\d$/;

export function isDateOnly(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    return false;
  }
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

export function addDays(date: string, days: number): string {
  const time = new Date(`${date}T00:00:00Z`);
  time.setUTCDate(time.getUTCDate() + days);
  return time.toISOString().slice(0, 10);
}

function partsIn(now: Date, timeZone: string): Record<string, string> {
  const format = new Intl.DateTimeFormat("en-AU", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(format.formatToParts(now).map((part) => [part.type, part.value]));
}

export function todayIn(now: Date, timeZone: string): string {
  const parts = partsIn(now, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function hourIn(now: Date, timeZone: string): number {
  return Number(partsIn(now, timeZone).hour);
}

/** Whole years on a day. A 29 February birthday turns on 1 March in other years. */
export function ageOn(birthDate: string, day: string): number {
  const years = Number(day.slice(0, 4)) - Number(birthDate.slice(0, 4));
  return day.slice(5) < birthDate.slice(5) ? years - 1 : years;
}

export interface EmergencyContact {
  readonly name: string | null;
  readonly phone: string | null;
  readonly relationship: string | null;
}

export interface VolunteerInput {
  readonly birthDate: string;
  readonly previousNames: string | null;
  readonly ministryAreas: readonly MinistryArea[];
  readonly roleTitle: string;
  readonly worksWithChildren: boolean;
  readonly emergencyContact: EmergencyContact | null;
  readonly notes: string | null;
}

export interface RawVolunteerInput {
  readonly birthDate: string;
  readonly previousNames?: string | null | undefined;
  readonly ministryAreas: readonly string[];
  readonly roleTitle: string;
  readonly worksWithChildren: boolean;
  readonly emergencyContact?:
    | {
        readonly name?: string | null | undefined;
        readonly phone?: string | null | undefined;
        readonly relationship?: string | null | undefined;
      }
    | null
    | undefined;
  readonly notes?: string | null | undefined;
}

function invalid(): never {
  throw new VolunteersError("invalid_input");
}

/** One line of text: runs of space and control characters become one space. Null when empty. */
function line(value: string | null | undefined, max: number): string | null {
  const text = (value ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim();
  if ([...text].length > max) {
    invalid();
  }
  return text === "" ? null : text;
}

/** Notes keep their line breaks and lose every other control character. */
function paragraph(value: string | null | undefined, max: number): string | null {
  const text = (value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/(?!\n)\p{Cc}/gu, " ")
    .trim();
  if ([...text].length > max) {
    invalid();
  }
  return text === "" ? null : text;
}

/** The fields as they are stored. `under_age` when the person is not yet eighteen on `today`. */
export function parseVolunteer(input: RawVolunteerInput, today: string): VolunteerInput {
  const areas = input.ministryAreas;
  if (
    !isDateOnly(input.birthDate) ||
    input.birthDate > today ||
    areas.length < 1 ||
    new Set(areas).size !== areas.length ||
    areas.some((area) => !(MINISTRY_AREAS as readonly string[]).includes(area)) ||
    typeof input.worksWithChildren !== "boolean"
  ) {
    invalid();
  }
  const roleTitle = line(input.roleTitle, MAX_ROLE) ?? invalid();
  const contact = {
    name: line(input.emergencyContact?.name, MAX_EMERGENCY_NAME),
    phone: line(input.emergencyContact?.phone, MAX_EMERGENCY_PHONE),
    relationship: line(input.emergencyContact?.relationship, MAX_EMERGENCY_RELATIONSHIP),
  };
  const fields = {
    birthDate: input.birthDate,
    previousNames: line(input.previousNames, MAX_PREVIOUS_NAMES),
    ministryAreas: [...areas] as MinistryArea[],
    roleTitle,
    worksWithChildren: input.worksWithChildren,
    emergencyContact: Object.values(contact).every((value) => value === null) ? null : contact,
    notes: paragraph(input.notes, MAX_NOTES),
  };
  if (ageOn(input.birthDate, today) < ADULT_AGE) {
    throw new VolunteersError("under_age");
  }
  return fields;
}

export interface CheckInput {
  readonly kind: CheckKind;
  readonly state: CheckStateCode | null;
  readonly number: string | null;
  readonly result: CheckResult;
  readonly checkedOn: string;
  readonly expiresOn: string | null;
}

/**
 * A look-up as it is stored, or `invalid_input`. A police check needs no state or number and has no
 * expiry date; Other needs no number or expiry date. No expiry date is ever filled in.
 */
export function parseCheck(
  input: {
    readonly kind: string;
    readonly state?: string | null | undefined;
    readonly number?: string | null | undefined;
    readonly result: string;
    readonly checkedOn: string;
    readonly expiresOn?: string | null | undefined;
    readonly confirmed: boolean;
  },
  today: string,
): CheckInput {
  if (
    input.confirmed !== true ||
    !(CHECK_KINDS as readonly string[]).includes(input.kind) ||
    !(CHECK_RESULTS as readonly string[]).includes(input.result)
  ) {
    invalid();
  }
  const kind = input.kind as CheckKind;
  const result = input.result as CheckResult;
  const state = input.state ?? null;
  const number = line(input.number, MAX_CHECK_NUMBER);
  const expiresOn = input.expiresOn ?? null;
  const police = kind === "police";
  if (
    (state === null ? !police : !(CHECK_STATES as readonly string[]).includes(state)) ||
    (number === null && !police && kind !== "other") ||
    !isDateOnly(input.checkedOn) ||
    input.checkedOn > today ||
    (expiresOn !== null && (police || !isDateOnly(expiresOn))) ||
    (expiresOn === null && result === "cleared" && !police && kind !== "other") ||
    // A clearance can't have run out before it was looked up: the year is mistyped.
    (result === "cleared" && expiresOn !== null && expiresOn < input.checkedOn)
  ) {
    invalid();
  }
  return {
    kind,
    state: state as CheckStateCode | null,
    number,
    result,
    checkedOn: input.checkedOn,
    expiresOn,
  };
}

export interface CheckEntry {
  readonly id: string;
  readonly kind: CheckKind;
  readonly result: CheckResult;
  readonly checkedOn: string;
  readonly expiresOn: string | null;
  readonly createdAt: Date;
}

export const CHECK_STATUSES = [
  "current",
  "expiring",
  "expired",
  "in_progress",
  "not_cleared",
  "not_checked",
] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export interface CheckStanding {
  readonly status: CheckStatus;
  readonly expiresOn: string | null;
  /**
   * The clearance that makes the volunteer current, or did until it ran out: the one with the
   * latest expiry date among those no later refusal of their kind has ended. The emails follow it.
   */
  readonly standing: { readonly id: string; readonly expiresOn: string } | null;
}

/** Later means the later date checked, then the later entry. */
function later(a: CheckEntry, b: CheckEntry): boolean {
  if (a.checkedOn !== b.checkedOn) {
    return a.checkedOn > b.checkedOn;
  }
  const difference = a.createdAt.getTime() - b.createdAt.getTime();
  return difference !== 0 ? difference > 0 : a.id > b.id;
}

const refusal = (result: CheckResult) => result === "not_cleared" || result === "not_found";

/** Where a volunteer who works with children stands on a day. */
export function checkState(checks: readonly CheckEntry[], today: string): CheckStanding {
  const covering = checks.filter((check) => CHILD_CHECK_KINDS.includes(check.kind));
  let standing: CheckStanding["standing"] = null;
  for (const check of covering) {
    if (
      check.result === "cleared" &&
      check.expiresOn !== null &&
      (standing === null || check.expiresOn > standing.expiresOn) &&
      !covering.some(
        (other) => other.kind === check.kind && refusal(other.result) && later(other, check),
      )
    ) {
      standing = { id: check.id, expiresOn: check.expiresOn };
    }
  }
  if (standing !== null && standing.expiresOn >= today) {
    const status = standing.expiresOn <= addDays(today, EXPIRING_DAYS) ? "expiring" : "current";
    return { status, expiresOn: standing.expiresOn, standing };
  }
  const latest = covering.reduce<CheckEntry | null>(
    (found, check) => (found === null || later(check, found) ? check : found),
    null,
  );
  if (latest !== null && refusal(latest.result)) {
    return { status: "not_cleared", expiresOn: null, standing };
  }
  if (standing !== null) {
    return { status: "expired", expiresOn: standing.expiresOn, standing };
  }
  const status = latest?.result === "in_progress" ? "in_progress" : "not_checked";
  return { status, expiresOn: null, standing };
}

/** A volunteer who works with children is approved only with a current check that covers them. */
export function mayApprove(
  worksWithChildren: boolean,
  checks: readonly CheckEntry[],
  today: string,
): boolean {
  if (!worksWithChildren) {
    return true;
  }
  const { status } = checkState(checks, today);
  return status === "current" || status === "expiring";
}

const MOVES: Readonly<Record<VolunteerStatus, readonly VolunteerStatus[]>> = {
  pending_review: ["approved", "rejected"],
  approved: ["pending_review", "archived"],
  rejected: ["pending_review"],
  archived: ["pending_review"],
};

export function canMove(from: VolunteerStatus, to: VolunteerStatus): boolean {
  return MOVES[from].includes(to);
}

export const MAX_DOCUMENTS_AT_ONCE = 10;
export const MAX_DOCUMENTS = 20;
export const DOCUMENTS_PAGE = 50;
export const MAX_FILE_NAME = 255;

/** The uploader's file name as it is stored, or null when nothing or too much is left of it. */
export function cleanFileName(value: string): string | null {
  const name = value.replace(/\p{Cc}/gu, "").trim();
  const length = [...name].length;
  return length < 1 || length > MAX_FILE_NAME ? null : name;
}
