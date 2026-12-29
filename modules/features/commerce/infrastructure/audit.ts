import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

/** Rows hold ids only: never a name, an email, an amount or a note. */
export const COMMERCE_AUDIT = {
  productCreated: "commerce.product.created",
  productUpdated: "commerce.product.updated",
  productDeleted: "commerce.product.deleted",
  categoryCreated: "commerce.category.created",
  categoryUpdated: "commerce.category.updated",
  categoryDeleted: "commerce.category.deleted",
  settingsSaved: "commerce.settings.saved",
  orderPlaced: "commerce.order.placed",
  denied: "commerce.permission.denied",
} as const;

defineAuditAction("commerce.product.created");
defineAuditPurpose("commerce.product.created");
defineAuditAction("commerce.product.updated");
defineAuditPurpose("commerce.product.updated");
defineAuditAction("commerce.product.deleted");
defineAuditPurpose("commerce.product.deleted");
defineAuditAction("commerce.category.created");
defineAuditPurpose("commerce.category.created");
defineAuditAction("commerce.category.updated");
defineAuditPurpose("commerce.category.updated");
defineAuditAction("commerce.category.deleted");
defineAuditPurpose("commerce.category.deleted");
defineAuditAction("commerce.settings.saved");
defineAuditPurpose("commerce.settings.saved");
defineAuditAction("commerce.order.placed");
defineAuditPurpose("commerce.order.placed");
defineAuditAction("commerce.permission.denied");
defineAuditPurpose("commerce.permission.denied");
