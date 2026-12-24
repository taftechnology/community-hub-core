// When an item goes live for its email, and when it is over. Dates and times are the community's
// own (spec docs/specs/2026-12-23-announcement-email.md, "When it goes").
import { dateInZone, isValidTimeZone } from "./bulletins.js";

/** The zone used for a community that has not saved one. The public reads use the same. */
export const ANNOUNCEMENT_DEFAULT_ZONE = "Australia/Sydney";

/** A notice's email goes at this local time on its publish date. */
export const NOTICE_EMAIL_TIME = "08:00";

export function usableZone(zone: string | null | undefined): string {
  return typeof zone === "string" && isValidTimeZone(zone) ? zone : ANNOUNCEMENT_DEFAULT_ZONE;
}

function timeInZone(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(instant);
}

/** The wall clock of an instant in a zone, read as if it were UTC, in milliseconds. */
function wallClock(instant: number, timeZone: string): number {
  const at = new Date(instant);
  return Date.parse(`${dateInZone(at, timeZone)}T${timeInZone(at, timeZone)}:00.000Z`);
}

/**
 * The instant of a local date (YYYY-MM-DD) and time (HH:MM) in a zone. The offset is taken at
 * the answer, so a daylight saving change the night before is counted.
 */
export function instantInZone(date: string, time: string, timeZone: string): Date {
  const wanted = Date.parse(`${date}T${time}:00.000Z`);
  const guess = wanted - (wallClock(wanted, timeZone) - wanted);
  return new Date(wanted - (wallClock(guess, timeZone) - guess));
}

/** 8:00 am on the publish date, in the community's zone. */
export function noticeLiveAt(publishDate: string, timeZone: string): Date {
  return instantInZone(publishDate, NOTICE_EMAIL_TIME, timeZone);
}

/**
 * Whether an event has ended. Without an end date its start date counts, and without either it
 * never ends. Without an end time it lasts to the end of its last day.
 */
export function eventOver(
  event: {
    readonly startDate: string | null;
    readonly endDate: string | null;
    readonly endTime: string | null;
  },
  now: Date,
  timeZone: string,
): boolean {
  const last = event.endDate ?? event.startDate;
  if (last === null) {
    return false;
  }
  const today = dateInZone(now, timeZone);
  if (last !== today || event.endTime === null) {
    return last < today;
  }
  return event.endTime <= timeInZone(now, timeZone);
}
