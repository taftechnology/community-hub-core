import { describe, expect, it } from "vitest";

import { shopProductsCreateBody, shopSettingsSaveBody } from "./shop.js";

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
