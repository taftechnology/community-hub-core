import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider } from "../community";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "../people-access";
import type { Category, Product, ProductDetail, ProductPicture } from "../shop-api";
import { ShopProductsPage } from "../shop-page";
import { installCommunitiesList } from "./communities-list";
import { OTHER_SLUG, SLUG } from "./events-harness";
import { ChooseCommunityControls } from "./test-shell";

export { cleanup, deferred, installApi, json, SLUG } from "./events-harness";
export type { Handler } from "./events-harness";

export function accessFor({
  manage = true,
  entitled = true,
  suspended = false,
  givingSettings = true,
  giving = true,
} = {}): PeopleAccess {
  return {
    ...defaultAccess,
    permissions: {
      ...defaultAccess.permissions,
      "commerce.manage": manage,
      "giving.settings": givingSettings,
    },
    entitlements: {
      ...defaultAccess.entitlements,
      "module.commerce": entitled,
      "module.giving": giving,
    },
    suspended,
  };
}

const BASE = "/v1/shop";
export const LIST = `${BASE}/products/list`;
export const READ = `${BASE}/products/read`;
export const CREATE = `${BASE}/products/create`;
export const UPDATE = `${BASE}/products/update`;
export const DELETE = `${BASE}/products/delete`;
export const CATEGORIES = `${BASE}/categories/list`;
export const CATEGORY_CREATE = `${BASE}/categories/create`;
export const CATEGORY_UPDATE = `${BASE}/categories/update`;
export const CATEGORY_DELETE = `${BASE}/categories/delete`;
export const SETTINGS = `${BASE}/settings/read`;
export const SETTINGS_SAVE = `${BASE}/settings/save`;
export const UPLOADS = "/v1/files/uploads";
export const COMPLETE = "/v1/files/uploads/complete";

let counter = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

export function makeProduct(over: Partial<Product> = {}): Product {
  return {
    id: uuid(),
    version: 1,
    status: "active",
    name: `Candle ${String(counter)}`,
    sku: `SKU-${String(counter)}`,
    categoryId: null,
    categoryName: null,
    priceCents: 1250,
    featured: false,
    gstFree: false,
    sold: 0,
    pictureUrl: null,
    ...over,
  };
}

export const listBody = (
  products: readonly Product[],
  more: { nextCursor?: string | null; total?: number; active?: number } = {},
) => ({
  products: [...products],
  nextCursor: more.nextCursor ?? null,
  cards: {
    total: more.total ?? products.length,
    active: more.active ?? products.filter((p) => p.status === "active").length,
  },
});

export const picture = (over: Partial<ProductPicture> = {}): ProductPicture => ({
  fileId: uuid(),
  alt: null,
  confirmed: true,
  url: "https://bucket.example.test/a",
  ...over,
});

export function makeDetail(over: Partial<ProductDetail> = {}): ProductDetail {
  return {
    id: uuid(),
    version: 1,
    status: "draft",
    name: "Candle",
    sku: "CAN-1",
    categoryId: null,
    description: null,
    priceCents: 1250,
    costCents: null,
    featured: false,
    gstFree: false,
    main: null,
    gallery: [],
    ...over,
  };
}

export function makeCategory(over: Partial<Category> = {}): Category {
  return {
    id: uuid(),
    version: 1,
    name: `Books ${String(counter)}`,
    description: null,
    colour: "blue",
    products: 0,
    ...over,
  };
}

export const settingsBody = (
  over: { pickupText?: string | null; pricesIncludeGst?: boolean; hasAbn?: boolean } = {},
) => ({ pickupText: null, pricesIncludeGst: false, hasAbn: true, ...over });

export function renderShop(
  access: PeopleAccess = accessFor(),
  billing: "ok" | "read_only" = "ok",
): RenderResult {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter([{ path: "/shop/products", element: <ShopProductsPage /> }], {
    initialEntries: ["/shop/products"],
  });
  installCommunitiesList([SLUG, OTHER_SLUG]);
  return render(
    <PeopleAccessContext.Provider value={{ access, loaded: true }}>
      <CommunityProvider>
        <BillingStatusContext.Provider
          value={{
            status: {
              state: billing,
              trial_end: null,
              grace_until: null,
              canView: true,
              canManage: true,
            },
            readiness: "ready",
            refresh: vi.fn(async () => {}),
            returnMessage: null,
          }}
        >
          <ChooseCommunityControls />
          <RouterProvider router={router} />
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
}
