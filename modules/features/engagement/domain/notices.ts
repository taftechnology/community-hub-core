import { isValidDate } from "./bulletins.js";
import { NoticesError } from "./notices-error.js";
import { sanitiseServiceTimesHtml } from "./sanitise.js";

export { dateInZone, isValidDate, isValidTimeZone, todayInZone } from "./bulletins.js";

/** Laravel's limit. Counted in code points, as the database counts. */
export const NOTICE_TITLE_MAX = 30;
/** The service times description limit; a notice is a short announcement. */
export const NOTICE_HTML_MAX = 20_000;
/** Raw HTML accepted before sanitising. */
export const NOTICE_RAW_HTML_MAX = 60_000;
/** The longest address browsers, search engines and the sitemap protocol handle reliably. */
export const NOTICE_LINK_MAX = 2_048;
export const NOTICE_REASON_MAX = 500;
export const NOTICE_BULK_DELETE_MAX = 100;
export const NOTICE_PAGE_SIZE = 25;
export const NOTICE_EXPORT_MAX = 5_000;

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

/** What decides the derived status. */
export interface NoticeStatusRow {
  readonly approval: NoticeApproval;
  readonly isActive: boolean;
  /** YYYY-MM-DD. */
  readonly publishDate: string;
  /** YYYY-MM-DD, or null for no expiry. */
  readonly expiryDate: string | null;
}

/** The fields a content edit by a non-approver sends back to review. */
export interface NoticeContent {
  readonly title: string;
  readonly html: string;
  readonly link: string | null;
  readonly category: NoticeCategory;
  readonly priority: NoticePriority;
  readonly publishDate: string;
  readonly expiryDate: string | null;
}

/** The form's values: the content plus the Active switch. */
export interface NoticeInput extends NoticeContent {
  readonly isActive: boolean;
}

export interface NoticeApprovalState {
  readonly approval: NoticeApproval;
  readonly approvedBy: string | null;
  readonly approvedAt: Date | null;
  readonly rejectReason: string | null;
}

/** A stored notice, as far as the rules need it. `updatedAt` is the version. */
export interface NoticeRecord extends NoticeInput, NoticeApprovalState {
  readonly pinnedAt: Date | null;
  readonly updatedAt: Date;
}

export interface NoticeActor {
  readonly now: Date;
  readonly actorUserId: string;
}

export interface NoticeEditActor extends NoticeActor {
  readonly canApprove: boolean;
}

export type NoticeApprovalChange =
  { readonly changed: false } | ({ readonly changed: true } & NoticeApprovalState);

function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** Trims, then 1 to 30 code points. */
export function validateTitle(input: unknown): string {
  if (typeof input !== "string") {
    throw new NoticesError("invalid_input");
  }
  const title = input.trim();
  const length = codePointLength(title);
  if (length < 1 || length > NOTICE_TITLE_MAX) {
    throw new NoticesError("invalid_input");
  }
  return title;
}

function hasWhitespaceOrControl(value: string): boolean {
  if (/\s/.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * An optional https address. Empty or missing is none. Otherwise: no whitespace or control
 * character, https only, no user name or password, a host, and the stored (canonical, ASCII)
 * form at most 2,048 characters.
 */
export function validateLink(input: unknown): string | null {
  if (input === undefined || input === null) {
    return null;
  }
  if (typeof input !== "string") {
    throw new NoticesError("invalid_input");
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (hasWhitespaceOrControl(trimmed)) {
    throw new NoticesError("invalid_input");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new NoticesError("invalid_input");
  }
  if (url.protocol !== "https:" || url.hostname.length === 0) {
    throw new NoticesError("invalid_input");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new NoticesError("invalid_input");
  }
  const stored = url.href;
  if (stored.length > NOTICE_LINK_MAX) {
    throw new NoticesError("invalid_input");
  }
  return stored;
}

/** An optional reason of at most 500 code points. Empty or missing is none. */
export function validateReason(input: unknown): string | null {
  if (input === undefined || input === null) {
    return null;
  }
  if (typeof input !== "string") {
    throw new NoticesError("invalid_input");
  }
  const reason = input.trim();
  if (reason.length === 0) {
    return null;
  }
  if (codePointLength(reason) > NOTICE_REASON_MAX) {
    throw new NoticesError("invalid_input");
  }
  return reason;
}

/** A publish date, and an optional expiry date on or after it. */
export function validateDates(
  publishDate: unknown,
  expiryDate: unknown,
): { readonly publishDate: string; readonly expiryDate: string | null } {
  if (!isValidDate(publishDate)) {
    throw new NoticesError("invalid_input");
  }
  if (expiryDate === undefined || expiryDate === null) {
    return { publishDate, expiryDate: null };
  }
  // YYYY-MM-DD strings sort as dates.
  if (!isValidDate(expiryDate) || expiryDate < publishDate) {
    throw new NoticesError("invalid_input");
  }
  return { publishDate, expiryDate };
}

/** Sanitises with the Bulletins allow-list. At most 60,000 raw, 1 to 20,000 after. */
export function cleanNoticeHtml(input: unknown): string {
  if (typeof input !== "string" || input.length > NOTICE_RAW_HTML_MAX) {
    throw new NoticesError("invalid_input");
  }
  const cleaned = sanitiseServiceTimesHtml(input);
  if (cleaned.length === 0 || cleaned.length > NOTICE_HTML_MAX) {
    throw new NoticesError("invalid_input");
  }
  return cleaned;
}

/**
 * The status staff see, decided when the notice is read. The first rule that matches wins:
 * Pending, Rejected, Inactive, Expired (expiry before today), Scheduled (publish after today),
 * Live. Nothing is stored for a status that changes with time.
 */
export function noticeStatus(row: NoticeStatusRow, today: string): NoticeStatus {
  if (row.approval === "pending") {
    return "pending";
  }
  if (row.approval === "rejected") {
    return "rejected";
  }
  if (!row.isActive) {
    return "inactive";
  }
  if (row.expiryDate !== null && row.expiryDate < today) {
    return "expired";
  }
  if (row.publishDate > today) {
    return "scheduled";
  }
  return "live";
}

/** A notice written by an approver is Approved at once; anyone else's waits for review. */
export function decideCreate(input: {
  readonly canApprove: boolean;
  readonly now: Date;
  readonly actorUserId: string;
}): {
  readonly approval: NoticeApproval;
  readonly approvedBy: string | null;
  readonly approvedAt: Date | null;
} {
  if (input.canApprove) {
    return { approval: "approved", approvedBy: input.actorUserId, approvedAt: input.now };
  }
  return { approval: "pending", approvedBy: null, approvedAt: null };
}

function contentChanged(existing: NoticeContent, next: NoticeContent): boolean {
  return (
    existing.title !== next.title ||
    existing.html !== next.html ||
    existing.link !== next.link ||
    existing.category !== next.category ||
    existing.priority !== next.priority ||
    existing.publishDate !== next.publishDate ||
    existing.expiryDate !== next.expiryDate
  );
}

function keep(existing: NoticeApprovalState): NoticeApprovalState {
  return {
    approval: existing.approval,
    approvedBy: existing.approvedBy,
    approvedAt: existing.approvedAt,
    rejectReason: existing.rejectReason,
  };
}

/**
 * The approval that follows an edit. `next` holds the cleaned values.
 * - Nothing changed: not saved.
 * - The Active switch alone never changes approval, in any state.
 * - A non-approver's content edit sends an Approved or a Rejected notice to Pending (stamp and
 *   reason cleared) and keeps a Pending one Pending.
 * - An approver's content edit keeps the state; an Approved notice is re-stamped with the editor
 *   and now. A Pending or Rejected notice waits for Approve or Reject.
 */
export function decideEdit(
  existing: NoticeRecord,
  next: NoticeInput,
  actor: NoticeEditActor,
): NoticeApprovalChange {
  const content = contentChanged(existing, next);
  if (!content && existing.isActive === next.isActive) {
    return { changed: false };
  }
  if (!content) {
    return { changed: true, ...keep(existing) };
  }
  if (actor.canApprove) {
    if (existing.approval === "approved") {
      return {
        changed: true,
        approval: "approved",
        approvedBy: actor.actorUserId,
        approvedAt: actor.now,
        rejectReason: null,
      };
    }
    return { changed: true, ...keep(existing) };
  }
  if (existing.approval === "pending") {
    return { changed: true, ...keep(existing) };
  }
  return {
    changed: true,
    approval: "pending",
    approvedBy: null,
    approvedAt: null,
    rejectReason: null,
  };
}

function refuseStale(existing: { readonly updatedAt: Date }, expectedUpdatedAt: Date): void {
  if (existing.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
    throw new NoticesError("stale");
  }
}

/**
 * Approve the version the reviewer saw. A different version is `stale`. Approving an Approved
 * notice is a no-op that keeps the first stamp; approving a Rejected one clears the reason.
 */
export function decideApprove(
  existing: NoticeRecord,
  expectedUpdatedAt: Date,
  actor: NoticeActor,
): NoticeApprovalChange {
  refuseStale(existing, expectedUpdatedAt);
  if (existing.approval === "approved") {
    return { changed: false };
  }
  return {
    changed: true,
    approval: "approved",
    approvedBy: actor.actorUserId,
    approvedAt: actor.now,
    rejectReason: null,
  };
}

/** Reject the version the reviewer saw, with an optional reason. The stamp is cleared. */
export function decideReject(
  existing: NoticeRecord,
  expectedUpdatedAt: Date,
  reason: unknown,
): NoticeApprovalChange & { readonly changed: true } {
  refuseStale(existing, expectedUpdatedAt);
  return {
    changed: true,
    approval: "rejected",
    approvedBy: null,
    approvedAt: null,
    rejectReason: validateReason(reason),
  };
}

/** Pinning twice keeps the first stamp. */
export function decidePin(
  existing: { readonly pinnedAt: Date | null },
  now: Date,
): { readonly pinnedAt: Date } {
  return { pinnedAt: existing.pinnedAt ?? now };
}

const COPY_SUFFIX = " (Copy)";

export interface NoticeCopy extends NoticeInput, NoticeApprovalState {
  readonly pinnedAt: null;
  readonly authorUserId: string;
}

/**
 * The copy of a notice. Dated today, no expiry, Active off, unpinned, written by the actor, with
 * the title cut to fit. Approval follows the source first: a Pending or Rejected source gives a
 * Pending copy for every caller, and only an Approved source gives what a new notice from this
 * caller would get. `canApprove` alone is never enough.
 */
export function decideDuplicate(
  existing: NoticeRecord,
  today: string,
  canApprove: boolean,
  actor: NoticeActor,
): NoticeCopy {
  const title = `${Array.from(existing.title)
    .slice(0, NOTICE_TITLE_MAX - COPY_SUFFIX.length)
    .join("")}${COPY_SUFFIX}`;
  const created =
    existing.approval === "approved"
      ? decideCreate({ canApprove, now: actor.now, actorUserId: actor.actorUserId })
      : { approval: "pending" as const, approvedBy: null, approvedAt: null };
  return {
    title,
    html: existing.html,
    link: existing.link,
    category: existing.category,
    priority: existing.priority,
    publishDate: today,
    expiryDate: null,
    isActive: false,
    pinnedAt: null,
    authorUserId: actor.actorUserId,
    ...created,
    rejectReason: null,
  };
}
