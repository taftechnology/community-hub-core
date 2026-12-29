import {
  shopCategoriesCreateResponse,
  shopCategoriesDeleteResponse,
  shopCategoriesListResponse,
  shopCategoriesUpdateResponse,
  shopProductsCreateResponse,
  shopProductsDeleteResponse,
  shopProductsListResponse,
  shopProductsReadResponse,
  shopProductsUpdateResponse,
  shopSettingsReadResponse,
  shopSettingsSaveResponse,
  type ShopCategoriesListResponse,
  type ShopProductsListResponse,
  type ShopProductsReadResponse,
  type ShopSettingsReadResponse,
} from "@community-hub/contracts/shop";

import { post } from "./api";
import type { Failure, IsCurrent, Outcome } from "./events-api";
import { MESSAGES as SHARED } from "./membership-api";
import { accepting, send } from "./records-api";

export type ProductList = ShopProductsListResponse;
export type Product = ProductList["products"][number];
export type ProductDetail = ShopProductsReadResponse["product"];
export type ProductPicture = ProductDetail["gallery"][number];
export type ProductStatus = Product["status"];
export type Category = ShopCategoriesListResponse["categories"][number];
export type ShopSettings = ShopSettingsReadResponse;
export interface PictureInput {
  readonly fileId: string;
  readonly alt: string | null;
}

/** What a save sends about a product, the pictures included. */
export interface ProductFields {
  readonly name: string;
  readonly sku: string | null;
  readonly categoryId: string | null;
  readonly description: string | null;
  readonly priceCents: number;
  readonly costCents: number | null;
  readonly featured: boolean;
  readonly gstFree: boolean;
  readonly status: ProductStatus;
  readonly main?: PictureInput | null;
  readonly gallery?: readonly PictureInput[];
  readonly noChildrenConfirmed?: true;
}

export interface CategoryFields {
  readonly name: string;
  readonly description: string | null;
  readonly colour: Category["colour"];
}

export const PRODUCT_LIMIT = 500;
export const CATEGORY_LIMIT = 50;
export const MAX_NAME = 100;
export const MAX_SKU = 40;
export const MAX_DESCRIPTION = 2000;
/** A$1.00 and A$10,000.00. */
export const MIN_PRICE_CENTS = 100;
export const MAX_PRICE_CENTS = 1_000_000;
export const MAX_CATEGORY_NAME = 60;
export const MAX_CATEGORY_DESCRIPTION = 200;
export const MAX_PICKUP_TEXT = 500;
export const MAX_SEARCH = 100;

export const STATUS_LABELS: Readonly<Record<ProductStatus, string>> = {
  draft: "Draft",
  active: "Active",
  sold_out: "Sold out",
  inactive: "Inactive",
};
export const STATUS_TONES = {
  draft: "neutral",
  active: "success",
  sold_out: "warning",
  inactive: "neutral",
} as const;

export const MESSAGES = {
  offline: SHARED.offline,
  invalid: SHARED.invalid,
  readOnly: SHARED.readOnly,
  forbidden: SHARED.forbidden,
  suspended: SHARED.suspended,
  productGone: "This product no longer exists.",
  categoryGone: "This category no longer exists.",
  productConflict: "Someone else changed this product.",
  categoryConflict: "Someone else changed this category.",
  productLimit:
    "Your community has 500 products, which is the most it can hold. Delete one you no longer need.",
  categoryLimit:
    "Your community has 50 categories, which is the most it can hold. Delete one you no longer need.",
  categoryInUse:
    "This category has products, so it can't be deleted. Move them to another category first.",
  picturesFailed: "The pictures couldn't be published, so nothing was saved. Try again.",
} as const;

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function shopFailureText(
  outcome: Failure,
  fallback: string,
  words: { readonly gone?: string; readonly limit?: string } = {},
): string {
  if (outcome.kind === "unavailable") {
    return MESSAGES.offline;
  }
  switch (outcome.status) {
    case 400:
      return MESSAGES.invalid;
    case 402:
      return MESSAGES.readOnly;
    case 403:
      return MESSAGES.forbidden;
    case 404:
      return words.gone ?? MESSAGES.productGone;
    case 409:
      if (outcome.error === "limit_reached") {
        return words.limit ?? MESSAGES.productLimit;
      }
      return outcome.error === "category_in_use" ? MESSAGES.categoryInUse : fallback;
    case 423:
      return MESSAGES.suspended;
    case 502:
      return outcome.error === "pictures_failed" ? MESSAGES.picturesFailed : fallback;
    default:
      return fallback;
  }
}

function call<T>(
  path: string,
  body: object,
  schema: Parameters<typeof accepting<T>>[0],
  isCurrent: IsCurrent,
): Promise<Outcome<T>> {
  return send(`/v1/shop/${path}`, body, accepting(schema), isCurrent);
}

export const listProducts = (
  body: {
    readonly communitySlug: string;
    readonly search?: string;
    readonly categoryId?: string;
    readonly cursor?: string;
  },
  isCurrent: IsCurrent,
) => call("products/list", body, shopProductsListResponse, isCurrent);

export const readProduct = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("products/read", { communitySlug, id }, shopProductsReadResponse, isCurrent);

/** The outcome, and the field a 422 names: `main`, `gallery` or `noChildrenConfirmed`. */
async function saving<T>(
  path: string,
  body: object,
  schema: Parameters<typeof accepting<T>>[0],
  isCurrent: IsCurrent,
) {
  let field: string | null = null;
  const outcome = await send(
    `/v1/shop/${path}`,
    body,
    accepting(schema),
    isCurrent,
    async (to, sent) => {
      const response = await post(to, sent);
      if (response !== "unavailable" && response.status === 422) {
        try {
          const answer = (await response.clone().json()) as { field?: unknown };
          field = typeof answer.field === "string" ? answer.field : null;
        } catch {
          // An empty refusal names no field.
        }
      }
      return response;
    },
  );
  return { outcome, field: field as string | null };
}

export const createProduct = (
  body: ProductFields & { readonly communitySlug: string },
  isCurrent: IsCurrent,
) => saving("products/create", body, shopProductsCreateResponse, isCurrent);

export const updateProduct = (
  body: ProductFields & {
    readonly communitySlug: string;
    readonly id: string;
    readonly version: number;
  },
  isCurrent: IsCurrent,
) => saving("products/update", body, shopProductsUpdateResponse, isCurrent);

export const deleteProduct = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("products/delete", { communitySlug, id }, shopProductsDeleteResponse, isCurrent);

export const listCategories = (communitySlug: string, isCurrent: IsCurrent) =>
  call("categories/list", { communitySlug }, shopCategoriesListResponse, isCurrent);

export const createCategory = (
  body: CategoryFields & { readonly communitySlug: string },
  isCurrent: IsCurrent,
) => call("categories/create", body, shopCategoriesCreateResponse, isCurrent);

export const updateCategory = (
  body: CategoryFields & {
    readonly communitySlug: string;
    readonly id: string;
    readonly version: number;
  },
  isCurrent: IsCurrent,
) => call("categories/update", body, shopCategoriesUpdateResponse, isCurrent);

export const deleteCategory = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("categories/delete", { communitySlug, id }, shopCategoriesDeleteResponse, isCurrent);

export const readSettings = (communitySlug: string, isCurrent: IsCurrent) =>
  call("settings/read", { communitySlug }, shopSettingsReadResponse, isCurrent);

export const saveSettings = (
  body: {
    readonly communitySlug: string;
    readonly pickupText: string | null;
    readonly pricesIncludeGst: boolean;
  },
  isCurrent: IsCurrent,
) => call("settings/save", body, shopSettingsSaveResponse, isCurrent);
