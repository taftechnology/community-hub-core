import { z } from "zod";

const uuid = z.string().uuid();

/** A form slug: lower-case words joined by single hyphens (architecture 15.5, spec Data). */
export const FORM_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const slug = z.string().min(1).max(80).regex(FORM_SLUG_PATTERN);

/** The public enquiry reference: the community's day, a hyphen and six characters with no look-alikes. */
export const FORM_REFERENCE_PATTERN = /^\d{8}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;

export const FORM_FIELD_TYPES = [
  "title",
  "section",
  "name",
  "text",
  "email",
  "phone",
  "textarea",
  "date",
  "dropdown",
  "radio",
  "checkbox",
  "consent",
  "repeater",
  "file",
] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

export const FORM_COLUMN_TYPES = ["text", "number", "dropdown", "date"] as const;

/** The "Show this only when" rule of spec B: the shape the builder stores on an element (not on a repeater column). */
export const FORM_VISIBLE_WHEN_OPERATORS = ["equals", "includes"] as const;
export const formVisibleWhen = z
  .object({
    field: uuid,
    operator: z.enum(FORM_VISIBLE_WHEN_OPERATORS),
    values: z.array(z.string().min(1).max(100)).min(1).max(20),
  })
  .strict();
export type FormVisibleWhen = z.infer<typeof formVisibleWhen>;

export const FORM_TURNSTILE_TOKEN_MAX = 2_048;
export const FORM_ANSWERS_MAX_BYTES = 48 * 1024;
export const FORM_BODY_MAX_BYTES = 64 * 1024;

// ---- Public read: GET /v1/public/forms/schema ------------------------------------------------

export const publicFormSchemaQuery = z.object({ community: uuid, form: slug }).strict();
export type PublicFormSchemaQuery = z.infer<typeof publicFormSchemaQuery>;

const publicOption = z.object({ value: z.string(), label: z.string() }).strict();

const publicColumn = z
  .object({
    key: uuid,
    type: z.enum(FORM_COLUMN_TYPES),
    label: z.string(),
    required: z.boolean(),
    options: z.array(publicOption).optional(),
    max_length: z.number().int().positive().optional(),
  })
  .strict();

const publicLayout = z
  .object({
    size: z.number().int().min(1).max(6).optional(),
    align: z.enum(["left", "center", "right"]).optional(),
    columns: z.number().int().min(1).max(4).optional(),
    tabletColumns: z.number().int().min(1).max(4).optional(),
    mobileColumns: z.number().int().min(1).max(4).optional(),
    direction: z.enum(["row", "column"]).optional(),
  })
  .strict();

export interface PublicFormField {
  key: string;
  type: FormFieldType;
  label: string;
  help?: string | undefined;
  placeholder?: string | undefined;
  required: boolean;
  width: "full" | "half";
  options?: { value: string; label: string }[] | undefined;
  max_length?: number | undefined;
  columns?: z.infer<typeof publicColumn>[] | undefined;
  layout?: z.infer<typeof publicLayout> | undefined;
  fields?: PublicFormField[] | undefined;
  accept?: string[] | undefined;
  max_bytes?: number | undefined;
  visible_when?: FormVisibleWhen | undefined;
}

/**
 * One item of the public schema: an allow-list. It never carries the classification, the contact
 * mapping, the date kind, the recipients, the settings, the status or any id other than the field
 * key. Strict, so a stored property can never travel by accident (architecture 15.5).
 */
export const publicFormField: z.ZodType<PublicFormField> = z.lazy(() =>
  z
    .object({
      key: uuid,
      type: z.enum(FORM_FIELD_TYPES),
      label: z.string(),
      help: z.string().optional(),
      placeholder: z.string().optional(),
      required: z.boolean(),
      width: z.enum(["full", "half"]),
      options: z.array(publicOption).optional(),
      max_length: z.number().int().positive().optional(),
      columns: z.array(publicColumn).optional(),
      layout: publicLayout.optional(),
      fields: z.array(publicFormField).optional(),
      /** A file item only: the accepted extensions and the byte limit. Never a bucket, key or policy. */
      accept: z.array(z.string()).optional(),
      max_bytes: z.number().int().positive().optional(),
      /** The rule that shows this element, on any element (spec B). */
      visible_when: formVisibleWhen.optional(),
    })
    .strict(),
);

export const publicFormSchema = z
  .object({
    form: z.object({ slug, title: z.string(), description: z.string().nullable() }).strict(),
    version: z.number().int().positive(),
    schema_version: z.literal(2),
    asks_under_18: z.literal(true),
    confirmation_message: z.string(),
    fields: z.array(publicFormField),
  })
  .strict();
export type PublicFormSchema = z.infer<typeof publicFormSchema>;

// ---- Public submit: POST /v1/public/forms/submissions ----------------------------------------

/**
 * The submit body, snake_case like giving. `under_18` is a boolean here and the answers are not
 * inspected: unknown keys, missing answers and wrong types are the server's 422 `invalid_answers`
 * against the published version, not a schema failure.
 */
export const formSubmitBody = z
  .object({
    community: uuid,
    form: slug,
    version: z.number().int().positive(),
    token: uuid,
    turnstile_token: z.string().min(1).max(FORM_TURNSTILE_TOKEN_MAX),
    under_18: z.boolean(),
    answers: z.record(z.string(), z.unknown()),
  })
  .strict();
export type FormSubmitBody = z.infer<typeof formSubmitBody>;

export const formSubmitResponse = z
  .object({ reference: z.string().regex(FORM_REFERENCE_PATTERN) })
  .strict();
export type FormSubmitResponse = z.infer<typeof formSubmitResponse>;

// ---- Public upload: POST /v1/public/forms/uploads --------------------------------------------

/** The eleven content types a visitor's file may declare. The server checks the bytes, never the name. */
export const FORM_UPLOAD_CONTENT_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/csv",
] as const;
export const FORM_UPLOAD_MAX_BYTES = 10_485_760;

/** No file name is sent at this step: the request names the field and declares a type and a size. */
export const publicFormUploadRequest = z
  .object({
    community: uuid,
    form: slug,
    version: z.number().int().positive(),
    field: uuid,
    content_type: z.enum(FORM_UPLOAD_CONTENT_TYPES),
    size: z.number().int().min(1).max(FORM_UPLOAD_MAX_BYTES),
    turnstile_token: z.string().min(1).max(FORM_TURNSTILE_TOKEN_MAX),
  })
  .strict();
export type PublicFormUploadRequest = z.infer<typeof publicFormUploadRequest>;

/** 200: the single-use token, its expiry, and the presigned POST the browser sends the file to. */
export const publicFormUploadAnswer = z
  .object({
    upload: uuid,
    expires_at: z.string().datetime(),
    post: z.object({ url: z.string().url(), fields: z.record(z.string(), z.string()) }).strict(),
  })
  .strict();

/** The refusals that carry a body. 404 and 415 are bare and have none. */
export const publicFormUploadRefusal = z
  .object({
    error: z.enum(["invalid", "turnstile_failed", "form_changed", "rate_limited", "unavailable"]),
    fields: z.array(z.string()).optional(),
  })
  .strict();

export const publicFormUploadResponse = z.union([publicFormUploadAnswer, publicFormUploadRefusal]);
export type PublicFormUploadResponse = z.infer<typeof publicFormUploadResponse>;

// ---- Staff Forms routes: POST /v1/forms/... --------------------------------------------------
// Camel-case bodies with the community slug (the Events convention). The definition and the
// settings are objects the forms domain validates in full; this layer only fixes their outer shape,
// so a refusal of a field is a 422 with field keys, never a schema failure that echoes a value.

const communitySlug = z.string().min(1).max(100);
const titleText = z.string().min(1).max(500);
const descriptionText = z.string().max(2_000).nullable();
const definitionObject = z.record(z.string(), z.unknown());
const settingsObject = z.record(z.string(), z.unknown());

export const FORM_STATUS_VALUES = ["draft", "active", "inactive", "archived"] as const;
export const FORM_STATUS_ACTIONS = ["activate", "deactivate", "archive", "restore"] as const;
export const FORM_RECIPIENTS_MAX = 50;
export const FORM_ORIGINS_MAX = 20;

const recipientUserIds = z.array(uuid).max(FORM_RECIPIENTS_MAX);

export const formsListBody = z
  .object({
    communitySlug,
    search: z.string().max(100).optional(),
    status: z.enum(FORM_STATUS_VALUES).optional(),
    includeSystem: z.boolean().optional(),
  })
  .strict();
export type FormsListBody = z.infer<typeof formsListBody>;

export const formsGetBody = z.object({ communitySlug, formId: uuid }).strict();
export type FormsGetBody = z.infer<typeof formsGetBody>;

export const formsCreateBody = z
  .object({
    communitySlug,
    title: titleText,
    description: descriptionText.optional(),
    definition: definitionObject,
    settings: settingsObject.optional(),
    recipientUserIds: recipientUserIds.optional(),
  })
  .strict();
export type FormsCreateBody = z.infer<typeof formsCreateBody>;

export const formsSaveDraftBody = z
  .object({
    communitySlug,
    formId: uuid,
    expectedRowVersion: z.number().int().positive(),
    title: titleText,
    description: descriptionText.optional(),
    definition: definitionObject,
    settings: settingsObject.optional(),
    recipientUserIds: recipientUserIds.optional(),
  })
  .strict();
export type FormsSaveDraftBody = z.infer<typeof formsSaveDraftBody>;

export const formsPublishBody = z
  .object({ communitySlug, formId: uuid, expectedRowVersion: z.number().int().positive() })
  .strict();
export type FormsPublishBody = z.infer<typeof formsPublishBody>;

export const formsSetStatusBody = z
  .object({
    communitySlug,
    formId: uuid,
    action: z.enum(FORM_STATUS_ACTIONS),
    expectedRowVersion: z.number().int().positive().optional(),
  })
  .strict();
export type FormsSetStatusBody = z.infer<typeof formsSetStatusBody>;

export const formsDuplicateBody = z.object({ communitySlug, formId: uuid }).strict();
export type FormsDuplicateBody = z.infer<typeof formsDuplicateBody>;

export const formsDeleteBody = z.object({ communitySlug, formId: uuid }).strict();
export type FormsDeleteBody = z.infer<typeof formsDeleteBody>;

export const formsRecipientCandidatesBody = z.object({ communitySlug }).strict();
export type FormsRecipientCandidatesBody = z.infer<typeof formsRecipientCandidatesBody>;

export const formsOriginsGetBody = z.object({ communitySlug }).strict();
export type FormsOriginsGetBody = z.infer<typeof formsOriginsGetBody>;

export const formsOriginsSaveBody = z
  .object({ communitySlug, origins: z.array(z.string().max(200)).max(FORM_ORIGINS_MAX) })
  .strict();
export type FormsOriginsSaveBody = z.infer<typeof formsOriginsSaveBody>;

export const formsInstallReadyMadeBody = z.object({ communitySlug }).strict();
export type FormsInstallReadyMadeBody = z.infer<typeof formsInstallReadyMadeBody>;

const formVersionJson = z
  .object({
    number: z.number().int().positive(),
    state: z.enum(["draft", "published", "retired"]),
    definition: definitionObject,
    settings: settingsObject,
    publishedAt: z.string().nullable(),
  })
  .strict();

export const formDetailJson = z
  .object({
    id: uuid,
    slug,
    title: z.string(),
    description: z.string().nullable(),
    status: z.enum(FORM_STATUS_VALUES),
    rowVersion: z.number().int().positive(),
    createdAt: z.string(),
    updatedAt: z.string(),
    submissionCount: z.number().int().min(0),
    draft: formVersionJson.nullable(),
    published: formVersionJson.nullable(),
    recipientUserIds: z.array(uuid),
    uploads_available: z.boolean(),
  })
  .strict();
export type FormDetailJson = z.infer<typeof formDetailJson>;

export const formsListResponse = z
  .object({
    forms: z.array(
      z
        .object({
          id: uuid,
          slug,
          title: z.string(),
          status: z.enum(FORM_STATUS_VALUES),
          rowVersion: z.number().int().positive(),
          updatedAt: z.string(),
          submissionCount: z.number().int().min(0),
        })
        .strict(),
    ),
    stats: z
      .object({
        total: z.number().int().min(0),
        active: z.number().int().min(0),
        inactiveAndDraft: z.number().int().min(0),
        totalSubmissions: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
export type FormsListResponse = z.infer<typeof formsListResponse>;

export const formsDeleteResponse = z
  .object({ submissionsDeleted: z.number().int().min(0) })
  .strict();
export type FormsDeleteResponse = z.infer<typeof formsDeleteResponse>;

export const formsRecipientCandidatesResponse = z
  .object({ candidates: z.array(z.object({ userId: uuid, name: z.string() }).strict()) })
  .strict();
export type FormsRecipientCandidatesResponse = z.infer<typeof formsRecipientCandidatesResponse>;

export const formsOriginsResponse = z.object({ origins: z.array(z.string()) }).strict();
export type FormsOriginsResponse = z.infer<typeof formsOriginsResponse>;

export const formsInstallReadyMadeResponse = z.object({ created: z.array(slug) }).strict();
export type FormsInstallReadyMadeResponse = z.infer<typeof formsInstallReadyMadeResponse>;

/** A 422 from a form save: the code and the keys of the fields that failed, never a value. */
export const formsRefusal = z
  .object({ error: z.string(), fields: z.array(z.string()).optional() })
  .strict();
export type FormsRefusal = z.infer<typeof formsRefusal>;

// ---- Enquiries (the inbox): POST /v1/enquiries/... ----------------------------------------------

const calendarDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number) as [number, number, number];
    const made = new Date(Date.UTC(y, m - 1, d));
    return made.getUTCFullYear() === y && made.getUTCMonth() === m - 1 && made.getUTCDate() === d;
  });

/** Filters are sent in the body, never in the address bar. `to` is inclusive. */
const enquiryFilters = {
  formId: uuid.optional(),
  from: calendarDay.optional(),
  to: calendarDay.optional(),
  search: z.string().max(100).optional(),
};

export const enquiriesListBody = z
  .object({ communitySlug, ...enquiryFilters, cursor: z.string().min(1).max(300).optional() })
  .strict();
export type EnquiriesListBody = z.infer<typeof enquiriesListBody>;

export const enquiriesSummaryBody = z.object({ communitySlug }).strict();
export type EnquiriesSummaryBody = z.infer<typeof enquiriesSummaryBody>;

export const enquiriesRecentBody = z.object({ communitySlug }).strict();
export type EnquiriesRecentBody = z.infer<typeof enquiriesRecentBody>;

export const enquiriesGetBody = z.object({ communitySlug, submissionId: uuid }).strict();
export type EnquiriesGetBody = z.infer<typeof enquiriesGetBody>;

export const enquiriesExportBody = z.object({ communitySlug, ...enquiryFilters }).strict();
export type EnquiriesExportBody = z.infer<typeof enquiriesExportBody>;

export const enquiriesDeleteBody = z.object({ communitySlug, submissionId: uuid }).strict();
export type EnquiriesDeleteBody = z.infer<typeof enquiriesDeleteBody>;

export const enquiriesChildFieldViewBody = z
  .object({ communitySlug, submissionId: uuid, fieldKey: uuid })
  .strict();
export type EnquiriesChildFieldViewBody = z.infer<typeof enquiriesChildFieldViewBody>;

export const enquiriesListResponse = z
  .object({
    rows: z.array(
      z
        .object({
          id: uuid,
          reference: z.string(),
          formId: uuid,
          formTitle: z.string(),
          submittedAt: z.string(),
          isMinor: z.boolean(),
          name: z.string().nullable(),
          email: z.string().nullable(),
          phone: z.string().nullable(),
        })
        .strict(),
    ),
    total: z.number().int().min(0),
    nextCursor: z.string().nullable(),
    /** The community's saved time zone, which counts and dates are read in; null when none is saved. */
    timeZone: z.string().nullable(),
  })
  .strict();
export type EnquiriesListResponse = z.infer<typeof enquiriesListResponse>;

export const enquiriesSummaryResponse = z
  .object({
    total: z.number().int().min(0),
    thisWeek: z.number().int().min(0),
    today: z.number().int().min(0),
  })
  .strict();
export type EnquiriesSummaryResponse = z.infer<typeof enquiriesSummaryResponse>;

export const enquiriesRecentResponse = z
  .object({
    rows: z.array(
      z
        .object({
          id: uuid,
          reference: z.string(),
          formTitle: z.string(),
          submittedAt: z.string(),
          isMinor: z.boolean(),
          preview: z.array(z.object({ label: z.string(), text: z.string() }).strict()),
        })
        .strict(),
    ),
  })
  .strict();
export type EnquiriesRecentResponse = z.infer<typeof enquiriesRecentResponse>;

export type EnquiryViewItemJson =
  | { readonly kind: "heading"; readonly key: string; readonly text: string }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly label: string;
      readonly items: readonly EnquiryViewItemJson[];
    }
  | {
      readonly kind: "answer";
      readonly key: string;
      readonly type: FormFieldType;
      readonly label: string;
      readonly state: "answered" | "empty" | "restricted" | "not_asked";
      readonly text?: string | undefined;
      readonly value?: unknown;
      /** A file answer's name, type and size (A25): an adult who may read the field only. */
      readonly file?:
        { readonly name: string; readonly type: string; readonly size: number } | undefined;
    };

const enquiryViewItem: z.ZodType<EnquiryViewItemJson> = z.lazy(() =>
  z.union([
    z.object({ kind: z.literal("heading"), key: z.string(), text: z.string() }).strict(),
    z
      .object({
        kind: z.literal("group"),
        key: z.string(),
        label: z.string(),
        items: z.array(enquiryViewItem),
      })
      .strict(),
    z
      .object({
        kind: z.literal("answer"),
        key: z.string(),
        type: z.enum(FORM_FIELD_TYPES),
        label: z.string(),
        state: z.enum(["answered", "empty", "restricted", "not_asked"]),
        text: z.string().optional(),
        value: z.unknown().optional(),
        file: z
          .object({ name: z.string(), type: z.string(), size: z.number().int().min(0) })
          .strict()
          .optional(),
      })
      .strict(),
  ]),
);

export const enquiriesGetResponse = z
  .object({
    id: uuid,
    reference: z.string(),
    formId: uuid,
    formTitle: z.string(),
    versionNumber: z.number().int().positive(),
    submittedAt: z.string(),
    isMinor: z.boolean(),
    /** The linked contact, only for a holder of `people.view`. */
    personId: uuid.nullable(),
    view: z.union([
      z.object({ kind: z.literal("adult"), items: z.array(enquiryViewItem) }).strict(),
      z
        .object({
          kind: z.literal("child"),
          fields: z.array(
            z
              .object({ key: z.string(), type: z.enum(FORM_FIELD_TYPES), label: z.string() })
              .strict(),
          ),
        })
        .strict(),
    ]),
  })
  .strict();
export type EnquiriesGetResponse = Omit<z.infer<typeof enquiriesGetResponse>, "view"> & {
  readonly view:
    | { readonly kind: "adult"; readonly items: readonly EnquiryViewItemJson[] }
    | {
        readonly kind: "child";
        readonly fields: readonly {
          readonly key: string;
          readonly type: FormFieldType;
          readonly label: string;
        }[];
      };
};

export const enquiriesDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export type EnquiriesDeleteResponse = z.infer<typeof enquiriesDeleteResponse>;

export const enquiriesChildFieldViewResponse = z.object({ value: z.unknown() }).strict();
export type EnquiriesChildFieldViewResponse = z.infer<typeof enquiriesChildFieldViewResponse>;

/** An adult's attachment open: the submission and the file field of that submission. */
export const enquiriesAttachmentOpenRequest = z
  .object({ communitySlug, submissionId: uuid, fieldKey: uuid })
  .strict();
export type EnquiriesAttachmentOpenRequest = z.infer<typeof enquiriesAttachmentOpenRequest>;

/** The short link: inline only for a PDF or a raster image; `expires_in` is the link's lifetime. */
export const enquiriesAttachmentOpenResponse = z
  .object({
    url: z.string().min(1),
    disposition: z.enum(["inline", "attachment"]),
    expires_in: z.literal(300),
  })
  .strict();
export type EnquiriesAttachmentOpenResponse = z.infer<typeof enquiriesAttachmentOpenResponse>;

/** A child's attachment open: the submission and the file field of that submission (ADR 0017). */
export const enquiriesChildAttachmentOpenRequest = z
  .object({ communitySlug, submissionId: uuid, fieldKey: uuid })
  .strict();
export type EnquiriesChildAttachmentOpenRequest = z.infer<
  typeof enquiriesChildAttachmentOpenRequest
>;

/** A child's link: always `attachment` (never inline), and it lasts 60 seconds. */
export const enquiriesChildAttachmentOpenResponse = z
  .object({
    url: z.string().min(1),
    disposition: z.literal("attachment"),
    expires_in: z.literal(60),
  })
  .strict();
export type EnquiriesChildAttachmentOpenResponse = z.infer<
  typeof enquiriesChildAttachmentOpenResponse
>;

/** The refusal codes of the child View that a client can act on. */
export const enquiriesChildFieldViewRefusal = z
  .object({ code: z.enum(["recovery_session", "fresh_required"]) })
  .strict();

/** The export's two counts travel in these headers; the body is the CSV. */
export const ENQUIRIES_EXPORT_LEFT_OUT_HEADER = "x-enquiries-left-out";
export const ENQUIRIES_EXPORT_TRUNCATED_HEADER = "x-enquiries-truncated";
