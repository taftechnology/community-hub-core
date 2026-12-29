// The fixed lists of the Commerce module. db/schema.ts writes the same lists into its checks;
// db/schema.test.ts keeps them equal.
export const PRODUCT_STATUSES = ["draft", "active", "sold_out", "inactive"] as const;
// The colours a group may have (core groups list).
export const CATEGORY_COLOURS = [
  "blue",
  "green",
  "orange",
  "violet",
  "pink",
  "fuchsia",
  "teal",
  "amber",
  "rose",
  "cyan",
] as const;
export const PICTURE_ROLES = ["main", "gallery"] as const;
// Waiting for the payment, held for staff to check, or placed. What money did is in app.payments.
export const ORDER_STATES = ["waiting", "attention", "placed"] as const;
// What staff set on a placed order.
export const ORDER_STATUSES = ["new", "ready", "completed", "cancelled"] as const;
// The statuses that email the buyer.
export const ORDER_EMAIL_KINDS = ["ready", "completed", "cancelled"] as const;
// The receipt, the status email and the staff alert.
export const SEND_STATUSES = ["pending", "sent", "failed"] as const;

export type ProductStatus = (typeof PRODUCT_STATUSES)[number];
export type CategoryColour = (typeof CATEGORY_COLOURS)[number];
export type PictureRole = (typeof PICTURE_ROLES)[number];
export type OrderState = (typeof ORDER_STATES)[number];
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type OrderEmailKind = (typeof ORDER_EMAIL_KINDS)[number];
export type SendStatus = (typeof SEND_STATUSES)[number];
