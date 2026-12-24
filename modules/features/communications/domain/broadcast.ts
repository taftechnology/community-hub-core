import { BroadcastsError } from "./error.js";

export const SUBJECT_MAX = 150;
export const BODY_MAX = 10_000;
export const SCHEDULE_MIN_MS = 5 * 60_000;

// C0 and C1 controls, and the Unicode line and paragraph separators. The message keeps its line
// feeds (after "\r\n" becomes "\n"), so U+000A is the one control it allows.
function hasControl(value: string, allowLineFeed: boolean): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (allowLineFeed && code === 0x0a) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

// A tab becomes a space, then trimmed, 1 to max code points, no control character.
function text(value: unknown, max: number, lines: boolean): string {
  if (typeof value !== "string") {
    throw new BroadcastsError("invalid_input");
  }
  const spaced = value.replace(/\t/g, " ");
  const trimmed = (lines ? spaced.replace(/\r\n/g, "\n") : spaced).trim();
  const length = Array.from(trimmed).length;
  if (length < 1 || length > max || hasControl(trimmed, lines)) {
    throw new BroadcastsError("invalid_input");
  }
  return trimmed;
}

export function parseSubject(value: unknown): string {
  return text(value, SUBJECT_MAX, false);
}

export function parseBody(value: unknown): string {
  return text(value, BODY_MAX, true);
}

// Null is "send now". A time is at least 5 minutes and at most 1 year ahead.
export function parseSchedule(value: unknown, now: Date): Date {
  if (value === null) {
    return now;
  }
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new BroadcastsError("invalid_input");
  }
  const latest = new Date(now);
  latest.setUTCFullYear(latest.getUTCFullYear() + 1);
  if (value.getTime() < now.getTime() + SCHEDULE_MIN_MS || value.getTime() > latest.getTime()) {
    throw new BroadcastsError("invalid_input");
  }
  return value;
}

// The wall clock of an instant in a zone, as the milliseconds the same clock reading has in UTC.
function wallClock(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
}

// The instant at which the community's clock reads this date (YYYY-MM-DD) and time (HH:MM), read
// as the event form reads a publish time: a time the clock skips moves forward by the hour it
// skips, and a time it repeats is the second one.
export function scheduleInZone(date: string, time: string, timeZone: string): Date {
  const wall = Date.parse(`${date}T${time}:00.000Z`);
  const offset = (instant: number): number => wallClock(instant, timeZone) - instant;
  // The offset at the first guess may be the other side of a clock change: ask again.
  return new Date(wall - offset(wall - offset(wall)));
}
