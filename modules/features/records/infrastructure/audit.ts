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
