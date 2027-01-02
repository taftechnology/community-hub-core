import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

/** Rows hold ids only: never a name, a number, a role or a file name. */
export const VOLUNTEER_AUDIT = {
  created: "volunteers.volunteer.created",
  addRefused: "volunteers.volunteer.add_refused",
  updated: "volunteers.volunteer.updated",
  statusChanged: "volunteers.volunteer.status_changed",
  identityChecked: "volunteers.volunteer.identity_checked",
  identityUnchecked: "volunteers.volunteer.identity_unchecked",
  deleted: "volunteers.volunteer.deleted",
  restored: "volunteers.volunteer.restored",
  deletedNow: "volunteers.volunteer.deleted_now",
  purged: "volunteers.volunteer.purged",
  listedDeleted: "volunteers.volunteer.listed_deleted",
  checkAdded: "volunteers.check.added",
  checkRemoved: "volunteers.check.removed",
  numberViewed: "volunteers.check.number_viewed",
  documentAdded: "volunteers.document.added",
  documentOpened: "volunteers.document.opened",
  documentRemoved: "volunteers.document.removed",
  denied: "volunteers.permission.denied",
} as const;

defineAuditAction("volunteers.volunteer.created");
defineAuditPurpose("volunteers.volunteer.created");
defineAuditAction("volunteers.volunteer.add_refused");
defineAuditPurpose("volunteers.volunteer.add_refused");
defineAuditAction("volunteers.volunteer.updated");
defineAuditPurpose("volunteers.volunteer.updated");
defineAuditAction("volunteers.volunteer.status_changed");
defineAuditPurpose("volunteers.volunteer.status_changed");
defineAuditAction("volunteers.volunteer.identity_checked");
defineAuditPurpose("volunteers.volunteer.identity_checked");
defineAuditAction("volunteers.volunteer.identity_unchecked");
defineAuditPurpose("volunteers.volunteer.identity_unchecked");
defineAuditAction("volunteers.volunteer.deleted");
defineAuditPurpose("volunteers.volunteer.deleted");
defineAuditAction("volunteers.volunteer.restored");
defineAuditPurpose("volunteers.volunteer.restored");
defineAuditAction("volunteers.volunteer.deleted_now");
defineAuditPurpose("volunteers.volunteer.deleted_now");
defineAuditAction("volunteers.volunteer.purged");
defineAuditPurpose("volunteers.volunteer.purged");
defineAuditAction("volunteers.volunteer.listed_deleted");
defineAuditPurpose("volunteers.volunteer.listed_deleted");
defineAuditAction("volunteers.check.added");
defineAuditPurpose("volunteers.check.added");
defineAuditAction("volunteers.check.removed");
defineAuditPurpose("volunteers.check.removed");
defineAuditAction("volunteers.check.number_viewed");
defineAuditPurpose("volunteers.check.number_viewed");
defineAuditAction("volunteers.document.added");
defineAuditPurpose("volunteers.document.added");
defineAuditAction("volunteers.document.opened");
defineAuditPurpose("volunteers.document.opened");
defineAuditAction("volunteers.document.removed");
defineAuditPurpose("volunteers.document.removed");
defineAuditAction("volunteers.permission.denied");
defineAuditPurpose("volunteers.permission.denied");
