import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

/** Rows hold ids only: never a name, a number, an email, an amount or a note. */
export const MEMBERSHIP_AUDIT = {
  planCreated: "membership.plan.created",
  planUpdated: "membership.plan.updated",
  planDeleted: "membership.plan.deleted",
  created: "membership.membership.created",
  updated: "membership.membership.updated",
  renewed: "membership.membership.renewed",
  statusChanged: "membership.membership.status_changed",
  deleted: "membership.membership.deleted",
  emailsRemoved: "membership.email.removed",
  testSent: "membership.email.test_sent",
  templateSaved: "membership.template.saved",
  requestFinished: "membership.request.finished",
  requestRemoved: "membership.request.removed",
  paymentRefunded: "membership.payment.refunded",
  repeatCancelled: "membership.repeat.cancelled",
  receiptResent: "membership.receipt.resent",
  settingsSaved: "membership.settings.saved",
  denied: "membership.permission.denied",
} as const;

defineAuditAction("membership.plan.created");
defineAuditPurpose("membership.plan.created");
defineAuditAction("membership.plan.updated");
defineAuditPurpose("membership.plan.updated");
defineAuditAction("membership.plan.deleted");
defineAuditPurpose("membership.plan.deleted");
defineAuditAction("membership.membership.created");
defineAuditPurpose("membership.membership.created");
defineAuditAction("membership.membership.updated");
defineAuditPurpose("membership.membership.updated");
defineAuditAction("membership.membership.renewed");
defineAuditPurpose("membership.membership.renewed");
defineAuditAction("membership.membership.status_changed");
defineAuditPurpose("membership.membership.status_changed");
defineAuditAction("membership.membership.deleted");
defineAuditPurpose("membership.membership.deleted");
defineAuditAction("membership.email.removed");
defineAuditPurpose("membership.email.removed");
defineAuditAction("membership.email.test_sent");
defineAuditPurpose("membership.email.test_sent");
defineAuditAction("membership.template.saved");
defineAuditPurpose("membership.template.saved");
defineAuditAction("membership.permission.denied");
defineAuditPurpose("membership.permission.denied");
defineAuditAction("membership.request.finished");
defineAuditPurpose("membership.request.finished");
defineAuditAction("membership.request.removed");
defineAuditPurpose("membership.request.removed");
defineAuditAction("membership.payment.refunded");
defineAuditPurpose("membership.payment.refunded");
defineAuditAction("membership.repeat.cancelled");
defineAuditPurpose("membership.repeat.cancelled");
defineAuditAction("membership.receipt.resent");
defineAuditPurpose("membership.receipt.resent");
defineAuditAction("membership.settings.saved");
defineAuditPurpose("membership.settings.saved");
