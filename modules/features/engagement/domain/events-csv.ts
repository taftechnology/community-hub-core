import { toCsv } from "@community-hub/kernel/csv";

import type { EventLocationType, EventStatus } from "./events.js";
import type { RsvpStatus } from "./events-rsvps.js";

export const EVENT_CSV_HEADER = [
  "Title",
  "Categories",
  "Status",
  "Start Date",
  "Start Time",
  "End Date",
  "End Time",
  "Location",
  "Cost",
  "RSVP Count",
  "Capacity",
  "Organizer",
] as const;

export interface EventCsvRow {
  readonly title: string;
  readonly categories: readonly string[];
  readonly status: EventStatus;
  readonly startDate: string | null;
  readonly startTime: string | null;
  readonly endDate: string | null;
  readonly endTime: string | null;
  readonly locationType: EventLocationType;
  readonly address: string | null;
  readonly onlinePlatform: string | null;
  readonly seatsTaken: number;
  readonly capacity: number | null;
  readonly authorUserId: string;
}

export const RSVP_CSV_HEADER = [
  "Name Applicant",
  "Date Of Apply",
  "Phone Number",
  "Email",
  "RSVP Status",
] as const;

export interface RsvpCsvRow {
  readonly kind: "contact" | "removed";
  readonly name: string | null;
  /** YYYY-MM-DD in the viewer's time zone. */
  readonly appliedAt: string;
  readonly phone: string | null;
  readonly email: string | null;
  readonly status: RsvpStatus;
}

const UNKNOWN_AUTHOR = "Unknown";
const FREE_COST = "Free";
const UNLIMITED_CAPACITY = "Unlimited";
const ONLINE_FALLBACK = "Online";

function label(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatTime(value: string | null): string {
  if (value === null) {
    return "";
  }
  return value.slice(0, 5);
}

function formatLocation(row: EventCsvRow): string {
  if (row.locationType === "online") {
    return row.onlinePlatform ?? ONLINE_FALLBACK;
  }
  if (row.locationType === "hybrid") {
    return row.address ?? row.onlinePlatform ?? "";
  }
  return row.address ?? "";
}

/**
 * Exports matching events as CSV via the shared `toCsv` helper (quoted and formula-neutralised).
 * Organizer falls back to "Unknown".
 */
export function eventsCsv(
  rows: readonly EventCsvRow[],
  authorNames: ReadonlyMap<string, string> = new Map(),
): string {
  const body = rows.map((row) => [
    row.title,
    row.categories.join(", "),
    label(row.status),
    row.startDate ?? "",
    formatTime(row.startTime),
    row.endDate ?? "",
    formatTime(row.endTime),
    formatLocation(row),
    FREE_COST,
    String(row.seatsTaken),
    row.capacity === null ? UNLIMITED_CAPACITY : String(row.capacity),
    authorNames.get(row.authorUserId) ?? UNKNOWN_AUTHOR,
  ]);
  return toCsv([[...EVENT_CSV_HEADER], ...body]);
}

/**
 * Exports matching RSVPs as CSV via the shared `toCsv` helper.
 * A removed contact's name, phone and email cells are always empty.
 */
export function rsvpsCsv(rows: readonly RsvpCsvRow[]): string {
  const body = rows.map((row) => [
    row.kind === "removed" ? "" : (row.name ?? ""),
    row.appliedAt,
    row.kind === "removed" ? "" : (row.phone ?? ""),
    row.kind === "removed" ? "" : (row.email ?? ""),
    label(row.status),
  ]);
  return toCsv([[...RSVP_CSV_HEADER], ...body]);
}
