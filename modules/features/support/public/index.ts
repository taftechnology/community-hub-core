import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("support.request.created");
defineAuditPurpose("support.request.created");
defineAuditAction("support.request.message_added");
defineAuditPurpose("support.request.message_added");
defineAuditAction("support.request.closed");
defineAuditPurpose("support.request.closed");
defineAuditAction("support.request.purged");
defineAuditPurpose("support.request.purged");
defineAuditAction("support.permission.denied");
defineAuditPurpose("support.permission.denied");
defineAuditAction("support.request.opened_by_support");
defineAuditPurpose("support.request.opened_by_support");
defineAuditAction("support.request.answered");
defineAuditPurpose("support.request.answered");
defineAuditAction("support.text.removed");
defineAuditPurpose("support.text.removed");

export { SupportError, type SupportErrorCode } from "../domain/error.js";
export {
  generateReference,
  REFERENCE_ALPHABET,
  REFERENCE_PATTERN,
  secureRandomBytes,
  type RandomBytes,
} from "../domain/reference.js";
export {
  MESSAGE_MAX,
  parseCategory,
  parseMessage,
  parseRequestId,
  parseSubject,
  SUBJECT_MAX,
  SUPPORT_CATEGORIES,
  type SupportCategory,
} from "../domain/validate.js";
export {
  decodeCursor,
  decodeInboxCursor,
  encodeCursor,
  encodeInboxCursor,
  type InboxCursor,
  type ListCursor,
} from "../domain/cursor.js";
export {
  addMessage,
  closeRequest,
  CREATE_LIMIT_PER_HOUR,
  createRequest,
  FOLLOW_UP_LIMIT_PER_HOUR,
  getRequest,
  listRequests,
  removeStaffText,
  SUPPORT_PAGE_SIZE,
  type CreatedRequest,
  type RemovedMarker,
  type RemoveTextTarget,
  type TextRemovedBy,
  type RequestDetail,
  type RequestPage,
  type RequestSummary,
  type SupportContext,
  type SupportStatus,
} from "../infrastructure/requests.js";
export {
  rejectingSupportReceiptMail,
  SupportReceiptMailUnavailable,
  type SupportMailKind,
  type SupportReceiptMail,
} from "../domain/support-mail.js";
export { purgeClosedRequests } from "../infrastructure/retention.js";
