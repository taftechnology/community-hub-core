import { describe, expect, it } from "vitest";

import { shopOrdersListBody, shopProductsCreateBody, shopSettingsSaveBody } from "./shop.js";

const product = {
  communitySlug: "st-synthetic",
  name: "Candle",
  priceCents: 1500,
  featured: false,
  gstFree: false,
  status: "active",
};

describe("the shop's contracts", () => {
  it("takes whole cents and no field it doesn't know", () => {
    expect(shopProductsCreateBody.safeParse(product).success).toBe(true);
    for (const over of [{ priceCents: 1500.5 }, { priceCents: "1500" }, { sold: 4 }]) {
      expect(shopProductsCreateBody.safeParse({ ...product, ...over }).success).toBe(false);
    }
    expect(shopSettingsSaveBody.safeParse({ communitySlug: "s", pickupText: null }).success).toBe(
      false,
    );
  });
});

describe("the orders list", () => {
  it("takes a status, or check, and nothing else", () => {
    for (const status of ["new", "ready", "completed", "cancelled", "check"]) {
      expect(shopOrdersListBody.safeParse({ communitySlug: "s", status }).success).toBe(true);
    }
    expect(shopOrdersListBody.safeParse({ communitySlug: "s", status: "waiting" }).success).toBe(
      false,
    );
  });
});
