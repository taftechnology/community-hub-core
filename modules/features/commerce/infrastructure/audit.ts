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
  orderStatusChanged: "commerce.order.status_changed",
  orderRefunded: "commerce.order.refunded",
  orderAccepted: "commerce.order.accepted",
  orderDeleted: "commerce.order.deleted",
  orderReceiptResent: "commerce.order.receipt_resent",
  orderDetailsErased: "commerce.order.details_erased",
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
defineAuditAction("commerce.order.status_changed");
defineAuditPurpose("commerce.order.status_changed");
defineAuditAction("commerce.order.refunded");
defineAuditPurpose("commerce.order.refunded");
defineAuditAction("commerce.order.accepted");
defineAuditPurpose("commerce.order.accepted");
defineAuditAction("commerce.order.deleted");
defineAuditPurpose("commerce.order.deleted");
defineAuditAction("commerce.order.receipt_resent");
defineAuditPurpose("commerce.order.receipt_resent");
defineAuditAction("commerce.order.details_erased");
defineAuditPurpose("commerce.order.details_erased");
defineAuditAction("commerce.permission.denied");
defineAuditPurpose("commerce.permission.denied");
