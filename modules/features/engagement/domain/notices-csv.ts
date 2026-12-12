import { toCsv } from "@community-hub/kernel/csv";

import type { NoticeApproval, NoticeCategory, NoticePriority, NoticeStatus } from "./notices.js";

/** The CSV header. Views comes after Expiry date. */
export const NOTICE_CSV_HEADER = [
  "Title",
  "Category",
  "Priority",
  "Status",
  "Approval",
  "Active",
  "Pinned",
  "Author",
  "Publish date",
  "Expiry date",
  "Views",
  "Link",
] as const;

/** What the export reads from a notice. No id, no description and no reject reason. */
export interface NoticeCsvRow {
  readonly title: string;
  readonly category: NoticeCategory;
  readonly priority: NoticePriority;
  readonly status: NoticeStatus;
  readonly approval: NoticeApproval;
  readonly isActive: boolean;
  readonly pinned: boolean;
  readonly authorUserId: string;
  /** YYYY-MM-DD. */
  readonly publishDate: string;
  /** YYYY-MM-DD, or null for none. */
  readonly expiryDate: string | null;
  readonly views: number;
  readonly link: string | null;
}

const NO_EXPIRY = "No expiry";
const UNKNOWN_AUTHOR = "Unknown";

function label(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function yesNo(value: boolean): string {
  return value ? "Yes" : "No";
}

/**
 * The notices as CSV text. Every cell goes through the shared toCsv helper, which quotes it and
 * neutralises a leading formula character. An author with no name reads "Unknown".
 */
export function noticesCsv(
  rows: readonly NoticeCsvRow[],
  authorNames: ReadonlyMap<string, string>,
): string {
  const body = rows.map((row) => [
    row.title,
    label(row.category),
    label(row.priority),
    label(row.status),
    label(row.approval),
    yesNo(row.isActive),
    yesNo(row.pinned),
    authorNames.get(row.authorUserId) ?? UNKNOWN_AUTHOR,
    row.publishDate,
    row.expiryDate ?? NO_EXPIRY,
    String(row.views),
    row.link ?? "",
  ]);
  return toCsv([[...NOTICE_CSV_HEADER], ...body]);
}
