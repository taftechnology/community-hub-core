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
}

export interface NoticeDetail extends NoticeRow {
  readonly html: string;
  readonly link: string | null;
  readonly approvedAt: string | null;
  readonly rejectReason: string | null;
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

function isList(value: unknown): value is NoticesList {
  return (
    isRecord(value) &&
    Array.isArray(value.notices) &&
    value.notices.every(isRow) &&
    typeof value.page === "number" &&
    typeof value.pageSize === "number" &&
    typeof value.total === "number" &&
    isStats(value.stats)
  );
}

function isDeleted(value: unknown): value is { deleted: number } {
  return isRecord(value) && typeof value.deleted === "number";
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

/** Opening a notice from the list counts one view. */
export const viewNotice = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("view", { communitySlug, timeZone: browserTimeZone(), id }, isDetail, isCurrent);

export const approveNotice = (
  communitySlug: string,
  id: string,
  expectedUpdatedAt: string,
  isCurrent: IsCurrent,
) =>
  call(
    "approve",
    { communitySlug, timeZone: browserTimeZone(), id, expectedUpdatedAt },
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
