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
] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

export const FORM_COLUMN_TYPES = ["text", "number", "dropdown", "date"] as const;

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
    })
    .strict(),
);

export const publicFormSchema = z
  .object({
    form: z.object({ slug, title: z.string(), description: z.string().nullable() }).strict(),
    version: z.number().int().positive(),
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
