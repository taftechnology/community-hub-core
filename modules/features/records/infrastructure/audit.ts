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

for (const name of Object.values(AUDIT)) {
  if (name !== AUDIT.childViewPurpose) {
    defineAuditAction(name);
  }
  defineAuditPurpose(name);
}

/**
 * Audit target ids are UUIDs, so a View names its field by a fixed id. These ids mean nothing else and
 * are not stored anywhere; the audit row says which field was opened without holding any value.
 */
export const CHILD_FIELD_AUDIT_IDS = {
  documentType: "00000000-0000-4000-8000-0000000000a1",
  person: "00000000-0000-4000-8000-0000000000a2",
  purpose: "00000000-0000-4000-8000-0000000000a3",
} as const;
