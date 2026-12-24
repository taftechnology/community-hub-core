import { z } from "zod";

import {
  announcementListSwitch,
  announcementState,
  announcementWriteFields,
} from "./announcements.js";

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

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

/**
 * One item of the `engagement.notices` collection (architecture 15.5). An allow-list: the
 * public columns (title, html, link, category, priority, date) plus the opaque `id` and the
 * derived `pinned` flag. Author, approval, reject reason, status, expiry, pin time, active flag
 * and views are not part of it, and a notice that is not live is never an item.
 */
export const noticesCollectionItem = z
  .object({
    id: uuid,
    title: z.string(),
    html: z.string(),
    category: z.enum(NOTICE_CATEGORIES),
    priority: z.enum(NOTICE_PRIORITIES),
    /** The publish date, YYYY-MM-DD. */
    date: isoDate,
    pinned: z.boolean(),
    /** An https address, present only when the notice has one. */
    link: z
      .string()
      .url()
      .refine((value) => value.startsWith("https://"), { message: "https_only" })
      .optional(),
  })
  .strict();
export type NoticesCollectionItem = z.infer<typeof noticesCollectionItem>;

// ---- Admin routes (Engagement -> Notice Board) ----------------------------------------------
//
// Every route is a POST with a JSON body: the community slug and the viewer's time zone in the
// body, never an id or a name in a path. No body has a field for approval, status, author, pin,
// views, organisation or community id: the server decides each of them.

export const NOTICE_TITLE_MAX = 30;
/** Raw HTML accepted by create and update, before sanitising. */
export const NOTICE_RAW_HTML_MAX = 60_000;
export const NOTICE_LINK_MAX = 2_048;
export const NOTICE_REASON_MAX = 500;
export const NOTICE_BULK_DELETE_MAX = 100;
export const NOTICE_PAGE_MAX = 100_000;
export const NOTICE_SEARCH_MAX = 200;
export const NOTICE_EXCERPT_MAX = 163;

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

export const NOTICE_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "stale",
  "too_many",
  "too_many_rows",
] as const;
export type NoticeErrorCode = (typeof NOTICE_ERROR_CODES)[number];

const slug = z.string().min(1);
const isoInstant = z.string().datetime({ offset: true });

function codePointLength(value: string): number {
  let length = 0;
  for (const _ of value) {
    void _;
    length += 1;
  }
  return length;
}

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const timeZone = z.string().min(1).max(64).refine(isTimeZone, { message: "time_zone" });

/** Trimmed, then 1 to 30 code points, as the database counts. */
const title = z.string().refine(
  (value) => {
    const length = codePointLength(value.trim());
    return length >= 1 && length <= NOTICE_TITLE_MAX;
  },
  { message: "title" },
);

/** Empty (no link), or an https address. The domain checks the rest. */
const link = z
  .string()
  .max(NOTICE_LINK_MAX)
  .refine((value) => value === "" || /^https:\/\//i.test(value), { message: "https_only" })
  .nullable()
  .optional();

/** What the form sends. There is no approval, status, author, pin or views field, by design. */
const noticeFields = {
  timeZone,
  title,
  html: z.string().min(1).max(NOTICE_RAW_HTML_MAX),
  link,
  category: z.enum(NOTICE_CATEGORIES),
  priority: z.enum(NOTICE_PRIORITIES),
  publishDate: isoDate,
  expiryDate: isoDate.nullable().optional(),
  isActive: z.boolean(),
  ...announcementWriteFields,
};

function expiryNotBeforePublish(
  body: { publishDate: string; expiryDate?: string | null | undefined },
  ctx: z.RefinementCtx,
): void {
  if (
    body.expiryDate !== undefined &&
    body.expiryDate !== null &&
    body.expiryDate < body.publishDate
  ) {
    ctx.addIssue({ code: "custom", path: ["expiryDate"], message: "before_publish_date" });
  }
}

const filters = {
  timeZone,
  search: z.string().max(NOTICE_SEARCH_MAX).optional(),
  category: z.enum(NOTICE_CATEGORIES).optional(),
  status: z.enum(NOTICE_STATUSES).optional(),
};

export const noticesListBody = z
  .object({
    communitySlug: slug,
    ...filters,
    page: z.number().int().min(1).max(NOTICE_PAGE_MAX).optional(),
  })
  .strict();
export type NoticesListBody = z.infer<typeof noticesListBody>;

/** The same filters as the list, with no page: the export covers every matching row. */
export const noticesExportBody = z.object({ communitySlug: slug, ...filters }).strict();
export type NoticesExportBody = z.infer<typeof noticesExportBody>;

const oneNoticeBody = z.object({ communitySlug: slug, timeZone, id: uuid }).strict();

export const noticesGetBody = oneNoticeBody;
export const noticesViewBody = oneNoticeBody;
export const noticesDuplicateBody = oneNoticeBody;
export const noticesPinBody = oneNoticeBody;
export const noticesUnpinBody = oneNoticeBody;
export type NoticesOneBody = z.infer<typeof oneNoticeBody>;

export const noticesCreateBody = z
  .object({ communitySlug: slug, ...noticeFields })
  .strict()
  .superRefine(expiryNotBeforePublish);
export type NoticesCreateBody = z.infer<typeof noticesCreateBody>;

export const noticesUpdateBody = z
  .object({
    communitySlug: slug,
    id: uuid,
    /** The version (`updatedAt`) the editor was looking at. */
    expectedUpdatedAt: isoInstant,
    ...noticeFields,
  })
  .strict()
  .superRefine(expiryNotBeforePublish);
export type NoticesUpdateBody = z.infer<typeof noticesUpdateBody>;

export const noticesApproveBody = z
  .object({
    communitySlug: slug,
    timeZone,
    id: uuid,
    expectedUpdatedAt: isoInstant,
    ...announcementWriteFields,
  })
  .strict();
export type NoticesApproveBody = z.infer<typeof noticesApproveBody>;

export const noticesRejectBody = z
  .object({
    communitySlug: slug,
    timeZone,
    id: uuid,
    expectedUpdatedAt: isoInstant,
    /** Optional, shown to staff on the notice. */
    reason: z.string().max(NOTICE_REASON_MAX).nullable().optional(),
  })
  .strict();
export type NoticesRejectBody = z.infer<typeof noticesRejectBody>;

export const noticesDeleteBody = z
  .object({
    communitySlug: slug,
    ids: z.array(uuid).min(1).max(NOTICE_BULK_DELETE_MAX),
  })
  .strict();
export type NoticesDeleteBody = z.infer<typeof noticesDeleteBody>;

/** A list row: an excerpt (plain text) instead of the description. */
export const noticeRow = z
  .object({
    id: uuid,
    title: z.string(),
    /** Plain text, never markup. */
    excerpt: z.string().max(NOTICE_EXCERPT_MAX),
    category: z.enum(NOTICE_CATEGORIES),
    priority: z.enum(NOTICE_PRIORITIES),
    status: z.enum(NOTICE_STATUSES),
    approvalStatus: z.enum(NOTICE_APPROVALS),
    isActive: z.boolean(),
    pinned: z.boolean(),
    publishDate: isoDate,
    expiryDate: isoDate.nullable(),
    views: z.number().int().min(0),
    /** The name the Users & Roles list shows, or "Unknown". Filled in by the route. */
    author: z.string(),
    /** The instant, for "3 hours ago". */
    createdAt: z.string(),
    /** The version used by update, approve and reject. */
    updatedAt: z.string(),
    /** On list rows. */
    emailSwitch: announcementListSwitch.optional(),
    pushSwitch: announcementListSwitch.optional(),
  })
  .strict();
export type NoticeRow = z.infer<typeof noticeRow>;

export const noticeDetail = noticeRow
  .extend({
    html: z.string(),
    link: z.string().nullable(),
    approvedAt: z.string().nullable(),
    rejectReason: z.string().nullable(),
    /** On every answer that is one notice. */
    announcement: announcementState.optional(),
  })
  .strict();
export type NoticeDetail = z.infer<typeof noticeDetail>;

export const noticesListResponse = z
  .object({
    notices: z.array(noticeRow),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
    /** The community's saved time zone, which dates and times are read in; null when none is saved. */
    timeZone: z.string().nullable(),
    /** Counts of the whole community, never of the filtered page. */
    stats: z
      .object({
        total: z.number().int().min(0),
        active: z.number().int().min(0),
        pending: z.number().int().min(0),
        pinned: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
export type NoticesListResponse = z.infer<typeof noticesListResponse>;

/** The Dashboard's read: the community only. */
export const noticesRecentBody = z.object({ communitySlug: slug }).strict();
export type NoticesRecentBody = z.infer<typeof noticesRecentBody>;

export const noticeRecentRow = z
  .object({
    id: uuid,
    title: z.string(),
    /** Plain text, never markup. */
    excerpt: z.string().max(NOTICE_EXCERPT_MAX),
    /** The instant, for "3 hours ago". */
    createdAt: z.string(),
  })
  .strict();
export type NoticeRecentRow = z.infer<typeof noticeRecentRow>;

export const noticesRecentResponse = z
  .object({ notices: z.array(noticeRecentRow).max(3) })
  .strict();
export type NoticesRecentResponse = z.infer<typeof noticesRecentResponse>;

export const noticesDeleteResponse = z
  .object({ deleted: z.number().int().min(0).max(NOTICE_BULK_DELETE_MAX) })
  .strict();
export type NoticesDeleteResponse = z.infer<typeof noticesDeleteResponse>;
