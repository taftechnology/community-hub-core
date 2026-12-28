import { z } from "zod";

// The staff routes of volunteers (spec 2026-12-27-volunteers). Every id travels in a body. A check
// number is in no answer but the one that views it.

const uuid = z.string().uuid();
const communitySlug = z.string().min(1).max(100);
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const VOLUNTEER_MINISTRY_AREAS = [
  "childrens_ministry",
  "youth_young_adults",
  "choir_music",
  "pastoral_care",
  "hospitality",
  "finance",
  "safety",
  "facilities",
  "other",
] as const;
export const VOLUNTEER_STATUS_VALUES = [
  "pending_review",
  "approved",
  "rejected",
  "archived",
] as const;
export const VOLUNTEER_CHECK_KINDS = [
  "working_with_children",
  "blue_card",
  "ochre_card",
  "vulnerable_people",
  "police",
  "other",
] as const;
export const VOLUNTEER_CHECK_STATE_CODES = [
  "ACT",
  "NSW",
  "NT",
  "QLD",
  "SA",
  "TAS",
  "VIC",
  "WA",
] as const;
export const VOLUNTEER_CHECK_RESULTS = [
  "cleared",
  "in_progress",
  "not_cleared",
  "not_found",
] as const;
/** Where a volunteer who works with children stands on the community's day. */
export const VOLUNTEER_CHECK_STATUSES = [
  "current",
  "expiring",
  "expired",
  "in_progress",
  "not_cleared",
  "not_checked",
] as const;

export const MAX_VOLUNTEER_DOCUMENTS_AT_ONCE = 10;

const optionalText = (max: number) => z.string().max(max).nullable().optional();

/** The server trims and measures the text; these bounds only limit the request. */
const volunteerFields = {
  birthDate: dateOnly,
  previousNames: optionalText(1000),
  ministryAreas: z.array(z.enum(VOLUNTEER_MINISTRY_AREAS)).min(1).max(9),
  roleTitle: z.string().max(1000),
  worksWithChildren: z.boolean(),
  emergencyContact: z
    .object({
      name: optionalText(500),
      phone: optionalText(100),
      relationship: optionalText(200),
    })
    .strict()
    .nullable()
    .optional(),
  notes: optionalText(5000),
};

const byId = z.object({ communitySlug, id: uuid }).strict();

export const volunteersListBody = z.object({ communitySlug }).strict();
export const volunteersReadBody = byId;
export const volunteersCreateBody = z
  .object({
    communitySlug,
    fullName: z.string().min(1).max(200),
    email: z.string().min(1).max(320),
    phone: optionalText(40),
    address: optionalText(500),
    ...volunteerFields,
  })
  .strict();
export const volunteersUpdateBody = z
  .object({ communitySlug, id: uuid, version: z.number().int().min(1), ...volunteerFields })
  .strict();
export const volunteersStatusBody = z
  .object({ communitySlug, id: uuid, status: z.enum(VOLUNTEER_STATUS_VALUES) })
  .strict();
export const volunteersDeleteBody = byId;
export const volunteersIdentityCheckedBody = z
  .object({ communitySlug, id: uuid, checked: z.boolean() })
  .strict();

export const volunteersChecksAddBody = z
  .object({
    communitySlug,
    volunteerId: uuid,
    kind: z.enum(VOLUNTEER_CHECK_KINDS),
    state: z.enum(VOLUNTEER_CHECK_STATE_CODES).nullable().optional(),
    number: optionalText(200),
    result: z.enum(VOLUNTEER_CHECK_RESULTS),
    checkedOn: dateOnly,
    expiresOn: dateOnly.nullable().optional(),
    /** "I looked this up on the state's official service today or on the date above." */
    confirmed: z.literal(true),
  })
  .strict()
  .refine(
    (body) =>
      body.result !== "cleared" ||
      body.kind === "police" ||
      body.kind === "other" ||
      (body.expiresOn !== undefined && body.expiresOn !== null),
  );
export const volunteersChecksRemoveBody = byId;
export const volunteersChecksNumberBody = byId;

const cursor = z.object({ createdAt: z.string().datetime(), id: uuid }).strict();

export const volunteersDocumentsListBody = z
  .object({
    communitySlug,
    /** Part of a volunteer's name. */
    search: z.string().max(255).optional(),
    cursor: cursor.optional(),
  })
  .strict();
export const volunteersDocumentsAddBody = z
  .object({
    communitySlug,
    volunteerId: uuid,
    files: z
      .array(z.object({ fileId: uuid, name: z.string().max(1000) }).strict())
      .min(1)
      .max(MAX_VOLUNTEER_DOCUMENTS_AT_ONCE),
    /** "These documents hold no child's details." */
    noChildDetails: z.literal(true),
  })
  .strict();
export const volunteersDocumentsOpenBody = byId;
export const volunteersDocumentsRemoveBody = byId;

export type VolunteersCreateBody = z.infer<typeof volunteersCreateBody>;
export type VolunteersUpdateBody = z.infer<typeof volunteersUpdateBody>;
export type VolunteersStatusBody = z.infer<typeof volunteersStatusBody>;
export type VolunteersIdentityCheckedBody = z.infer<typeof volunteersIdentityCheckedBody>;
export type VolunteersChecksAddBody = z.infer<typeof volunteersChecksAddBody>;
export type VolunteersDocumentsListBody = z.infer<typeof volunteersDocumentsListBody>;
export type VolunteersDocumentsAddBody = z.infer<typeof volunteersDocumentsAddBody>;

const rowShape = {
  id: uuid,
  version: z.number().int(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  contactDeleted: z.boolean(),
  roleTitle: z.string(),
  ministryAreas: z.array(z.enum(VOLUNTEER_MINISTRY_AREAS)),
  worksWithChildren: z.boolean(),
  status: z.enum(VOLUNTEER_STATUS_VALUES),
  check: z
    .object({
      status: z.enum(VOLUNTEER_CHECK_STATUSES),
      expiresOn: dateOnly.nullable(),
    })
    .strict()
    .nullable(),
  createdAt: z.string(),
};

const check = z
  .object({
    id: uuid,
    kind: z.enum(VOLUNTEER_CHECK_KINDS),
    state: z.enum(VOLUNTEER_CHECK_STATE_CODES).nullable(),
    hasNumber: z.boolean(),
    result: z.enum(VOLUNTEER_CHECK_RESULTS),
    checkedOn: dateOnly,
    expiresOn: dateOnly.nullable(),
    checkedName: z.string(),
    checkedBirthDate: dateOnly,
    recordedBy: uuid,
    createdAt: z.string(),
  })
  .strict();

const detail = z
  .object({
    ...rowShape,
    birthDate: dateOnly.nullable(),
    previousNames: z.string().nullable(),
    emergencyContact: z
      .object({
        name: z.string().nullable(),
        phone: z.string().nullable(),
        relationship: z.string().nullable(),
      })
      .strict()
      .nullable(),
    notes: z.string().nullable(),
    statusChangedAt: z.string().nullable(),
    statusChangedBy: uuid.nullable(),
    identityCheckedAt: z.string().nullable(),
    identityCheckedBy: uuid.nullable(),
    checks: z.array(check),
  })
  .strict();

const documentShape = {
  id: uuid,
  volunteerId: uuid,
  name: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int(),
  createdAt: z.string(),
};

export const volunteersListResponse = z
  .object({ volunteers: z.array(z.object(rowShape).strict()), timeZone: z.string() })
  .strict();
export const volunteersReadResponse = z
  .object({ volunteer: detail, documents: z.array(z.object(documentShape).strict()) })
  .strict();
export const volunteersCreateResponse = z.object({ id: uuid }).strict();
export const volunteersUpdateResponse = z.object({ updated: z.literal(true) }).strict();
export const volunteersDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export const volunteersChecksAddResponse = z.object({ id: uuid }).strict();
export const volunteersChecksRemoveResponse = z.object({ removed: z.literal(true) }).strict();
export const volunteersChecksNumberResponse = z.object({ number: z.string() }).strict();
export const volunteersDocumentsListResponse = z
  .object({
    documents: z.array(z.object({ ...documentShape, volunteerName: z.string() }).strict()),
    next: cursor.nullable(),
    timeZone: z.string(),
  })
  .strict();
export const volunteersDocumentsAddResponse = z.object({ ids: z.array(uuid) }).strict();
export const volunteersDocumentsOpenResponse = z.object({ url: z.string() }).strict();
export const volunteersDocumentsRemoveResponse = z.object({ removed: z.literal(true) }).strict();

export type VolunteersListResponse = z.infer<typeof volunteersListResponse>;
export type VolunteersReadResponse = z.infer<typeof volunteersReadResponse>;
export type VolunteersCreateResponse = z.infer<typeof volunteersCreateResponse>;
export type VolunteersUpdateResponse = z.infer<typeof volunteersUpdateResponse>;
export type VolunteersDeleteResponse = z.infer<typeof volunteersDeleteResponse>;
export type VolunteersChecksAddResponse = z.infer<typeof volunteersChecksAddResponse>;
export type VolunteersChecksRemoveResponse = z.infer<typeof volunteersChecksRemoveResponse>;
export type VolunteersChecksNumberResponse = z.infer<typeof volunteersChecksNumberResponse>;
export type VolunteersDocumentsListResponse = z.infer<typeof volunteersDocumentsListResponse>;
export type VolunteersDocumentsAddResponse = z.infer<typeof volunteersDocumentsAddResponse>;
export type VolunteersDocumentsOpenResponse = z.infer<typeof volunteersDocumentsOpenResponse>;
export type VolunteersDocumentsRemoveResponse = z.infer<typeof volunteersDocumentsRemoveResponse>;
