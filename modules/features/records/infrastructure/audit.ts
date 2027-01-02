import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

export const AUDIT = {
  created: "certifications.request.created",
  cancelled: "certifications.request.cancelled",
  listed: "certifications.request.listed",
  read: "certifications.request.read",
  statusChanged: "certifications.request.status_changed",
  pdfAttached: "certifications.request.pdf_attached",
  pdfOpened: "certifications.request.pdf_opened",
  deleted: "certifications.request.deleted",
  childFieldViewed: "certifications.request.child_field_viewed",
  childPdfOpened: "certifications.request.child_pdf_opened",
  denied: "certifications.permission.denied",
  purged: "certifications.request.purged",
  childViewPurpose: "certifications.child_view.field",
} as const;

defineAuditAction("certifications.request.created");
defineAuditPurpose("certifications.request.created");
defineAuditAction("certifications.request.cancelled");
defineAuditPurpose("certifications.request.cancelled");
defineAuditAction("certifications.request.listed");
defineAuditPurpose("certifications.request.listed");
defineAuditAction("certifications.request.read");
defineAuditPurpose("certifications.request.read");
defineAuditAction("certifications.request.status_changed");
defineAuditPurpose("certifications.request.status_changed");
defineAuditAction("certifications.request.pdf_attached");
defineAuditPurpose("certifications.request.pdf_attached");
defineAuditAction("certifications.request.pdf_opened");
defineAuditPurpose("certifications.request.pdf_opened");
defineAuditAction("certifications.request.deleted");
defineAuditPurpose("certifications.request.deleted");
defineAuditAction("certifications.request.child_field_viewed");
defineAuditPurpose("certifications.request.child_field_viewed");
defineAuditAction("certifications.request.child_pdf_opened");
defineAuditPurpose("certifications.request.child_pdf_opened");
defineAuditAction("certifications.request.purged");
defineAuditPurpose("certifications.request.purged");
defineAuditAction("certifications.permission.denied");
defineAuditPurpose("certifications.permission.denied");
defineAuditPurpose("certifications.child_view.field");

/**
 * Audit target ids are UUIDs, so a View names its field by a fixed id. These ids mean nothing else and
 * are not stored anywhere; the audit row says which field was opened without holding any value.
 */
export const CHILD_FIELD_AUDIT_IDS = {
  documentType: "00000000-0000-4000-8000-0000000000a1",
  person: "00000000-0000-4000-8000-0000000000a2",
  purpose: "00000000-0000-4000-8000-0000000000a3",
} as const;

/** The parish records half. Rows hold ids only: never a title or a file name. */
export const RECORD_AUDIT = {
  created: "records.record.created",
  updated: "records.record.updated",
  deleted: "records.record.deleted",
  restored: "records.record.restored",
  deletedNow: "records.record.deleted_now",
  purged: "records.record.purged",
  documentAdded: "records.document.added",
  documentOpened: "records.document.opened",
  documentRemoved: "records.document.removed",
  denied: "records.permission.denied",
} as const;

defineAuditAction("records.record.created");
defineAuditPurpose("records.record.created");
defineAuditAction("records.record.updated");
defineAuditPurpose("records.record.updated");
defineAuditAction("records.record.deleted");
defineAuditPurpose("records.record.deleted");
defineAuditAction("records.record.restored");
defineAuditPurpose("records.record.restored");
defineAuditAction("records.record.deleted_now");
defineAuditPurpose("records.record.deleted_now");
defineAuditAction("records.record.purged");
defineAuditPurpose("records.record.purged");
defineAuditAction("records.document.added");
defineAuditPurpose("records.document.added");
defineAuditAction("records.document.opened");
defineAuditPurpose("records.document.opened");
defineAuditAction("records.document.removed");
defineAuditPurpose("records.document.removed");
defineAuditAction("records.permission.denied");
defineAuditPurpose("records.permission.denied");
