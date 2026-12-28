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
defineAuditAction("membership.permission.denied");
defineAuditPurpose("membership.permission.denied");
