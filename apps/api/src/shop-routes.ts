import { holdsPermission } from "@community-hub/access";
import {
  COMMERCE_AUDIT,
  CommerceError,
  createCategoryIn,
  createShopCatalogue,
  deleteCategoryIn,
  listCategoriesIn,
  parseCategory,
  parseProduct,
  readShopSettingsIn,
  saveShopSettingsIn,
  updateCategoryIn,
  type ShopPictureFiles,
} from "@community-hub/commerce";
import {
  shopCategoriesCreateBody,
  shopCategoriesDeleteBody,
  shopCategoriesListBody,
  shopCategoriesUpdateBody,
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
  type ShopProductsCreateResponse,
  type ShopProductsDeleteResponse,
  type ShopProductsListResponse,
  type ShopProductsReadResponse,
  type ShopProductsUpdateResponse,
  type ShopSettingsReadResponse,
  type ShopSettingsSaveResponse,
} from "@community-hub/contracts/shop";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type ShopSql = Parameters<typeof readSession>[0];
type Scope = { orgId: string; communityId: string };

const MANAGE = "commerce.manage";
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
};

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function answer(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

// The staff routes of the shop's products, categories and settings (spec 2026-12-28-commerce). The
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
    return finish(request, empty(500));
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
    scope: Scope;
    sql: ShopSql;
  }) => Promise<Response>;

  function route<T extends { communitySlug: string }>(
    path: string,
    billing: "read" | "write",
    schema: Schema<T>,
    work: Work<T>,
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
            if (await holdsPermission(tx, userId, MANAGE)) {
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
          return work({ body, userId, scope, sql });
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
  ];
}
