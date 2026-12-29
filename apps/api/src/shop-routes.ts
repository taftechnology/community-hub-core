import { holdsPermission } from "@community-hub/access";
import {
  COMMERCE_AUDIT,
  CommerceError,
  acceptOrderIn,
  cancelRefundedHeldIn,
  changeOrderStatusIn,
  createCategoryIn,
  createShopCatalogue,
  deleteCategoryIn,
  deleteOrderIn,
  listCategoriesIn,
  listOrdersIn,
  orderPaymentIdIn,
  parseCategory,
  parseProduct,
  readOrderAlertIn,
  readOrderIn,
  readShopSettingsIn,
  resendOrderReceiptIn,
  saveOrderAlertIn,
  saveShopSettingsIn,
  updateCategoryIn,
  type OrderDetail,
  type ShopPictureFiles,
  type ShopSealer,
} from "@community-hub/commerce";
import {
  shopCategoriesCreateBody,
  shopCategoriesDeleteBody,
  shopCategoriesListBody,
  shopCategoriesUpdateBody,
  shopOrdersAcceptBody,
  shopOrdersAlertReadBody,
  shopOrdersAlertSaveBody,
  shopOrdersDeleteBody,
  shopOrdersListBody,
  shopOrdersReadBody,
  shopOrdersRefundBody,
  shopOrdersResendReceiptBody,
  shopOrdersStatusBody,
  shopProductsCreateBody,
  shopProductsDeleteBody,
  shopProductsListBody,
  shopProductsReadBody,
  shopProductsUpdateBody,
  shopSettingsReadBody,
  shopSettingsSaveBody,
  type ShopCategoriesCreateResponse,
  type ShopCategoriesDeleteResponse,
  type ShopCategoriesListResponse,
  type ShopCategoriesUpdateResponse,
  type ShopOrdersAcceptResponse,
  type ShopOrdersAlertReadResponse,
  type ShopOrdersAlertSaveResponse,
  type ShopOrdersDeleteResponse,
  type ShopOrdersListResponse,
  type ShopOrdersReadResponse,
  type ShopOrdersRefundResponse,
  type ShopOrdersResendReceiptResponse,
  type ShopOrdersStatusResponse,
  type ShopProductsCreateResponse,
  type ShopProductsDeleteResponse,
  type ShopProductsListResponse,
  type ShopProductsReadResponse,
  type ShopProductsUpdateResponse,
  type ShopSettingsReadResponse,
  type ShopSettingsSaveResponse,
} from "@community-hub/contracts/shop";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { GivingError, refundOrderPayment } from "@community-hub/giving";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { PaymentError, type PaymentProvider } from "@community-hub/payments";
import { readLinkedContacts } from "@community-hub/people";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import { failure, spendFreshFactor } from "./giving-route-kit.js";
import type { BillingLogFields } from "./index.js";

type ShopSql = Parameters<typeof readSession>[0];
type Scope = { orgId: string; communityId: string };

const MANAGE = "commerce.manage";
/** Giving money back, as for a gift. */
const REFUND = "giving.refund";
/** The link to a buyer's contact is shown only to who may see people. */
const SEE_PEOPLE = "people.view";
const SHOP_ENTITLEMENT: EntitlementKey = "module.commerce";
const BASE = "/v1/shop";

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

export type ShopRouteDeps = {
  checkout: Checkout<ShopSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  /** Absent where no bucket is set up: then no picture can be saved. */
  files?: ((sql: ShopSql) => ShopPictureFiles) | undefined;
  /** Opens a buyer's details under the community key. */
  sealer: ShopSealer;
  /** Refunds of what was paid. */
  provider: Pick<PaymentProvider, "refund">;
};

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function answer(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

// The staff routes of the shop's products, categories, settings and orders (spec 2026-12-28-commerce). The
// order is the membership routes': hostname, JSON, session, strict body, community, the
// `module.commerce` entitlement, the `commerce.manage` permission (a refusal writes the module's
// denial row), the billing guard on writes, then the work.
export function shopRoutes(deps: ShopRouteDeps): GateRoute[] {
  // Every answer leaves through here, the empty refusals and the guards' too.
  function finish(request: Request, response: Response): Response {
    response.headers.set("cache-control", "private, no-store");
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  function mapError(request: Request, error: unknown): Response {
    if (error instanceof CommerceError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "unavailable":
          return finish(request, empty(500));
        case "confirm_no_children":
        case "picture_invalid":
          return finish(request, answer({ code: error.code, field: error.field }, 422));
        case "pictures_failed":
          return finish(request, answer({ code: error.code }, 502));
        default:
          return finish(request, answer({ code: error.code }, 409));
      }
    }
    // A refund's refusals, answered as a membership's are.
    if (error instanceof GivingError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "amount_too_large":
        case "already_refunded":
        case "refund_pending":
        case "not_refundable":
          return finish(request, failure(409, error.code));
        default:
          return finish(request, empty(500));
      }
    }
    if (error instanceof PaymentError) {
      // The provider's own words are never passed on. A code and a status only.
      return finish(
        request,
        error.code === "account_not_ready"
          ? failure(409, "payments_not_ready")
          : failure(502, "provider_unavailable"),
      );
    }
    return finish(request, empty(500));
  }

  /** An order as the screen reads it, with what this caller may see and do. */
  async function orderBody(
    tx: AppTransaction,
    userId: string,
    order: OrderDetail,
  ): Promise<ShopOrdersReadResponse["order"]> {
    const staff = [...new Set(order.changes.flatMap((c) => (c.changedBy ? [c.changedBy] : [])))];
    // Who made a change is named by their contact here, as on a contact's activity.
    const links =
      staff.length === 0
        ? []
        : await tx<{ user_id: string; person_id: string }[]>`
            select user_id::text as user_id, person_id::text as person_id
            from app.user_links
            where org_id = current_setting('app.org_id')::uuid
              and community_id = current_setting('app.community_id')::uuid
              and user_id = any(${staff}::uuid[])
          `;
    const contacts = await readLinkedContacts(tx, deps.kms, deps.keyArn, {
      personIds: links.map((link) => link.person_id),
      includePhone: false,
      actorUserId: userId,
      childView: "presence",
    });
    const names = new Map(
      links.flatMap((link) => {
        const contact = contacts.get(link.person_id);
        return contact === undefined || contact.minor
          ? []
          : [[link.user_id, `${contact.given} ${contact.family}`.trim()] as const];
      }),
    );
    const { payment, dispute, actions } = order;
    return {
      id: order.id,
      version: order.version,
      number: order.number,
      status: order.status,
      needsCheck: order.needsCheck,
      name: order.name,
      email: order.email,
      phone: order.phone,
      note: order.note,
      personId: (await holdsPermission(tx, userId, SEE_PEOPLE)) ? order.personId : null,
      paidAt: order.paidAt.toISOString(),
      items: order.items,
      totalCents: order.totalCents,
      gstCents: order.gstCents,
      gstIncluded: order.gstIncluded,
      payment:
        payment === null
          ? null
          : {
              takenCents: payment.takenCents,
              refundedCents: payment.refundedCents,
              refundableCents: payment.refundableCents,
              pendingRefundCents: payment.pendingRefundCents,
              dispute,
            },
      receipt: {
        status: order.receipt.status,
        sentAt: order.receipt.sentAt?.toISOString() ?? null,
      },
      changes: order.changes.map((change) => ({
        status: change.status,
        at: change.changedAt.toISOString(),
        by: change.changedBy === null ? "system" : "staff",
        byName: change.changedBy === null ? null : (names.get(change.changedBy) ?? null),
        emailRequested: change.emailRequested,
      })),
      actions: {
        ...actions,
        refund: actions.refund && (await holdsPermission(tx, userId, REFUND)),
      },
    };
  }

  function catalogue(sql: ShopSql) {
    return createShopCatalogue(sql, {
      files: deps.files?.(sql),
      // Event names and the error's class only.
      log: (event) => deps.log("shop", { ...event, requestId: getRequestContext().requestId }),
    });
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
    token: string;
    scope: Scope;
    sql: ShopSql;
  }) => Promise<Response>;

  function route<T extends { communitySlug: string }>(
    path: string,
    billing: "read" | "write",
    schema: Schema<T>,
    work: Work<T>,
    alsoNeeds: readonly string[] = [],
  ): GateRoute {
    async function handle(request: Request, context: RouteContext): Promise<Response> {
      if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
        return finish(request, empty(404));
      }
      if (!jsonMediaType(request)) {
        return finish(request, empty(415));
      }
      let raw: unknown;
      try {
        raw = await request.json();
      } catch {
        return finish(request, empty(400));
      }
      const token = bearer(request);
      if (token === undefined) {
        return finish(request, empty(401));
      }
      const session = await deps.checkout("identity", (sql) =>
        readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
      );
      if (session === null) {
        return finish(request, empty(401));
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        return finish(request, empty(400));
      }
      const body = parsed.data;
      const userId = session.userId;
      try {
        const found = await deps.checkout("platform", (sql) =>
          findCommunityBySlug(sql, body.communitySlug),
        );
        if (found === null) {
          return finish(request, empty(403));
        }
        const scope: Scope = { orgId: found.organisationId, communityId: found.id };
        const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
        const blockedEntitlement = await guardEntitlement(guardDeps, scope, SHOP_ENTITLEMENT);
        if (blockedEntitlement !== null) {
          return finish(request, blockedEntitlement);
        }
        const response = await deps.checkout("app", async (sql) => {
          const allowed = await withAppTransaction(sql, scope, async (tx) => {
            let held = true;
            for (const permission of [MANAGE, ...alsoNeeds]) {
              held &&= await holdsPermission(tx, userId, permission);
            }
            if (held) {
              return true;
            }
            // A refusal is audited in its own transaction, ids only.
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: userId,
              action: COMMERCE_AUDIT.denied,
              purpose: COMMERCE_AUDIT.denied,
              targetIds: [scope.orgId, scope.communityId],
            });
            return false;
          });
          if (!allowed) {
            return empty(403);
          }
          const blockedBilling = await guardWrite(guardDeps, scope, userId, context);
          if (blockedBilling !== null) {
            return blockedBilling;
          }
          return work({ body, userId, token, scope, sql });
        });
        return finish(request, response);
      } catch (error) {
        return mapError(request, error);
      }
    }
    return { method: "POST", pattern: `${BASE}${path}`, surface: "tenant", billing, handle };
  }

  return [
    route("/products/list", "read", shopProductsListBody, async ({ body, scope, sql }) => {
      const response: ShopProductsListResponse = await catalogue(sql).list(scope, body);
      return answer(response);
    }),

    route("/products/read", "read", shopProductsReadBody, async ({ body, scope, sql }) => {
      const product = await catalogue(sql).read(scope, body.id);
      if (product === null) {
        return empty(404);
      }
      const response: ShopProductsReadResponse = { product };
      return answer(response);
    }),

    route("/products/create", "write", shopProductsCreateBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const response: ShopProductsCreateResponse = await catalogue(sql).create(scope, {
        actorUserId: userId,
        now: deps.now(),
        fields: parseProduct(body),
        pictures: body,
      });
      return answer(response);
    }),

    route("/products/update", "write", shopProductsUpdateBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await catalogue(sql).update(scope, {
        actorUserId: userId,
        now: deps.now(),
        id: body.id,
        version: body.version,
        fields: parseProduct(body),
        pictures: body,
      });
      const response: ShopProductsUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/products/delete", "write", shopProductsDeleteBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await catalogue(sql).remove(scope, { actorUserId: userId, now: deps.now(), id: body.id });
      const response: ShopProductsDeleteResponse = { deleted: true };
      return answer(response);
    }),

    route("/categories/list", "read", shopCategoriesListBody, async ({ scope, sql }) => {
      const categories = await withAppTransaction(sql, scope, (tx) => listCategoriesIn(tx));
      const response: ShopCategoriesListResponse = { categories };
      return answer(response);
    }),

    route("/categories/create", "write", shopCategoriesCreateBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const fields = parseCategory(body);
      const response: ShopCategoriesCreateResponse = await withAppTransaction(sql, scope, (tx) =>
        createCategoryIn(tx, { actorUserId: userId, now: deps.now(), fields }),
      );
      return answer(response);
    }),

    route("/categories/update", "write", shopCategoriesUpdateBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const fields = parseCategory(body);
      await withAppTransaction(sql, scope, (tx) =>
        updateCategoryIn(tx, {
          actorUserId: userId,
          now: deps.now(),
          id: body.id,
          version: body.version,
          fields,
        }),
      );
      const response: ShopCategoriesUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/categories/delete", "write", shopCategoriesDeleteBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        deleteCategoryIn(tx, { actorUserId: userId, now: deps.now(), id: body.id }),
      );
      const response: ShopCategoriesDeleteResponse = { deleted: true };
      return answer(response);
    }),

    route("/settings/read", "read", shopSettingsReadBody, async ({ scope, sql }) => {
      const response: ShopSettingsReadResponse = await withAppTransaction(sql, scope, (tx) =>
        readShopSettingsIn(tx, scope),
      );
      return answer(response);
    }),

    route("/settings/save", "write", shopSettingsSaveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        saveShopSettingsIn(tx, scope, {
          actorUserId: userId,
          pickupText: body.pickupText,
          pricesIncludeGst: body.pricesIncludeGst,
        }),
      );
      const response: ShopSettingsSaveResponse = { saved: true };
      return answer(response);
    }),

    route("/orders/list", "read", shopOrdersListBody, async ({ body, scope, sql }) => {
      const listed = await withAppTransaction(sql, scope, (tx) =>
        listOrdersIn(tx, { sealer: deps.sealer }, scope, body),
      );
      const response: ShopOrdersListResponse = {
        orders: listed.orders.map((order) => ({ ...order, paidAt: order.paidAt.toISOString() })),
        nextCursor: listed.nextCursor,
        cards: listed.cards,
      };
      return answer(response);
    }),

    route("/orders/read", "read", shopOrdersReadBody, async ({ body, userId, scope, sql }) => {
      const response: ShopOrdersReadResponse = await withAppTransaction(sql, scope, async (tx) => ({
        order: await orderBody(
          tx,
          userId,
          await readOrderIn(tx, { sealer: deps.sealer }, scope, body.id),
        ),
      }));
      return answer(response);
    }),

    route("/orders/status", "write", shopOrdersStatusBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const response: ShopOrdersStatusResponse = await withAppTransaction(sql, scope, (tx) =>
        changeOrderStatusIn(tx, scope, {
          actorUserId: userId,
          now: deps.now(),
          id: body.id,
          version: body.version,
          status: body.status,
          emailBuyer: body.emailBuyer,
        }),
      );
      return answer(response);
    }),

    // A fresh second factor is spent before anything is done, as for a gift's refund.
    route(
      "/orders/refund",
      "write",
      shopOrdersRefundBody,
      async ({ body, userId, token, scope, sql }) => {
        const blocked = await spendFreshFactor(deps, token);
        if (blocked !== null) {
          return blocked;
        }
        const paymentId = await withAppTransaction(sql, scope, (tx) =>
          orderPaymentIdIn(tx, scope, body.id),
        );
        if (paymentId === null) {
          return failure(409, "not_refundable");
        }
        const refunded = await refundOrderPayment(
          { sql, now: deps.now, provider: deps.provider },
          scope,
          {
            paymentId,
            requestedBy: userId,
            ...(body.amountCents === undefined ? {} : { amountCents: body.amountCents }),
          },
          // In the refund's last transaction, which holds the payment.
          async (tx, done) => {
            await cancelRefundedHeldIn(tx, scope, {
              orderId: body.id,
              paymentId: done.paymentId,
              actorUserId: userId,
              now: deps.now(),
            });
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: userId,
              action: COMMERCE_AUDIT.orderRefunded,
              purpose: COMMERCE_AUDIT.orderRefunded,
              targetIds: [body.id, done.refundId],
            });
          },
        );
        const response: ShopOrdersRefundResponse = {
          refundedCents: refunded.refundedCents,
          status: refunded.status,
        };
        return answer(response);
      },
      [REFUND],
    ),

    route("/orders/accept", "write", shopOrdersAcceptBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        acceptOrderIn(tx, scope, { actorUserId: userId, now: deps.now(), id: body.id }),
      );
      const response: ShopOrdersAcceptResponse = { accepted: true };
      return answer(response);
    }),

    route("/orders/delete", "write", shopOrdersDeleteBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        deleteOrderIn(tx, scope, { actorUserId: userId, now: deps.now(), id: body.id }),
      );
      const response: ShopOrdersDeleteResponse = { deleted: true };
      return answer(response);
    }),

    route("/orders/resend-receipt", "write", shopOrdersResendReceiptBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        resendOrderReceiptIn(tx, scope, { actorUserId: userId, now: deps.now(), id: body.id }),
      );
      const response: ShopOrdersResendReceiptResponse = { queued: true };
      return answer(response);
    }),

    // Each person's own setting: the user is the session's, never the body's.
    route("/orders/alert/read", "read", shopOrdersAlertReadBody, async ({ userId, scope, sql }) => {
      const response: ShopOrdersAlertReadResponse = {
        on: await withAppTransaction(sql, scope, (tx) => readOrderAlertIn(tx, scope, userId)),
      };
      return answer(response);
    }),

    route("/orders/alert/save", "write", shopOrdersAlertSaveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        saveOrderAlertIn(tx, scope, { userId, now: deps.now(), on: body.on }),
      );
      const response: ShopOrdersAlertSaveResponse = { saved: true };
      return answer(response);
    }),
  ];
}
