export const RSVP_STATUSES = ["attending", "maybe", "pending", "declined"] as const;
export type RsvpStatus = (typeof RSVP_STATUSES)[number];

export const RSVP_PAGE_SIZE = 50;
export const RSVP_LIMIT = 5_000;

export interface RsvpStatusRow {
  readonly status: RsvpStatus;
}

export interface RsvpSearchRow {
  readonly kind: "contact" | "removed";
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

/** Attending, Maybe and Pending take a seat; Declined does not. */
export function takesSeat(status: RsvpStatus): boolean {
  return status !== "declined";
}

export function seatsTaken(rows: readonly RsvpStatusRow[]): number {
  let count = 0;
  for (const row of rows) {
    if (takesSeat(row.status)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Whether adding an RSVP with `newStatus` would exceed `capacity`.
 * Declined never takes a seat, and a null capacity never fills.
 */
export function wouldExceedCapacity(
  capacity: number | null,
  taken: number,
  newStatus: RsvpStatus,
): boolean {
  if (capacity === null || !takesSeat(newStatus)) {
    return false;
  }
  return taken >= capacity;
}

/** Whether `capacity` is allowed given `taken` seats (unlimited or at least `taken`). */
export function capacityAllowed(capacity: number | null, taken: number): boolean {
  if (capacity === null) {
    return true;
  }
  return capacity >= taken;
}

/** Remaining seats for display, or null when capacity is unlimited. */
export function seatsLeft(capacity: number | null, taken: number): number | null {
  if (capacity === null) {
    return null;
  }
  return Math.max(0, capacity - taken);
}

function stripPhoneFormatting(value: string): string {
  return value.replace(/[\s\-()]/g, "").toLowerCase();
}

/**
 * Case-insensitive substring match over name and email, and over phone with spaces, `-`, `(` and
 * `)` removed from both sides. An empty term matches all rows; a removed contact matches only
 * an empty term.
 */
export function matchRsvp(row: RsvpSearchRow, term: string): boolean {
  const needle = term.trim().toLowerCase();
  if (needle.length === 0) {
    return true;
  }
  if (row.kind === "removed") {
    return false;
  }
  if (row.name !== null && row.name.toLowerCase().includes(needle)) {
    return true;
  }
  if (row.email !== null && row.email.toLowerCase().includes(needle)) {
    return true;
  }
  if (row.phone !== null) {
    const phoneNeedle = stripPhoneFormatting(needle);
    if (phoneNeedle.length > 0 && stripPhoneFormatting(row.phone).includes(phoneNeedle)) {
      return true;
    }
  }
  return false;
}
