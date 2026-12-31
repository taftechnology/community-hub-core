import { z } from "zod";

import {
  TEMPLATE_COVER_MAX_BYTES,
  TEMPLATE_FILE_MAX_BYTES,
  TEMPLATE_NAME_MAX,
  TEMPLATE_PIECE_BYTES,
  templatePieceCount,
} from "./website-template-limits.js";

// The library of website templates in the ops console (spec 2026-12-31-jellycube-host-adapter,
// "Website templates"). A template belongs to the platform, not to a community, and holds no
// personal data. The zip travels in pieces, so that every request stays small.

const id = z.string().uuid();

const base64Length = (bytes: number) => 4 * Math.ceil(bytes / 3);

export const WEBSITE_TEMPLATE_STATES = ["sending", "checking", "ready", "failed"] as const;
export type WebsiteTemplateState = (typeof WEBSITE_TEMPLATE_STATES)[number];

export const WEBSITE_TEMPLATE_PROBLEMS = [
  // Jellycube did not take the file.
  "refused",
  // Jellycube took it, and its test build failed.
  "check_failed",
  "unreachable",
  // The service stopped while it was sending the file.
  "interrupted",
] as const;
export type WebsiteTemplateProblem = (typeof WEBSITE_TEMPLATE_PROBLEMS)[number];

/** Every error code the routes answer with, beside the status. */
export const WEBSITE_TEMPLATE_ERROR_CODES = [
  "not_set_up",
  "busy",
  "not_found",
  // Jellycube could not be asked to change it, so nothing was changed.
  "unreachable",
  "file_invalid",
  "cover_invalid",
] as const;
export type WebsiteTemplateErrorCode = (typeof WEBSITE_TEMPLATE_ERROR_CODES)[number];

export const opsWebsiteTemplatesListBody = z.strictObject({});

export const opsWebsiteTemplate = z.strictObject({
  id,
  name: z.string(),
  fileName: z.string(),
  state: z.enum(WEBSITE_TEMPLATE_STATES),
  problem: z.enum(WEBSITE_TEMPLATE_PROBLEMS).nullable(),
  /** What Jellycube said about a template it refused or could not build. */
  detail: z.string().nullable(),
  hasCover: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type OpsWebsiteTemplate = z.infer<typeof opsWebsiteTemplate>;

export const opsWebsiteTemplatesListResponse = z.strictObject({
  /** False where Jellycube's settings are unset. */
  setUp: z.boolean(),
  templates: z.array(opsWebsiteTemplate),
});
export type OpsWebsiteTemplatesListResponse = z.infer<typeof opsWebsiteTemplatesListResponse>;

const name = z.string().trim().min(1).max(TEMPLATE_NAME_MAX);
/** A JPEG. */
const cover = z.base64().min(1).max(base64Length(TEMPLATE_COVER_MAX_BYTES));

export const opsWebsiteTemplateStartBody = z.strictObject({
  name,
  fileName: z.string().trim().min(1).max(200),
  sizeBytes: z.int().min(1).max(TEMPLATE_FILE_MAX_BYTES),
  /** Null for a template without a cover. */
  cover: cover.nullable(),
});
export type OpsWebsiteTemplateStartBody = z.infer<typeof opsWebsiteTemplateStartBody>;

/** Changes what the library shows. The zip is never replaced: a new one is a new template. */
export const opsWebsiteTemplateUpdateBody = z.strictObject({
  id,
  ticketReference: z.string().regex(/^[A-Za-z0-9-]{3,32}$/),
  name,
  /** Null takes the cover away. Left out, the cover stays. */
  cover: cover.nullable().optional(),
});
export type OpsWebsiteTemplateUpdateBody = z.infer<typeof opsWebsiteTemplateUpdateBody>;

export const opsWebsiteTemplateIdBody = z.strictObject({ id });

export const opsWebsiteTemplateStartResponse = z.strictObject({ id });

export const opsWebsiteTemplatePieceBody = z.strictObject({
  id,
  position: z
    .int()
    .min(0)
    .max(templatePieceCount(TEMPLATE_FILE_MAX_BYTES) - 1),
  bytes: z.base64().min(1).max(base64Length(TEMPLATE_PIECE_BYTES)),
});
export type OpsWebsiteTemplatePieceBody = z.infer<typeof opsWebsiteTemplatePieceBody>;

export const opsWebsiteTemplateCoverResponse = z.strictObject({ cover: z.base64() });
