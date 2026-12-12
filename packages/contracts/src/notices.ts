import { z } from "zod";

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
