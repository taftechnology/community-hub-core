import { z } from "zod";

import {
  announcementListSwitch,
  announcementState,
  announcementWriteFields,
} from "./announcements.js";

const slug = z.string().min(1);
const uuid = z.string().uuid();

export const BULLETIN_TITLE_MAX = 255;
export const BULLETIN_HTML_MAX = 100_000;
/** Raw HTML accepted by the save route, before sanitising. */
export const BULLETIN_RAW_HTML_MAX = 400_000;
export const BULLETIN_BULK_DELETE_MAX = 100;

export const BULLETIN_KINDS = ["pdf", "text"] as const;
export type BulletinKind = (typeof BULLETIN_KINDS)[number];

export const BULLETIN_STATUSES = ["draft", "scheduled", "published", "archived"] as const;
export type BulletinStatus = (typeof BULLETIN_STATUSES)[number];

export const BULLETIN_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "file_invalid",
  "file_in_use",
  "public_copy_failed",
  "too_many",
] as const;
export type BulletinErrorCode = (typeof BULLETIN_ERROR_CODES)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoInstant = z.string().datetime({ offset: true });
const timeZone = z.string().min(1).max(64);

export const bulletinsListBody = z.object({ communitySlug: slug }).strict();
export type BulletinsListBody = z.infer<typeof bulletinsListBody>;

const oneBulletinBody = z.object({ communitySlug: slug, id: uuid }).strict();

export const bulletinsGetBody = oneBulletinBody;
export const bulletinsViewBody = oneBulletinBody;
export const bulletinsOpenBody = oneBulletinBody;
export const bulletinsDownloadBody = oneBulletinBody;
export const bulletinsDuplicateBody = oneBulletinBody;
export type BulletinsOneBody = z.infer<typeof oneBulletinBody>;

export const bulletinsSaveBody = z
  .object({
    communitySlug: slug,
    /** Omit to create. */
    id: uuid.optional(),
    title: z.string().min(1).max(BULLETIN_TITLE_MAX),
    kind: z.enum(BULLETIN_KINDS),
    /** Rich text, for kind "text". */
    html: z.string().max(BULLETIN_RAW_HTML_MAX).optional(),
    /** The checked upload, for kind "pdf". */
    fileId: uuid.optional(),
    /** The form's Status: Draft, Publish or Archive. */
    status: z.enum(["draft", "publish", "archived"]),
    publishAt: isoInstant.optional(),
    publishDate: isoDate.optional(),
    timeZone,
    ...announcementWriteFields,
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.kind === "pdf" && body.fileId === undefined) {
      ctx.addIssue({ code: "custom", path: ["fileId"], message: "required" });
    }
    if (body.kind === "pdf" && body.html !== undefined) {
      ctx.addIssue({ code: "custom", path: ["html"], message: "not_allowed" });
    }
    if (body.kind === "text" && body.html === undefined) {
      ctx.addIssue({ code: "custom", path: ["html"], message: "required" });
    }
    if (body.kind === "text" && body.fileId !== undefined) {
      ctx.addIssue({ code: "custom", path: ["fileId"], message: "not_allowed" });
    }
    if (
      body.status === "publish" &&
      body.publishDate !== undefined &&
      body.publishAt === undefined
    ) {
      ctx.addIssue({ code: "custom", path: ["publishAt"], message: "required" });
    }
  });
export type BulletinsSaveBody = z.infer<typeof bulletinsSaveBody>;

export const bulletinsSetStatusBody = z
  .object({
    communitySlug: slug,
    id: uuid,
    status: z.enum(["published", "draft"]),
    timeZone,
    ...announcementWriteFields,
  })
  .strict();
export type BulletinsSetStatusBody = z.infer<typeof bulletinsSetStatusBody>;

export const bulletinsDeleteBody = z
  .object({
    communitySlug: slug,
    ids: z.array(uuid).min(1).max(BULLETIN_BULK_DELETE_MAX),
  })
  .strict();
export type BulletinsDeleteBody = z.infer<typeof bulletinsDeleteBody>;

export const bulletinRow = z
  .object({
    id: uuid,
    title: z.string(),
    kind: z.enum(BULLETIN_KINDS),
    status: z.enum(BULLETIN_STATUSES),
    publishDate: isoDate,
    publishAt: z.string().nullable(),
    publishedAt: z.string().nullable(),
    views: z.number().int().min(0),
    downloads: z.number().int().min(0),
    /** The name the Users & Roles list shows, or "Unknown". Filled in by the route. */
    author: z.string(),
    createdAt: z.string(),
    /** On list rows. */
    emailSwitch: announcementListSwitch.optional(),
    pushSwitch: announcementListSwitch.optional(),
  })
  .strict();
export type BulletinRow = z.infer<typeof bulletinRow>;

export const bulletinsListResponse = z
  .object({
    bulletins: z.array(bulletinRow),
    stats: z
      .object({
        total: z.number().int().min(0),
        published: z.number().int().min(0),
        draft: z.number().int().min(0),
        views: z.number().int().min(0),
        downloads: z.number().int().min(0),
      })
      .strict(),
    /** Public copies waiting to be removed. */
    pendingRemovals: z.number().int().min(0),
  })
  .strict();
export type BulletinsListResponse = z.infer<typeof bulletinsListResponse>;

/** The Dashboard's read: the community only. */
export const bulletinsRecentBody = z.object({ communitySlug: slug }).strict();
export type BulletinsRecentBody = z.infer<typeof bulletinsRecentBody>;

export const bulletinRecentRow = z
  .object({
    id: uuid,
    title: z.string(),
    publishDate: isoDate,
    views: z.number().int().min(0),
    /** The name the Users & Roles list shows, or "Unknown". Filled in by the route. */
    author: z.string(),
  })
  .strict();
export type BulletinRecentRow = z.infer<typeof bulletinRecentRow>;

export const bulletinsRecentResponse = z
  .object({ bulletins: z.array(bulletinRecentRow).max(4) })
  .strict();
export type BulletinsRecentResponse = z.infer<typeof bulletinsRecentResponse>;

export const bulletinDetail = bulletinRow
  .extend({
    html: z.string().nullable(),
    fileId: uuid.nullable(),
    /** On every answer that is one bulletin. */
    announcement: announcementState.optional(),
  })
  .strict();
export type BulletinDetail = z.infer<typeof bulletinDetail>;

export const bulletinsUrlResponse = z.object({ url: z.string().url() }).strict();
export type BulletinsUrlResponse = z.infer<typeof bulletinsUrlResponse>;

export const bulletinsDeleteResponse = z
  .object({ deleted: z.number().int().min(0).max(BULLETIN_BULK_DELETE_MAX) })
  .strict();
export type BulletinsDeleteResponse = z.infer<typeof bulletinsDeleteResponse>;

/**
 * One item of the `engagement.bulletins` collection (architecture 15.5). An allow-list: it holds
 * only what a parish publishes. Views, downloads and author are not part of it.
 */
export const bulletinsCollectionItem = z.discriminatedUnion("kind", [
  z
    .object({
      id: uuid,
      title: z.string(),
      date: isoDate,
      publishedAt: isoInstant,
      kind: z.literal("pdf"),
      pdfUrl: z.string().url(),
    })
    .strict(),
  z
    .object({
      id: uuid,
      title: z.string(),
      date: isoDate,
      publishedAt: isoInstant,
      kind: z.literal("text"),
      html: z.string(),
    })
    .strict(),
]);
export type BulletinsCollectionItem = z.infer<typeof bulletinsCollectionItem>;
