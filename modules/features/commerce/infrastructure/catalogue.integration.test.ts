import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, type AppTransaction } from "@community-hub/db";

import { CommerceError } from "../domain/error.js";
import {
  parseCategory,
  parseProduct,
  type RawCategoryInput,
  type RawProductInput,
} from "../domain/product.js";
import {
  allAuditText,
  auditRows,
  connect,
  inScope,
  inScopeWithoutRls,
  makeScope,
  order,
  setAbn,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { COMMERCE_AUDIT } from "./audit.js";
import {
  createCategoryIn,
  deleteCategoryIn,
  listCategoriesIn,
  updateCategoryIn,
} from "./categories.js";
import {
  createProductIn,
  deleteProductIn,
  listProductsIn,
  readProductIn,
  updateProductIn,
} from "./products.js";
import { readShopSettingsIn, saveShopSettingsIn } from "./settings.js";

const NOW = new Date("2027-03-10T01:00:00Z");
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
let owner: AppSql;
let clock = 0;

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  owner = connection.owner;
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await owner.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

const run = <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>) =>
  inScope(app, scope, work);

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof CommerceError) {
      return error.code;
    }
    throw error;
  }
  return "done";
}

/** A second later each time, so that "newest first" has one order. */
const later = () => new Date(NOW.getTime() + 1000 * ++clock);

const productFields = (over: Partial<RawProductInput> = {}) =>
  parseProduct({
    name: `Product ${newId()}`,
    priceCents: 1500,
    featured: false,
    gstFree: false,
    status: "active",
    ...over,
  });
const categoryFields = (over: Partial<RawCategoryInput> = {}) =>
  parseCategory({ name: `Category ${newId()}`, colour: "blue", ...over });

const addProduct = (scope: Scope, over: Partial<RawProductInput> = {}) =>
  run(scope, (tx) =>
    createProductIn(tx, { actorUserId: ACTOR, now: later(), fields: productFields(over) }),
  ).then(({ id }) => id);
const changeProduct = (
  scope: Scope,
  id: string,
  version: number,
  over: Partial<RawProductInput> = {},
) =>
  run(scope, (tx) =>
    updateProductIn(tx, {
      actorUserId: ACTOR,
      now: later(),
      id,
      version,
      fields: productFields(over),
    }),
  );
const removeProduct = (scope: Scope, id: string) =>
  run(scope, (tx) => deleteProductIn(tx, { actorUserId: ACTOR, now: later(), id }));
const list = (scope: Scope, input: Parameters<typeof listProductsIn>[2] = {}) =>
  run(scope, (tx) => listProductsIn(tx, scope, input));
const addCategory = (scope: Scope, over: Partial<RawCategoryInput> = {}) =>
  run(scope, (tx) =>
    createCategoryIn(tx, { actorUserId: ACTOR, now: later(), fields: categoryFields(over) }),
  ).then(({ id }) => id);
const removeCategory = (scope: Scope, id: string) =>
  run(scope, (tx) => deleteCategoryIn(tx, { actorUserId: ACTOR, now: later(), id }));

describe("products", () => {
  it("keeps every field, and the cost for staff", async () => {
    const scope = await makeScope(direct);
    const categoryId = await addCategory(scope, { name: "Books" });
    const id = await addProduct(scope, {
      name: "Prayer book",
      sku: "BK-1",
      categoryId,
      description: "Blue cover",
      priceCents: 2500,
      costCents: 900,
      featured: true,
      gstFree: true,
      status: "sold_out",
    });
    expect(await run(scope, (tx) => readProductIn(tx, id))).toEqual({
      id,
      version: 1,
      status: "sold_out",
      name: "Prayer book",
      sku: "BK-1",
      categoryId,
      description: "Blue cover",
      priceCents: 2500,
      costCents: 900,
      featured: true,
      gstFree: true,
    });
    expect((await list(scope)).products).toEqual([
      expect.objectContaining({ id, categoryName: "Books", sold: 0, priceCents: 2500 }),
    ]);
  });

  it("keeps a SKU apart whatever the capitals, until the product is deleted", async () => {
    const scope = await makeScope(direct);
    const first = await addProduct(scope, { sku: "CAN-1" });
    const second = await addProduct(scope);
    expect(await codeOf(addProduct(scope, { sku: "can-1" }))).toBe("sku_taken");
    expect(await codeOf(changeProduct(scope, second, 1, { sku: "Can-1" }))).toBe("sku_taken");
    expect(await codeOf(changeProduct(scope, first, 1, { sku: "can-1" }))).toBe("done");
    await removeProduct(scope, first);
    expect(await codeOf(addProduct(scope, { sku: "CAN-1" }))).toBe("done");
    // Two products without a SKU are fine.
    await addProduct(scope);
  });

  it("refuses a stale version, a product that is gone and a category that is gone", async () => {
    const scope = await makeScope(direct);
    const id = await addProduct(scope);
    await changeProduct(scope, id, 1);
    expect(await codeOf(changeProduct(scope, id, 1))).toBe("conflict");
    const categoryId = await addCategory(scope);
    await removeCategory(scope, categoryId);
    expect(await codeOf(changeProduct(scope, id, 2, { categoryId }))).toBe("category_gone");
    expect(await codeOf(addProduct(scope, { categoryId: newId() }))).toBe("category_gone");
    await removeProduct(scope, id);
    expect(await codeOf(changeProduct(scope, id, 3))).toBe("not_found");
    expect(await codeOf(removeProduct(scope, id))).toBe("not_found");
    expect(await codeOf(removeProduct(scope, "nothing"))).toBe("not_found");
    expect(await run(scope, (tx) => readProductIn(tx, id))).toBeNull();
    expect((await list(scope)).cards).toEqual({ total: 0, active: 0 });
  });

  it("holds 500 products at most, not counting deleted ones", async () => {
    const scope = await makeScope(direct);
    await direct`
      insert into app.shop_products
        (org_id, community_id, id, version, status, name, price_cents, created_by, created_at,
         updated_at)
      select ${scope.orgId}, ${scope.communityId}, gen_random_uuid(), 1, 'draft', 'P' || n, 100,
        ${ACTOR}, ${NOW.toISOString()}, ${NOW.toISOString()}
      from generate_series(1, 499) n
    `;
    const last = await addProduct(scope);
    expect(await codeOf(addProduct(scope))).toBe("limit_reached");
    await removeProduct(scope, last);
    expect(await codeOf(addProduct(scope))).toBe("done");
  });

  it("lists 25 newest first, with the cards of all of them", async () => {
    const scope = await makeScope(direct);
    const ids: string[] = [];
    for (let n = 0; n < 27; n += 1) {
      ids.push(await addProduct(scope, { status: n < 2 ? "draft" : "active" }));
    }
    const first = await list(scope);
    expect(first.products.map((p) => p.id)).toEqual(ids.slice(2).reverse());
    expect(first.cards).toEqual({ total: 27, active: 25 });
    const second = await list(scope, { cursor: first.nextCursor! });
    expect(second.products.map((p) => p.id)).toEqual([ids[1], ids[0]]);
    expect(second.nextCursor).toBeNull();
    expect(await codeOf(list(scope, { cursor: "x" }))).toBe("invalid_input");
  });

  it("searches a part of the name or the SKU, taking %, _ and \\ as they are, and by category", async () => {
    const scope = await makeScope(direct);
    const categoryId = await addCategory(scope);
    const candle = await addProduct(scope, { name: "Big CANDLE", categoryId });
    const percent = await addProduct(scope, { name: "100% wool", sku: "A_1" });
    const slash = await addProduct(scope, { name: "Back\\slash", sku: "AB1" });
    const found = async (search: string, category?: string) =>
      (await list(scope, { search, categoryId: category })).products.map((p) => p.id);
    expect(await found("candle")).toEqual([candle]);
    expect(await found("%")).toEqual([percent]);
    expect(await found("a_1")).toEqual([percent]);
    expect(await found("\\")).toEqual([slash]);
    expect(await found("ab1")).toEqual([slash]);
    expect(await found("", categoryId)).toEqual([candle]);
    expect(await found("wool", categoryId)).toEqual([]);
    expect((await list(scope, { search: "nothing" })).cards.total).toBe(3);
  });

  it("counts what was sold from placed orders that kept their money", async () => {
    const scope = await makeScope(direct);
    const id = await addProduct(scope);
    const other = await addProduct(scope);
    const one = (quantity: number) => [{ productId: id, quantity }];
    await order(direct, scope, [...one(2), { productId: other, quantity: 7 }]);
    await order(direct, scope, one(3), { status: "completed", deleted: true });
    await order(direct, scope, one(1), { payment: "disputed" });
    await order(direct, scope, one(4), { refundedCents: 999 });
    // None of these: cancelled, never paid, held for staff, refunded whole, or a lost dispute.
    await order(direct, scope, one(10), { status: "cancelled" });
    await order(direct, scope, one(10), { state: "waiting" });
    await order(direct, scope, one(10), { state: "attention" });
    await order(direct, scope, one(10), { refundedCents: 1000 });
    await order(direct, scope, one(10), { doneRefundCents: 1000 });
    await order(direct, scope, one(10), { payment: "dispute_lost" });
    const sold = new Map((await list(scope)).products.map((p) => [p.id, p.sold]));
    expect([sold.get(id), sold.get(other)]).toEqual([10, 7]);
  });
});

describe("categories", () => {
  it("lists them by name with their products, and keeps names apart", async () => {
    const scope = await makeScope(direct);
    const candles = await addCategory(scope, { name: "candles", colour: "rose" });
    const books = await addCategory(scope, { name: "Books", description: "To read" });
    await addProduct(scope, { categoryId: books });
    expect(await run(scope, (tx) => listCategoriesIn(tx))).toEqual([
      {
        id: books,
        version: 1,
        name: "Books",
        description: "To read",
        colour: "blue",
        products: 1,
      },
      {
        id: candles,
        version: 1,
        name: "candles",
        description: null,
        colour: "rose",
        products: 0,
      },
    ]);
    expect(await codeOf(addCategory(scope, { name: "BOOKS" }))).toBe("name_taken");
  });

  it("is not deleted while a product has it", async () => {
    const scope = await makeScope(direct);
    const categoryId = await addCategory(scope, { name: "Books" });
    const product = await addProduct(scope, { categoryId });
    expect(await codeOf(removeCategory(scope, categoryId))).toBe("category_in_use");
    await removeProduct(scope, product);
    await removeCategory(scope, categoryId);
    expect(await run(scope, (tx) => listCategoriesIn(tx))).toEqual([]);
    // The name is free again.
    await addCategory(scope, { name: "Books" });
  });

  it("saves over the version read, and refuses one that is gone", async () => {
    const scope = await makeScope(direct);
    const id = await addCategory(scope);
    const change = (version: number) =>
      run(scope, (tx) =>
        updateCategoryIn(tx, {
          actorUserId: ACTOR,
          now: later(),
          id,
          version,
          fields: categoryFields({ colour: "teal" }),
        }),
      );
    await change(1);
    expect(await codeOf(change(1))).toBe("conflict");
    await removeCategory(scope, id);
    expect(await codeOf(change(3))).toBe("not_found");
    expect(await codeOf(removeCategory(scope, id))).toBe("not_found");
  });

  it("are 50 at most", async () => {
    const scope = await makeScope(direct);
    for (let n = 0; n < 50; n += 1) {
      await addCategory(scope);
    }
    expect(await codeOf(addCategory(scope))).toBe("limit_reached");
  });
});

describe("settings", () => {
  const save = (scope: Scope, pickupText: string | null, pricesIncludeGst: boolean) =>
    run(scope, (tx) =>
      saveShopSettingsIn(tx, scope, { actorUserId: ACTOR, pickupText, pricesIncludeGst }),
    );
  const read = (scope: Scope) => run(scope, (tx) => readShopSettingsIn(tx, scope));

  it("keeps the pick-up text, and turns GST on only with an ABN", async () => {
    const scope = await makeScope(direct);
    expect(await read(scope)).toEqual({
      pickupText: null,
      pricesIncludeGst: false,
      hasAbn: false,
    });
    await save(scope, "  After Mass\r\nat the office ", false);
    expect(await codeOf(save(scope, "Changed", true))).toBe("abn_missing");
    expect((await read(scope)).pickupText).toBe("After Mass\nat the office");
    await setAbn(direct, scope);
    await save(scope, "", true);
    expect(await read(scope)).toEqual({ pickupText: null, pricesIncludeGst: true, hasAbn: true });
    expect(await codeOf(save(scope, "a".repeat(501), true))).toBe("invalid_input");
  });
});

describe("the audit", () => {
  it("names each change by ids only", async () => {
    const scope = await makeScope(direct);
    const categoryId = await addCategory(scope, { name: "Sentinelcategory" });
    const id = await addProduct(scope, {
      name: "Sentinelname",
      sku: "SENTINELSKU",
      categoryId,
      description: "Sentineltext",
    });
    await changeProduct(scope, id, 1, { name: "Sentinelname two" });
    await run(scope, (tx) =>
      updateCategoryIn(tx, {
        actorUserId: ACTOR,
        now: later(),
        id: categoryId,
        version: 1,
        fields: categoryFields({ name: "Sentinelcategory two" }),
      }),
    );
    await removeProduct(scope, id);
    await removeCategory(scope, categoryId);
    await run(scope, (tx) =>
      saveShopSettingsIn(tx, scope, {
        actorUserId: ACTOR,
        pickupText: "Sentinelpickup",
        pricesIncludeGst: false,
      }),
    );
    const rows = await auditRows(direct, scope);
    expect(rows.map((r) => [r.action, r.actor_id, r.target_ids])).toEqual([
      [COMMERCE_AUDIT.categoryCreated, ACTOR, [categoryId]],
      [COMMERCE_AUDIT.productCreated, ACTOR, [id]],
      [COMMERCE_AUDIT.productUpdated, ACTOR, [id]],
      [COMMERCE_AUDIT.categoryUpdated, ACTOR, [categoryId]],
      [COMMERCE_AUDIT.productDeleted, ACTOR, [id]],
      [COMMERCE_AUDIT.categoryDeleted, ACTOR, [categoryId]],
      [COMMERCE_AUDIT.settingsSaved, ACTOR, [scope.communityId]],
    ]);
    expect((await allAuditText(direct, scope)).toLowerCase()).not.toContain("sentinel");
  });
});

describe("another community", () => {
  // On the owner's connection, so only the queries' own organisation and community hold.
  it("is left out by every query, also where row-level security does not apply", async () => {
    const mine = await makeScope(direct);
    const theirs = await makeScope(direct, mine.orgId);
    await setAbn(direct, theirs);
    const categoryId = await addCategory(theirs, { name: "Theirs" });
    const id = await addProduct(theirs, { name: "Their thing", sku: "THEIRS", categoryId });
    await run(theirs, (tx) =>
      saveShopSettingsIn(tx, theirs, {
        actorUserId: ACTOR,
        pickupText: "Theirs",
        pricesIncludeGst: true,
      }),
    );
    await order(direct, theirs, [{ productId: id, quantity: 5 }]);
    const here = <T>(work: (tx: AppTransaction) => Promise<T>) =>
      inScopeWithoutRls(owner, mine, work);

    expect(await here((tx) => listProductsIn(tx, mine, {}))).toEqual({
      products: [],
      nextCursor: null,
      cards: { total: 0, active: 0 },
    });
    expect(await here((tx) => listProductsIn(tx, mine, { search: "their", categoryId }))).toEqual(
      expect.objectContaining({ products: [] }),
    );
    expect(await here((tx) => listCategoriesIn(tx))).toEqual([]);
    expect(await here((tx) => readProductIn(tx, id))).toBeNull();
    expect(await here((tx) => readShopSettingsIn(tx, mine))).toEqual({
      pickupText: null,
      pricesIncludeGst: false,
      hasAbn: false,
    });
    const base = { actorUserId: ACTOR, now: later() };
    const refused: [string, (tx: AppTransaction) => Promise<unknown>][] = [
      [
        "not_found",
        (tx) => updateProductIn(tx, { ...base, id, version: 1, fields: productFields() }),
      ],
      ["not_found", (tx) => deleteProductIn(tx, { ...base, id })],
      [
        "not_found",
        (tx) =>
          updateCategoryIn(tx, {
            ...base,
            id: categoryId,
            version: 1,
            fields: categoryFields(),
          }),
      ],
      ["not_found", (tx) => deleteCategoryIn(tx, { ...base, id: categoryId })],
      [
        "category_gone",
        (tx) => createProductIn(tx, { ...base, fields: productFields({ categoryId }) }),
      ],
    ];
    for (const [code, work] of refused) {
      expect(await codeOf(here(work))).toBe(code);
    }
    // Their name and SKU are free here.
    expect(
      await codeOf(
        here((tx) => createCategoryIn(tx, { ...base, fields: categoryFields({ name: "Theirs" }) })),
      ),
    ).toBe("done");
    expect(
      await codeOf(
        here((tx) => createProductIn(tx, { ...base, fields: productFields({ sku: "THEIRS" }) })),
      ),
    ).toBe("done");
    expect((await run(theirs, (tx) => listProductsIn(tx, theirs, {}))).products).toEqual([
      expect.objectContaining({ id, sold: 5 }),
    ]);
  });
});
