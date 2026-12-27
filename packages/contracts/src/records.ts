import { z } from "zod";

// The staff routes of parish records (spec 2026-12-27-records). Every id travels in a body.

const uuid = z.string().uuid();
const communitySlug = z.string().min(1).max(100);
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** What staff set on a record. */
export const RECORD_STATES = ["open", "completed", "renewed"] as const;
/** What the server answers: an open record is upcoming, due or overdue on the community's day. */
export const RECORD_STATUSES = ["upcoming", "due", "overdue", "completed", "renewed"] as const;
export type RecordStatusValue = (typeof RECORD_STATUSES)[number];

export const RECORD_DOCUMENT_PERIODS = ["today", "week", "month", "year"] as const;

export const MAX_RECORD_DOCUMENTS_AT_ONCE = 10;

/** The server trims and measures the title; this only bounds the request. */
const recordFields = {
  title: z.string().max(1000),
  dueDate: dateOnly,
  notifyBeforeDays: z.number().int().min(0).max(365).optional(),
  autoRenewal: z.boolean(),
};

export const recordsListBody = z.object({ communitySlug }).strict();
export const recordsReadBody = z.object({ communitySlug, id: uuid }).strict();
export const recordsCreateBody = z
  .object({ communitySlug, ...recordFields, state: z.enum(RECORD_STATES).optional() })
  .strict();
export const recordsUpdateBody = z
  .object({
    communitySlug,
    id: uuid,
    version: z.number().int().min(1),
    ...recordFields,
    state: z.enum(RECORD_STATES),
  })
  .strict();
export const recordsDeleteBody = z.object({ communitySlug, id: uuid }).strict();

const cursor = z.object({ createdAt: z.string().datetime(), id: uuid }).strict();

export const recordsDocumentsListBody = z
  .object({
    communitySlug,
    /** Part of a record's title. */
    search: z.string().max(255).optional(),
    period: z.enum(RECORD_DOCUMENT_PERIODS).optional(),
    day: dateOnly.optional(),
    cursor: cursor.optional(),
  })
  .strict()
  .refine((body) => body.period === undefined || body.day === undefined);

export const recordsDocumentsAddBody = z
  .object({
    communitySlug,
    recordId: uuid,
    files: z
      .array(z.object({ fileId: uuid, name: z.string().max(1000) }).strict())
      .min(1)
      .max(MAX_RECORD_DOCUMENTS_AT_ONCE),
    /** "These documents hold no child's details." */
    noChildDetails: z.literal(true),
  })
  .strict();
export const recordsDocumentsOpenBody = z.object({ communitySlug, id: uuid }).strict();
export const recordsDocumentsRemoveBody = z.object({ communitySlug, id: uuid }).strict();

export type RecordsListBody = z.infer<typeof recordsListBody>;
export type RecordsReadBody = z.infer<typeof recordsReadBody>;
export type RecordsCreateBody = z.infer<typeof recordsCreateBody>;
export type RecordsUpdateBody = z.infer<typeof recordsUpdateBody>;
export type RecordsDeleteBody = z.infer<typeof recordsDeleteBody>;
export type RecordsDocumentsListBody = z.infer<typeof recordsDocumentsListBody>;
export type RecordsDocumentsAddBody = z.infer<typeof recordsDocumentsAddBody>;
export type RecordsDocumentsOpenBody = z.infer<typeof recordsDocumentsOpenBody>;
export type RecordsDocumentsRemoveBody = z.infer<typeof recordsDocumentsRemoveBody>;

const record = z
  .object({
    id: uuid,
    version: z.number().int(),
    title: z.string(),
    dueDate: dateOnly,
    notifyBeforeDays: z.number().int(),
    autoRenewal: z.boolean(),
    state: z.enum(RECORD_STATES),
    status: z.enum(RECORD_STATUSES),
    createdAt: z.string(),
  })
  .strict();

const documentShape = {
  id: uuid,
  recordId: uuid,
  name: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int(),
  createdAt: z.string(),
};

export const recordsListResponse = z
  .object({ records: z.array(record), timeZone: z.string() })
  .strict();
export const recordsReadResponse = z
  .object({ record, documents: z.array(z.object(documentShape).strict()) })
  .strict();
export const recordsCreateResponse = z.object({ id: uuid }).strict();
export const recordsUpdateResponse = z.object({ updated: z.literal(true) }).strict();
export const recordsDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export const recordsDocumentsListResponse = z
  .object({
    documents: z.array(z.object({ ...documentShape, recordTitle: z.string() }).strict()),
    next: cursor.nullable(),
    /** The zone the date filters counted in. */
    timeZone: z.string(),
  })
  .strict();
export const recordsDocumentsAddResponse = z.object({ ids: z.array(uuid) }).strict();
export const recordsDocumentsOpenResponse = z.object({ url: z.string() }).strict();
export const recordsDocumentsRemoveResponse = z.object({ removed: z.literal(true) }).strict();

export type RecordsListResponse = z.infer<typeof recordsListResponse>;
export type RecordsReadResponse = z.infer<typeof recordsReadResponse>;
export type RecordsCreateResponse = z.infer<typeof recordsCreateResponse>;
export type RecordsUpdateResponse = z.infer<typeof recordsUpdateResponse>;
export type RecordsDeleteResponse = z.infer<typeof recordsDeleteResponse>;
export type RecordsDocumentsListResponse = z.infer<typeof recordsDocumentsListResponse>;
export type RecordsDocumentsAddResponse = z.infer<typeof recordsDocumentsAddResponse>;
export type RecordsDocumentsOpenResponse = z.infer<typeof recordsDocumentsOpenResponse>;
export type RecordsDocumentsRemoveResponse = z.infer<typeof recordsDocumentsRemoveResponse>;
