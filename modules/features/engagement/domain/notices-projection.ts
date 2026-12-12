import type { NoticeCategory, NoticePriority } from "./notices.js";

/** Public-class notice columns. The projection test ties this list to the manifest. */
export const PUBLIC_NOTICE_COLUMNS = [
  "title",
  "body_html",
  "link",
  "category",
  "priority",
  "publish_date",
] as const;

/**
 * Columns read only to filter, order or derive `pinned`. None is returned as it is stored, except
 * `id`, which is the opaque notice id.
 */
export const PUBLIC_NOTICE_STRUCTURAL_COLUMNS = [
  "id",
  "approval_status",
  "is_active",
  "expiry_date",
  "pinned_at",
] as const;

/**
 * The two fields of the item that are not `public` columns, returned on purpose. `id` is the
 * opaque notice id (classed `internal` like every id, and returned as the bulletins projection
 * returns its own). `pinned` is a boolean derived from `pinned_at`: display state only.
 */
export const PUBLIC_NOTICE_DERIVED = ["id", "pinned"] as const;

/** What the projection reads. A row from the database carries more; none of it is used. */
export interface NoticeSourceRow {
  readonly id: string;
  readonly title: string;
  readonly body_html: string;
  readonly link: string | null;
  readonly category: NoticeCategory;
  readonly priority: NoticePriority;
  /** YYYY-MM-DD. */
  readonly publish_date: string;
  /** YYYY-MM-DD, or null for no expiry. */
  readonly expiry_date: string | null;
  readonly is_active: boolean;
  readonly approval_status: string;
  readonly pinned_at: Date | null;
}

export interface PublicNotice {
  readonly id: string;
  readonly title: string;
  readonly html: string;
  readonly category: NoticeCategory;
  readonly priority: NoticePriority;
  /** The publish date, YYYY-MM-DD. */
  readonly date: string;
  readonly pinned: boolean;
  readonly link?: string;
}

/**
 * The `engagement.notices` collection: live notices only, built field by field. A row is never
 * spread, so a new column cannot reach the open web by accident. A notice is live when it is
 * approved, active, its publish date has been reached and it has no expiry or the expiry date is
 * today or later. `today` is a YYYY-MM-DD date in the reader's zone.
 *
 * Order: pinned first (the later pin first), then publish date newest first, then id.
 */
export function toPublicNotices(rows: readonly NoticeSourceRow[], today: string): PublicNotice[] {
  const items: { item: PublicNotice; pinnedAt: number | null }[] = [];
  for (const row of rows) {
    if (row.approval_status !== "approved") {
      continue;
    }
    if (!row.is_active) {
      continue;
    }
    if (row.publish_date > today) {
      continue;
    }
    if (row.expiry_date !== null && row.expiry_date < today) {
      continue;
    }
    const base = {
      id: row.id,
      title: row.title,
      html: row.body_html,
      category: row.category,
      priority: row.priority,
      date: row.publish_date,
      pinned: row.pinned_at !== null,
    };
    const item: PublicNotice = row.link === null ? base : { ...base, link: row.link };
    items.push({ item, pinnedAt: row.pinned_at === null ? null : row.pinned_at.getTime() });
  }
  items.sort((a, b) => {
    if (a.pinnedAt !== b.pinnedAt) {
      if (a.pinnedAt === null) {
        return 1;
      }
      if (b.pinnedAt === null) {
        return -1;
      }
      return b.pinnedAt - a.pinnedAt;
    }
    if (a.item.date !== b.item.date) {
      return a.item.date < b.item.date ? 1 : -1;
    }
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  });
  return items.map((entry) => entry.item);
}
