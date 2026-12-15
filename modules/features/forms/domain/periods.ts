import { DEFAULT_TIME_ZONE } from "./limits.js";

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, f);
  }
  return f;
}

function localParts(
  instant: Date,
  zone: string,
): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  const out: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(instant)) {
    if (part.type !== "literal") {
      out[part.type] = Number(part.value);
    }
  }
  return {
    y: out["year"]!,
    m: out["month"]!,
    d: out["day"]!,
    h: out["hour"]!,
    mi: out["minute"]!,
    s: out["second"]!,
  };
}

/** The zone's calendar day for an instant, as `YYYY-MM-DD`. */
export function civilDateIn(instant: Date, zone: string = DEFAULT_TIME_ZONE): string {
  const p = localParts(instant, zone);
  return `${String(p.y).padStart(4, "0")}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

function offsetMs(instant: Date, zone: string): number {
  const p = localParts(instant, zone);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The instant of 00:00 on a calendar day in the zone, correct across a daylight-saving change. */
function zonedMidnight(day: { y: number; m: number; d: number }, zone: string): Date {
  const wall = Date.UTC(day.y, day.m - 1, day.d);
  let instant = new Date(wall - offsetMs(new Date(wall), zone));
  const again = wall - offsetMs(instant, zone);
  if (again !== instant.getTime()) {
    instant = new Date(again);
  }
  return instant;
}

function shiftDay(
  day: { y: number; m: number; d: number },
  days: number,
): { y: number; m: number; d: number } {
  const shifted = new Date(Date.UTC(day.y, day.m - 1, day.d + days));
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

export interface PeriodBounds {
  /** The community's day for `now`, `YYYY-MM-DD`. */
  readonly today: string;
  readonly dayStart: Date;
  readonly dayEnd: Date;
  /** Monday 00:00 of the week that holds `now`, and the next Monday 00:00. */
  readonly weekStart: Date;
  readonly weekEnd: Date;
}

/**
 * The bounds of today and this week in the zone, from an injected `now`. A week starts on Monday.
 * The ends are exclusive, so SQL asks `submitted_at >= start and submitted_at < end`.
 */
export function periodBounds(now: Date, zone: string = DEFAULT_TIME_ZONE): PeriodBounds {
  const p = localParts(now, zone);
  const day = { y: p.y, m: p.m, d: p.d };
  const weekday = new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay();
  const sinceMonday = (weekday + 6) % 7;
  const monday = shiftDay(day, -sinceMonday);
  return {
    today: civilDateIn(now, zone),
    dayStart: zonedMidnight(day, zone),
    dayEnd: zonedMidnight(shiftDay(day, 1), zone),
    weekStart: zonedMidnight(monday, zone),
    weekEnd: zonedMidnight(shiftDay(monday, 7), zone),
  };
}

/**
 * The instants a calendar day `YYYY-MM-DD` covers in the zone: `start` is 00:00 on the day and
 * `end` is 00:00 on the next day (exclusive). Used for an inclusive "from" and "to" date range.
 */
export function civilDayBounds(
  day: string,
  zone: string = DEFAULT_TIME_ZONE,
): { start: Date; end: Date } {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const parts = { y, m, d };
  return { start: zonedMidnight(parts, zone), end: zonedMidnight(shiftDay(parts, 1), zone) };
}
