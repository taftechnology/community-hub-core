import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("forms.form.created");
defineAuditPurpose("forms.form.created");
defineAuditAction("forms.form.updated");
defineAuditPurpose("forms.form.updated");
defineAuditAction("forms.form.published");
defineAuditPurpose("forms.form.published");
defineAuditAction("forms.form.status_changed");
defineAuditPurpose("forms.form.status_changed");
defineAuditAction("forms.form.duplicated");
defineAuditPurpose("forms.form.duplicated");
defineAuditAction("forms.form.deleted");
defineAuditPurpose("forms.form.deleted");
defineAuditAction("forms.form.restored");
defineAuditPurpose("forms.form.restored");
defineAuditAction("forms.form.deleted_now");
defineAuditPurpose("forms.form.deleted_now");
defineAuditAction("forms.form.purged");
defineAuditPurpose("forms.form.purged");
defineAuditAction("forms.form.origins_changed");
defineAuditPurpose("forms.form.origins_changed");
defineAuditAction("forms.permission.denied");
defineAuditPurpose("forms.permission.denied");
defineAuditAction("forms.submission.read");
defineAuditPurpose("forms.submission.read");
defineAuditAction("forms.submission.read_restricted");
defineAuditPurpose("forms.submission.read_restricted");
defineAuditAction("forms.submission.deleted");
defineAuditPurpose("forms.submission.deleted");
defineAuditAction("forms.submission.purged");
defineAuditPurpose("forms.submission.purged");
defineAuditAction("forms.submissions.exported");
defineAuditPurpose("forms.submissions.exported");
defineAuditAction("forms.child_field.viewed");
defineAuditPurpose("forms.child_field.viewed");
defineAuditAction("forms.attachment.opened");
defineAuditPurpose("forms.attachment.opened");
defineAuditAction("forms.child_attachment.opened");
defineAuditPurpose("forms.child_attachment.opened");
// The View's own purpose is named apart from its action, as the people View's is.
defineAuditPurpose("forms.child_view.field");
// A child's attachment open and its denial rows (Task 19) share one purpose.
defineAuditPurpose("forms.child_view.attachment");

export { FormsError, FORMS_ERROR_CODES, type FormsErrorCode } from "../domain/error.js";
export type { FormScope } from "../infrastructure/scope.js";
export {
  countSystemSubmissionsIn,
  createFormsRepository,
  ensureSystemFormIn,
  findActiveFormIn,
  findActiveFormByKeyIn,
  listPublishedFormsIn,
  remapKeys,
  EVENT_RSVP_DEFINITION,
  EVENT_RSVP_FIELD_KEYS,
  EVENT_RSVP_SETTINGS,
  FORM_STATUSES,
  SYSTEM_SLUG_PREFIX,
  type ActiveForm,
  type PublishedFormSummary,
  type CreateFormInput,
  type FormDetail,
  type FormListResult,
  type FormListRow,
  type FormListStats,
  type EnsureSystemFormOptions,
  type FormDeleteHooks,
  type FormInstallHooks,
  type FormsRepository,
  type FormStatus,
  type FormWriteHooks,
  type FormVersionRecord,
  type SaveDraftInput,
  type StatusAction,
  type SystemFormKey,
  type VersionState,
} from "../infrastructure/forms.js";
export type {
  DeletedFormsAccess,
  FormRemoval,
  FormRestoreHooks,
} from "../infrastructure/deleted-forms.js";
export {
  createRecipientsRepository,
  readRecipientIdsIn,
  saveRecipientsIn,
  MAX_RECIPIENTS,
  type RecipientsRepository,
} from "../infrastructure/recipients.js";
export {
  cleanOrigin,
  createOriginsRepository,
  isAllowedOriginIn,
  readOriginsIn,
  MAX_ORIGINS,
  type OriginsRepository,
  type OriginsWriteHooks,
} from "../infrastructure/origins.js";
export {
  createSubmissionsRepository,
  linkContactIn,
  readSubmissionKeyIn,
  readSubmissionFormTitlesIn,
  claimTokenIn,
  CLAIM_SQL,
  STEP11_STATEMENT_TIMEOUT_MS,
  STEP11_TIMEOUT_SQL,
  INDEX_PURPOSES,
  SEAL_LABELS,
  type InsertSubmissionInput,
  type SubmissionDeleteHooks,
  type InsertSubmissionResult,
  type SubmissionKeyRecord,
  type SubmissionsRepository,
} from "../infrastructure/submissions.js";
export {
  ATTACHMENT_LOOKUP_SQL,
  createEnquiriesRepository,
  parseSearch,
  ENQUIRY_PAGE_SIZE,
  type EnquiriesRepository,
  type EnquiryAttachment,
  type EnquiryCursor,
  type EnquiryExport,
  type EnquiryExportHooks,
  type EnquiryFilters,
  type EnquiryGetOptions,
  type EnquiryList,
  type EnquiryListRow,
  type EnquiryRecord,
  type EnquirySummary,
  type ExportRow,
  type ParsedSearch,
  type RecentEnquiry,
} from "../infrastructure/enquiries.js";
export {
  createFormsRateLimiter,
  FORMS_LIMITS,
  type FormsRateLimiter,
  type RateLimitRule,
} from "../infrastructure/rate-limit.js";
export {
  sealFileEntries,
  splitFullName,
  validateSubmission,
  type CheckedFile,
  type MappedValues,
  type SealedFile,
  type ValidatedSubmission,
  type ValidatedUpload,
} from "../domain/answers.js";
export { projectPublicSchema, type PublicSchema } from "../domain/projection.js";
export {
  shapeEnquiry,
  listCells,
  type EnquiryView,
  type ViewItem,
  type Viewer,
} from "../domain/enquiry-view.js";
export { allFormsCsv, formCsv, type CsvResult } from "../domain/csv.js";
export { civilDayBounds } from "../domain/periods.js";
export { DEFAULT_TIME_ZONE } from "../domain/limits.js";
export { visibleKeys } from "../domain/visibility.js";
export {
  FIELD_TYPES,
  strippedPhone,
  type FormDefinition,
  type FormSettings,
} from "../domain/field-types.js";
export { readyMadeForms, type ReadyMadeForm } from "../infrastructure/ready-made.js";
export type {
  FormClock,
  FormContactPort,
  FormContactRequest,
  FormFilesPort,
  FormMailPort,
  FormRecipientPort,
  FormSealer,
  FormSealSession,
  FormUploadSourceOutcome,
  SubmissionSeal,
  VerifiedFormFile,
} from "../infrastructure/ports.js";
export {
  FORM_TOKEN_LIFE_MS,
  LIVE_UNCLAIMED_COUNT,
  RELEASE_SELECT,
  createFormFiles,
  type FormFileToken,
  type FormFiles,
  type TokenInput,
} from "../infrastructure/form-files.js";
export { purgeOldSubmissions, type PurgedSubmissions } from "../infrastructure/retention.js";
export { purgeDeletedForms, type PurgedForms } from "../infrastructure/deleted-forms.js";
