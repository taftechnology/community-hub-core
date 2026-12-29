import {
  shopOrdersAcceptResponse,
  shopOrdersAlertReadResponse,
  shopOrdersAlertSaveResponse,
  shopOrdersDeleteResponse,
  shopOrdersListResponse,
  shopOrdersReadResponse,
  shopOrdersRefundResponse,
  shopOrdersResendReceiptResponse,
  shopOrdersStatusResponse,
  type ShopOrdersListResponse,
  type ShopOrdersReadResponse,
} from "@community-hub/contracts/shop";

import type { IsCurrent } from "./events-api";
import { call as moneyCall } from "./giving/api";
import { accepting, send } from "./records-api";

// The shop's orders. Every id and search word goes in the body of a POST, never in an address.

export type OrderList = ShopOrdersListResponse;
export type OrderRow = OrderList["orders"][number];
export type OrderDetail = ShopOrdersReadResponse["order"];
export type OrderStatus = OrderRow["status"];
export type OrderFilter = OrderStatus | "check";

export const ORDER_STATUSES: readonly OrderStatus[] = ["new", "ready", "completed", "cancelled"];
export const ORDER_STATUS_LABELS: Readonly<Record<OrderStatus, string>> = {
  new: "New",
  ready: "Ready to collect",
  completed: "Completed",
  cancelled: "Cancelled",
};
export const ORDER_STATUS_TONES = {
  new: "info",
  ready: "warning",
  completed: "success",
  cancelled: "neutral",
} as const;
export const CHECK_LABEL = "Check the payment";
export const ERASED = "Details erased";
/** The most the service takes in a search. */
export const MAX_ORDER_SEARCH = 300;

/** Why the service would not do something to an order, by the code it answers with. */
export const ORDER_REFUSALS: Readonly<Record<string, string>> = {
  needs_checking: "This order's payment still needs checking, so its status can't change.",
  not_held: "This payment no longer waits to be checked.",
  amount_unknown:
    "The amount taken isn't known here, so this order can't be accepted. Refund it in Stripe.",
  refunded: "This payment has been refunded in full, so the order can't be accepted.",
  disputed: "This payment is disputed, so the order can't be accepted.",
  not_finished: "Only a completed or cancelled order can be deleted.",
  refund_pending: "A refund is still waiting to finish, so the order can't be deleted yet.",
  no_receipt: "This order has no receipt to send.",
  no_buyer_email: "The buyer's email address is gone, so no receipt can be sent.",
  receipt_pending: "The receipt is already waiting to be sent.",
};
/** Where a delete is refused, `disputed` is about deleting. */
export const DELETE_REFUSALS: Readonly<Record<string, string>> = {
  ...ORDER_REFUSALS,
  disputed: "An order with an open dispute can't be deleted.",
};
export const ORDER_GONE = "This order was not found.";

function call<T>(
  path: string,
  body: object,
  schema: Parameters<typeof accepting<T>>[0],
  isCurrent: IsCurrent,
) {
  return send(`/v1/shop/orders/${path}`, body, accepting(schema), isCurrent);
}

export const listOrders = (
  body: {
    readonly communitySlug: string;
    readonly search?: string;
    readonly status?: OrderFilter;
    readonly cursor?: string;
  },
  isCurrent: IsCurrent,
) => call("list", body, shopOrdersListResponse, isCurrent);

export const readOrder = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("read", { communitySlug, id }, shopOrdersReadResponse, isCurrent);

export const changeStatus = (
  body: {
    readonly communitySlug: string;
    readonly id: string;
    readonly version: number;
    readonly status: OrderStatus;
    readonly emailBuyer: boolean;
  },
  isCurrent: IsCurrent,
) => call("status", body, shopOrdersStatusResponse, isCurrent);

export const acceptOrder = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("accept", { communitySlug, id }, shopOrdersAcceptResponse, isCurrent);

export const deleteOrder = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, id }, shopOrdersDeleteResponse, isCurrent);

export const resendOrderReceipt = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("resend-receipt", { communitySlug, id }, shopOrdersResendReceiptResponse, isCurrent);

export const readAlert = (communitySlug: string, isCurrent: IsCurrent) =>
  call("alert/read", { communitySlug }, shopOrdersAlertReadResponse, isCurrent);

export const saveAlert = (communitySlug: string, on: boolean, isCurrent: IsCurrent) =>
  call("alert/save", { communitySlug, on }, shopOrdersAlertSaveResponse, isCurrent);

/** A refund refuses as Giving's does, with `error`. No amount: all that is left. */
export const refundOrder = (communitySlug: string, id: string, amountCents: number | null) =>
  moneyCall(
    "/v1/shop/orders/refund",
    { communitySlug, id, ...(amountCents === null ? {} : { amountCents }) },
    (value): value is { refundedCents: number; status: "refunded" | "partly_refunded" } =>
      shopOrdersRefundResponse.safeParse(value).success,
  );
