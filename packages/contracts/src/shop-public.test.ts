import { describe, expect, it } from "vitest";

import { publicShopCheckoutBody } from "./shop.js";

const ID = "00000000-0000-4000-8000-0000000000aa";
const body = (over: Record<string, unknown> = {}) => ({
  community: "00000000-0000-4000-8000-000000000001",
  items: [{ productId: ID, quantity: 1 }],
  expectedTotalCents: 1000,
  name: "Given Family",
  email: "a@example.org",
  adult: true,
  return_path: "/shop/thanks",
  turnstile_token: "t",
  ...over,
});
const ids = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    productId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    quantity: 1,
  }));

describe("the public checkout body", () => {
  it("takes 1 to 20 different products of 1 to 99 each", () => {
    expect(publicShopCheckoutBody.safeParse(body()).success).toBe(true);
    expect(publicShopCheckoutBody.safeParse(body({ items: ids(20) })).success).toBe(true);
    for (const items of [
      [],
      ids(21),
      [{ productId: ID, quantity: 0 }],
      [{ productId: ID, quantity: 100 }],
      [{ productId: ID, quantity: 1.5 }],
      [
        { productId: ID, quantity: 1 },
        { productId: ID.toUpperCase(), quantity: 1 },
      ],
    ]) {
      expect(publicShopCheckoutBody.safeParse(body({ items })).success).toBe(false);
    }
  });

  it("refuses a price, any other field, and a missing 18 tick", () => {
    for (const over of [
      { items: [{ productId: ID, quantity: 1, priceCents: 1 }] },
      { totalCents: 1000 },
      { adult: false },
      { adult: undefined },
      { return_path: "//elsewhere.example.org" },
    ]) {
      expect(publicShopCheckoutBody.safeParse(body(over)).success).toBe(false);
    }
  });
});
