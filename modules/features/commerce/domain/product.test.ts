import { describe, expect, it } from "vitest";

import { CommerceError } from "./error.js";
import { parseCategory, parsePickupText, parseProduct, type RawProductInput } from "./product.js";

const fields: RawProductInput = {
  name: "Candle",
  priceCents: 1500,
  featured: false,
  gstFree: false,
  status: "draft",
};
const parse = (over: Partial<RawProductInput>) => parseProduct({ ...fields, ...over });
const refused = (work: () => unknown) => expect(work).toThrow(CommerceError);

describe("a product's fields", () => {
  it("takes a price of A$1.00 to A$10,000.00 in whole cents", () => {
    expect(parse({ priceCents: 100 }).priceCents).toBe(100);
    expect(parse({ priceCents: 1_000_000 }).priceCents).toBe(1_000_000);
    for (const priceCents of [99, 0, -100, 1_000_001, 100.5, Number.NaN]) {
      refused(() => parse({ priceCents }));
    }
  });

  it("takes a cost of nothing or more, or none", () => {
    expect(parse({}).costCents).toBeNull();
    expect(parse({ costCents: 0 }).costCents).toBe(0);
    for (const costCents of [-1, 1_000_001, 1.5]) {
      refused(() => parse({ costCents }));
    }
  });

  it("trims the text, keeps the description's lines and holds the lengths", () => {
    expect(parse({ name: "  Big \n candle ", sku: "  ", description: " a\r\nb " })).toMatchObject({
      name: "Big candle",
      sku: null,
      categoryId: null,
      description: "a\nb",
    });
    for (const over of [
      { name: " " },
      { name: "a".repeat(101) },
      { sku: "a".repeat(41) },
      { description: "a".repeat(2001) },
      { status: "gone" },
    ]) {
      refused(() => parse(over));
    }
  });
});

describe("a category's fields and the pick-up text", () => {
  it("holds the lengths and the colours", () => {
    expect(parseCategory({ name: " Books ", colour: "rose" })).toEqual({
      name: "Books",
      description: null,
      colour: "rose",
    });
    refused(() => parseCategory({ name: "a".repeat(61), colour: "rose" }));
    refused(() => parseCategory({ name: "Books", colour: "brown" }));
    refused(() => parseCategory({ name: "Books", colour: "rose", description: "a".repeat(201) }));
    expect(parsePickupText("  ")).toBeNull();
    refused(() => parsePickupText("a".repeat(501)));
  });
});
