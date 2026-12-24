import type {
  AnnouncementListSwitch,
  AnnouncementSetting,
  AnnouncementState,
} from "@community-hub/contracts/announcements";
import type { Confirmations } from "./announcement-confirm";
import type { StatusBadgeTone } from "@community-hub/ui";

import { post } from "./api";
import { browserTimeZone } from "./bulletins-api";

export { browserTimeZone };

export const NOTICE_CATEGORIES = [
  "announcement",
  "ministry",
  "facility",
  "event",
  "general",
  "emergency",
] as const;
export type NoticeCategory = (typeof NOTICE_CATEGORIES)[number];

export const NOTICE_PRIORITIES = ["high", "medium", "low"] as const;
export type NoticePriority = (typeof NOTICE_PRIORITIES)[number];

export const NOTICE_APPROVALS = ["pending", "approved", "rejected"] as const;
export type NoticeApproval = (typeof NOTICE_APPROVALS)[number];

/** The derived status, in the order the status filter lists it. */
export const NOTICE_STATUSES = [
  "pending",
  "rejected",
  "scheduled",
  "live",
  "expired",
  "inactive",
] as const;
export type NoticeStatus = (typeof NOTICE_STATUSES)[number];

export const NOTICE_REASON_MAX = 500;
export const NOTICE_TITLE_MAX = 30;
export const NOTICE_LINK_MAX = 2_048;
/** The description after the editor has written it: what the database accepts. */
export const NOTICE_HTML_MAX = 20_000;

export const CATEGORY_LABELS: Readonly<Record<NoticeCategory, string>> = {
  announcement: "Announcement",
  ministry: "Ministry",
  facility: "Facility",
  event: "Event",
  general: "General",
  emergency: "Emergency",
};

export const PRIORITY_LABELS: Readonly<Record<NoticePriority, string>> = {
  high: "High",
  medium: "Medium",
  low: "Low",
};

export const STATUS_LABELS: Readonly<Record<NoticeStatus, string>> = {
  pending: "Pending",
  rejected: "Rejected",
  scheduled: "Scheduled",
  live: "Live",
  expired: "Expired",
  inactive: "Inactive",
};

export const APPROVAL_LABELS: Readonly<Record<NoticeApproval, string>> = {
  pending: "Pending",
  approved: "Approved",
  rejected: "Rejected",
};

export const STATUS_TONES: Readonly<Record<NoticeStatus, StatusBadgeTone>> = {
  pending: "warning",
  rejected: "danger",
  scheduled: "neutral",
  live: "success",
  expired: "neutral",
  inactive: "neutral",
};

export const APPROVAL_TONES: Readonly<Record<NoticeApproval, StatusBadgeTone>> = {
  pending: "warning",
  approved: "success",
  rejected: "danger",
};

export const PRIORITY_TONES: Readonly<Record<NoticePriority, StatusBadgeTone>> = {
  high: "danger",
  medium: "warning",
  low: "neutral",
};

/** Words every Notice Board screen shows for the answers every call can come back with. */
export const NOTICE_MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  stale: "This notice was changed by someone else. Reload to see the latest.",
  forbidden: "You do not have permission to do that.",
  gone: "This notice no longer exists.",
} as const;

const DATE_FORMAT = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** "2026-01-05" reads "5 Jan 2026". The date has no time zone, so it is read as UTC and shown as UTC. */
export function formatNoticeDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return value;
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(date.getTime()) ? value : DATE_FORMAT.format(date);
}

/** An instant (a created or approved time) as a date in the viewer's zone: "5 Jan 2026". */
export function formatNoticeInstant(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: browserTimeZone(),
  }).format(date);
}

/** An instant with its time, in the viewer's zone: "5 Jan 2026, 3:04 pm". */
export function formatNoticeMoment(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: browserTimeZone(),
  }).format(date);
}

/** Code points, the way the database counts a title. */
export function codePoints(value: string): number {
  let length = 0;
  for (const _ of value) {
    void _;
    length += 1;
  }
  return length;
}

export interface NoticeRow {
  readonly id: string;
  readonly title: string;
  /** Plain text, never markup. */
  readonly excerpt: string;
  readonly category: NoticeCategory;
  readonly priority: NoticePriority;
  readonly status: NoticeStatus;
  readonly approvalStatus: NoticeApproval;
  readonly isActive: boolean;
  readonly pinned: boolean;
  readonly publishDate: string;
  readonly expiryDate: string | null;
  readonly views: number;
  readonly author: string;
  readonly createdAt: string;
  /** The version approve, reject and update carry. */
  readonly updatedAt: string;
  /** List rows: enough for Approve to know whether to ask. */
  readonly emailSwitch?: AnnouncementListSwitch;
  readonly pushSwitch?: AnnouncementListSwitch;
}

export interface NoticeDetail extends NoticeRow {
  readonly announcement?: AnnouncementState;
  readonly html: string;
  readonly link: string | null;
  readonly approvedAt: string | null;
  readonly rejectReason: string | null;
}

/** What the form sends. There is no approval, status, author, pin or views field, by design. */
export interface NoticeInput {
  readonly title: string;
  readonly html: string;
  readonly link: string | null;
  readonly category: NoticeCategory;
  readonly priority: NoticePriority;
  readonly publishDate: string;
  readonly expiryDate: string | null;
  readonly isActive: boolean;
  readonly announcement?: AnnouncementSetting;
  readonly emailConfirmed?: boolean;
  readonly pushConfirmed?: boolean;
}

export interface NoticeStats {
  readonly total: number;
  readonly active: number;
  readonly pending: number;
  readonly pinned: number;
}

export interface NoticesList {
  readonly notices: readonly NoticeRow[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  /** The community's saved time zone; null or absent when none is saved. */
  readonly timeZone?: string | null;
  readonly stats: NoticeStats;
}

/** The filters the list and the export share. An empty string means "no filter". */
export interface NoticeFilters {
  readonly search: string;
  readonly category: string;
  readonly status: string;
}

/**
 * What a call came to. `failed` carries the HTTP status and the API's error code, if any.
 * `stale` means a newer request started (or the community changed) while this one was open: the
 * answer is dropped and the screen must do nothing with it.
 */
export type Outcome<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "failed"; readonly status: number; readonly error: string | null }
  | { readonly kind: "unavailable" }
  | { readonly kind: "stale" };

/** Asked after every await: false once a newer request has started or the community changed. */
export type IsCurrent = () => boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function isRow(value: unknown): value is NoticeRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.excerpt === "string" &&
    isOneOf(NOTICE_CATEGORIES, value.category) &&
    isOneOf(NOTICE_PRIORITIES, value.priority) &&
    isOneOf(NOTICE_STATUSES, value.status) &&
    isOneOf(NOTICE_APPROVALS, value.approvalStatus) &&
    typeof value.isActive === "boolean" &&
    typeof value.pinned === "boolean" &&
    typeof value.publishDate === "string" &&
    (value.expiryDate === null || typeof value.expiryDate === "string") &&
    typeof value.views === "number" &&
    typeof value.author === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function isDetail(value: unknown): value is NoticeDetail {
  return isRow(value) && "html" in value && typeof value.html === "string";
}

function isStats(value: unknown): value is NoticeStats {
  return (
    isRecord(value) &&
    typeof value.total === "number" &&
    typeof value.active === "number" &&
    typeof value.pending === "number" &&
    typeof value.pinned === "number"
  );
}

function isOptionalZone(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isList(value: unknown): value is NoticesList {
  return (
    isRecord(value) &&
    Array.isArray(value.notices) &&
    value.notices.every(isRow) &&
    typeof value.page === "number" &&
    typeof value.pageSize === "number" &&
    typeof value.total === "number" &&
    isOptionalZone(value.timeZone) &&
    isStats(value.stats)
  );
}

function isDeleted(value: unknown): value is { deleted: number } {
  return isRecord(value) && typeof value.deleted === "number";
}

export type Failure = Extract<Outcome<unknown>, { kind: "failed" | "unavailable" }>;

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return NOTICE_MESSAGES.offline;
  }
  if (outcome.status === 409 && outcome.error === "stale") {
    return NOTICE_MESSAGES.stale;
  }
  if (outcome.status === 403) {
    return NOTICE_MESSAGES.forbidden;
  }
  if (outcome.status === 404) {
    return NOTICE_MESSAGES.gone;
  }
  return fallback;
}

function errorCode(parsed: unknown): string | null {
  return isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : null;
}

/**
 * One call. The generation is asked twice, after the request and again after the body is read, so
 * a response that was overtaken is dropped before and after `response.json()`. A non-200 answer is
 * always a failure, whatever its body says (409 stale, 422 too_many_rows, empty 400, 403, 404).
 */
async function call<T>(
  path: string,
  body: Record<string, unknown>,
  accept: (value: unknown) => value is T,
  isCurrent: IsCurrent,
): Promise<Outcome<T>> {
  const response = await post(`/v1/engagement/notices/${path}`, body);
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
    return { kind: "failed", status: response.status, error: errorCode(parsed) };
  }
  if (!accept(parsed)) {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: parsed };
}

function filterFields(filters: NoticeFilters): Record<string, unknown> {
  return {
    ...(filters.search !== "" ? { search: filters.search } : {}),
    ...(filters.category !== "" ? { category: filters.category } : {}),
    ...(filters.status !== "" ? { status: filters.status } : {}),
  };
}

export const listNotices = (
  communitySlug: string,
  filters: NoticeFilters,
  page: number,
  isCurrent: IsCurrent,
) =>
  call(
    "list",
    { communitySlug, timeZone: browserTimeZone(), ...filterFields(filters), page },
    isList,
    isCurrent,
  );

/**
 * Reads one notice and counts nothing: the edit form and every reload after a save, an approval or
 * a pin use this. Only `viewNotice` (opening the page from the list) counts a view.
 */
export const getNotice = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("get", { communitySlug, timeZone: browserTimeZone(), id }, isDetail, isCurrent);

export const createNotice = (communitySlug: string, input: NoticeInput, isCurrent: IsCurrent) =>
  call("create", { communitySlug, timeZone: browserTimeZone(), ...input }, isDetail, isCurrent);

export const updateNotice = (
  communitySlug: string,
  id: string,
  expectedUpdatedAt: string,
  input: NoticeInput,
  isCurrent: IsCurrent,
) =>
  call(
    "update",
    { communitySlug, timeZone: browserTimeZone(), id, expectedUpdatedAt, ...input },
    isDetail,
    isCurrent,
  );

/** Opening a notice from the list counts one view. */
export const viewNotice = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("view", { communitySlug, timeZone: browserTimeZone(), id }, isDetail, isCurrent);

export const approveNotice = (
  communitySlug: string,
  id: string,
  expectedUpdatedAt: string,
  isCurrent: IsCurrent,
  confirmed: Confirmations = {},
) =>
  call(
    "approve",
    {
      communitySlug,
      timeZone: browserTimeZone(),
      id,
      expectedUpdatedAt,
      ...confirmed,
    },
    isDetail,
    isCurrent,
  );

export const rejectNotice = (
  communitySlug: string,
  id: string,
  expectedUpdatedAt: string,
  reason: string,
  isCurrent: IsCurrent,
) =>
  call(
    "reject",
    {
      communitySlug,
      timeZone: browserTimeZone(),
      id,
      expectedUpdatedAt,
      ...(reason.trim() !== "" ? { reason: reason.trim() } : {}),
    },
    isDetail,
    isCurrent,
  );

export const pinNotice = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("pin", { communitySlug, timeZone: browserTimeZone(), id }, isDetail, isCurrent);

export const unpinNotice = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("unpin", { communitySlug, timeZone: browserTimeZone(), id }, isDetail, isCurrent);

export const duplicateNotice = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("duplicate", { communitySlug, timeZone: browserTimeZone(), id }, isDetail, isCurrent);

export const deleteNotices = (
  communitySlug: string,
  ids: readonly string[],
  isCurrent: IsCurrent,
) => call("delete", { communitySlug, ids }, isDeleted, isCurrent);

/**
 * The CSV of every notice that matches the filters, built by the service (never from the rows on
 * the screen). The answer is text, not JSON, so the guard is asked after the request and again
 * after the text is read.
 */
export async function exportNotices(
  communitySlug: string,
  filters: NoticeFilters,
  isCurrent: IsCurrent,
): Promise<Outcome<string>> {
  const response = await post("/v1/engagement/notices/export", {
    communitySlug,
    timeZone: browserTimeZone(),
    ...filterFields(filters),
  });
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  if (response.status !== 200) {
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!isCurrent()) {
      return { kind: "stale" };
    }
    return { kind: "failed", status: response.status, error: errorCode(parsed) };
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (text === "") {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: text };
}
