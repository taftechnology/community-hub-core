import { broadcastsMonthCountResponse } from "@community-hub/contracts/broadcasts";
import {
  bulletinsRecentResponse,
  type BulletinsRecentResponse,
} from "@community-hub/contracts/bulletins";
import { eventsRecentResponse, type EventsRecentResponse } from "@community-hub/contracts/events";
import {
  givingFinanceWeekResponse,
  type GivingFinanceWeekResponse,
} from "@community-hub/contracts/giving";
import {
  enquiriesRecentResponse,
  type EnquiriesRecentResponse,
} from "@community-hub/contracts/forms";
import {
  noticesRecentResponse,
  type NoticesRecentResponse,
} from "@community-hub/contracts/notices";

import { post } from "./api";
import type { IsCurrent, Outcome } from "./events-api";

// The two reads the Dashboard's stat cards make. Each is a POST with the community slug in the body
// only, and each answer is checked against its contract before anything shows it: a wrong shape is
// a failed read, never a crash.

type Checker<T> = {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false };
};

async function read<T>(
  path: string,
  communitySlug: string,
  checker: Checker<T>,
  isCurrent: IsCurrent,
): Promise<Outcome<T>> {
  const response = await post(path, { communitySlug });
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response.status !== 200) {
    return { kind: "failed", status: response.status, error: null };
  }
  const checked = checker.safeParse(parsed);
  if (!checked.success) {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: checked.data };
}

export function fetchEventsRecent(
  communitySlug: string,
  isCurrent: IsCurrent,
): Promise<Outcome<EventsRecentResponse>> {
  return read("/v1/engagement/events/recent", communitySlug, eventsRecentResponse, isCurrent);
}

export function fetchWeekTotals(
  communitySlug: string,
  isCurrent: IsCurrent,
): Promise<Outcome<GivingFinanceWeekResponse>> {
  return read("/v1/giving/finance/week", communitySlug, givingFinanceWeekResponse, isCurrent);
}

export function fetchBulletinsRecent(
  communitySlug: string,
  isCurrent: IsCurrent,
): Promise<Outcome<BulletinsRecentResponse>> {
  return read("/v1/engagement/bulletins/recent", communitySlug, bulletinsRecentResponse, isCurrent);
}

export function fetchNoticesRecent(
  communitySlug: string,
  isCurrent: IsCurrent,
): Promise<Outcome<NoticesRecentResponse>> {
  return read("/v1/engagement/notices/recent", communitySlug, noticesRecentResponse, isCurrent);
}

export function fetchEnquiriesRecent(
  communitySlug: string,
  isCurrent: IsCurrent,
): Promise<Outcome<EnquiriesRecentResponse>> {
  return read("/v1/enquiries/recent", communitySlug, enquiriesRecentResponse, isCurrent);
}

const DOLLARS = new Intl.NumberFormat("en-AU", {
  style: "currency",
  currency: "AUD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

/**
 * Cents shown to the nearest dollar: 123456 reads "$1,235", -10000 reads "-$100". Math.round can
 * give negative zero (-40 cents), which would read "-$0"; that is shown as "$0".
 */
export function formatDollars(cents: number): string {
  const dollars = Math.round(cents / 100);
  return DOLLARS.format(dollars === 0 ? 0 : dollars);
}

/**
 * This week against last week, in words. Left out (undefined) when last week is zero or less,
 * because a percentage of that means nothing. Otherwise the rounded percentage, or "Same" when it
 * rounds to 0.
 */
export function weekComparison(thisWeek: number, lastWeek: number): string | undefined {
  if (lastWeek <= 0) {
    return undefined;
  }
  const percent = Math.round((Math.abs(thisWeek - lastWeek) / lastWeek) * 100);
  if (percent === 0) {
    return "Same as this time last week";
  }
  return thisWeek > lastWeek
    ? `${percent}% more than this time last week`
    : `${percent}% less than this time last week`;
}

export function fetchMonthCount(
  communitySlug: string,
  isCurrent: IsCurrent,
): Promise<Outcome<{ count: number }>> {
  return read("/v1/broadcasts/month-count", communitySlug, broadcastsMonthCountResponse, isCurrent);
}
