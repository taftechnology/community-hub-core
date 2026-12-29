import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider } from "../community";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "../people-access";
import type { Category, Product, ProductDetail, ProductPicture } from "../shop-api";
import type { OrderDetail, OrderList, OrderRow } from "../shop-orders-api";
import { ShopOrderPage, ShopOrdersPage } from "../shop-orders-page";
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
  refund = true,
  peopleView = true,
} = {}): PeopleAccess {
  return {
    ...defaultAccess,
    permissions: {
      ...defaultAccess.permissions,
      "commerce.manage": manage,
      "giving.settings": givingSettings,
      "giving.refund": refund,
      "people.view": peopleView,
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

// ---- Orders ---------------------------------------------------------------------------------

export const ORDERS = `${BASE}/orders/list`;
export const ORDER = `${BASE}/orders/read`;
export const ORDER_STATUS = `${BASE}/orders/status`;
export const ORDER_REFUND = `${BASE}/orders/refund`;
export const ORDER_ACCEPT = `${BASE}/orders/accept`;
export const ORDER_DELETE = `${BASE}/orders/delete`;
export const ORDER_RECEIPT = `${BASE}/orders/resend-receipt`;
export const ALERT = `${BASE}/orders/alert/read`;
export const ALERT_SAVE = `${BASE}/orders/alert/save`;
export const FACTORS = "/v1/auth/second-factor";
export const FRESH = "/v1/auth/second-factor/fresh";

export const PAID_AT = "2026-07-01T02:30:00.000Z";

export function makeOrderRow(over: Partial<OrderRow> = {}): OrderRow {
  const id = uuid();
  return {
    id,
    number: counter,
    name: `Buyer ${String(counter)}`,
    paidAt: PAID_AT,
    itemCount: 2,
    totalCents: 3000,
    status: "new",
    needsCheck: false,
    refunded: false,
    disputed: false,
    ...over,
  };
}

export const ordersBody = (
  orders: readonly OrderRow[],
  more: { nextCursor?: string | null; cards?: Partial<OrderList["cards"]> } = {},
): OrderList => ({
  orders: [...orders],
  nextCursor: more.nextCursor ?? null,
  cards: { new: 0, ready: 0, completed: 0, cancelled: 0, needsCheck: 0, ...more.cards },
});

export const money = (
  over: Partial<NonNullable<OrderDetail["payment"]>> = {},
): NonNullable<OrderDetail["payment"]> => ({
  takenCents: 3000,
  refundedCents: 0,
  refundableCents: 3000,
  pendingRefundCents: null,
  dispute: "none",
  ...over,
});

export const allowed = (over: Partial<OrderDetail["actions"]> = {}): OrderDetail["actions"] => ({
  changeStatus: true,
  accept: false,
  refund: true,
  delete: false,
  resendReceipt: true,
  ...over,
});

export function makeOrder(over: Partial<OrderDetail> = {}): OrderDetail {
  return {
    id: uuid(),
    version: 4,
    number: 12,
    status: "new",
    needsCheck: false,
    name: "Pat Buyer",
    email: "pat.buyer@example.com",
    phone: "0400 000 000",
    note: "Please wrap it.",
    personId: null,
    paidAt: PAID_AT,
    items: [{ name: "Prayer candle", sku: "CAN-1", priceCents: 1500, quantity: 2, gstFree: false }],
    totalCents: 3000,
    gstCents: 273,
    gstIncluded: true,
    payment: money(),
    receipt: { status: "sent", sentAt: PAID_AT },
    changes: [{ status: "new", at: PAID_AT, by: "system", byName: null, emailRequested: false }],
    actions: allowed(),
    ...over,
  };
}

export function renderOrders(
  path = "/shop/orders",
  access: PeopleAccess = accessFor(),
  billing: "ok" | "read_only" = "ok",
): ReturnType<typeof render> & { router: ReturnType<typeof createMemoryRouter> } {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      { path: "/shop/orders", element: <ShopOrdersPage /> },
      { path: "/shop/orders/:id", element: <ShopOrderPage /> },
      { path: "/contacts", element: <p>Contacts page</p> },
    ],
    { initialEntries: [path] },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const view = render(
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
  return { ...view, router };
}
