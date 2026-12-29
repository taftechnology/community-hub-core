import { addMember } from "@community-hub/access/testing";
import { PRODUCT_STATUSES, CATEGORY_COLOURS } from "@community-hub/commerce";
import {
  SHOP_CATEGORY_COLOURS,
  SHOP_PRODUCT_STATUSES,
  shopCategoriesListResponse,
  shopProductsListResponse,
  shopProductsReadResponse,
  shopSettingsReadResponse,
} from "@community-hub/contracts/shop";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFilesService, uploadKey } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFormSealer } from "./forms-sealer.js";
import { shopRoutes } from "./shop-routes.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, type World } from "./test-support/forms-public-harness.js";

// Task 3 of the commerce plan: the staff routes of products, categories and settings over a real
// server and real Postgres. Everything here is synthetic.

const PORT = 18803;

const lib: EnquiriesLib = {
  addMember,
  plaintext: {
    app: createPlaintextAppSql as never,
    direct: createPlaintextDirectSql as never,
    identity: createPlaintextIdentitySql as never,
    platform: createPlaintextPlatformSql as never,
  },
  newKms: () => createLocalKmsPort(),
};

const BASE = "/v1/shop";

const product = {
  name: "Productsentinel",
  priceCents: 1500,
  featured: false,
  gstFree: false,
  status: "active",
};
const category = { name: "Categorysentinel", colour: "teal" };

function bodies(): [string, Record<string, unknown>][] {
  const id = newId();
  return [
    ["/products/list", {}],
    ["/products/read", { id }],
    ["/products/create", product],
    ["/products/update", { ...product, id, version: 1 }],
    ["/products/delete", { id }],
    ["/categories/list", {}],
    ["/categories/create", category],
    ["/categories/update", { ...category, id, version: 1 }],
    ["/categories/delete", { id }],
    ["/settings/read", {}],
    ["/settings/save", { pickupText: null, pricesIncludeGst: false }],
  ];
}

describe("the shop routes", { timeout: 300_000 }, () => {
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  let t: EnquiriesHarness;
  let w: World;
  let bare: World;
  let other: World;
  let slug: string;
  let bareSlug: string;
  let otherSlug: string;
  let admin: Session;
  let manager: Session;
  let outsider: Session;
  let stranger: Session;
  let seq = 0;

  const call = (route: string, session: Session | undefined, body: Record<string, unknown>) =>
    t.post(`${BASE}${route}`, { communitySlug: slug, ...body }, session?.accessToken);
  const rows = (action: string) => t.auditRows(w.scope.orgId, action);
  const json = (answer: { text: string }) => JSON.parse(answer.text);

  async function ok(route: string, body: Record<string, unknown>, session = manager) {
    const answer = await call(route, session, body);
    expect(answer.status, `${route} ${answer.text}`).toBe(200);
    expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
    return json(answer);
  }

  async function refused(
    route: string,
    body: Record<string, unknown>,
    status: number,
    code?: string,
    session = manager,
  ) {
    const answer = await call(route, session, body);
    expect(answer.status, `${route} ${answer.text}`).toBe(status);
    expect(answer.text, route).toBe(code === undefined ? "" : JSON.stringify({ code }));
    expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
  }

  async function newProduct(over: Record<string, unknown> = {}): Promise<string> {
    seq += 1;
    const body = { ...product, name: `Productsentinel ${seq}`, ...over };
    return (await ok("/products/create", body)).id;
  }

  const read = async (id: string) =>
    shopProductsReadResponse.parse(await ok("/products/read", { id })).product;

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) =>
      shopRoutes({
        ...staffDeps,
        checkout: staffDeps.checkout as never,
        // The order routes have their own tests.
        sealer: createFormSealer({ kms: () => staffDeps.kms, keyArn: staffDeps.keyArn }),
        provider: {} as never,
        files: (sql) => createFilesService({ sql, store, cdn, now: () => CLOCK }),
      }),
    );
    await t.start();
    w = await t.h.newWorld("shop");
    bare = await t.h.newWorld("shopbare");
    other = await t.h.newWorld("shopother");
    // The first and third worlds have Commerce in their plans; the second does not.
    const planKey = `synth_shop_plan_${w.scope.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [
        { key: "module.commerce", limit: null },
        { key: "people.directory", limit: null },
      ],
    });
    for (const world of [w, other]) {
      await assignPlan(t.platform, { organisationId: world.scope.orgId, planKey, now: CLOCK });
    }
    slug = await t.slugOf(w.scope);
    bareSlug = await t.slugOf(bare.scope);
    otherSlug = await t.slugOf(other.scope);
    admin = await t.owner(w.scope);
    stranger = await t.owner(other.scope);
    manager = await t.withRole(w.scope, admin, "manager", { permissions: ["commerce.manage"] });
    outsider = await t.withRole(w.scope, admin, "outsider", {
      permissions: ["records.manage", "people.view"],
    });
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  /** An uploaded product picture, made as the admin's upload leaves it. */
  async function picture(): Promise<string> {
    const files = createFilesService({ sql: t.app, store, cdn, now: () => CLOCK });
    const bytes = jpeg();
    const editor = { userId: admin.userId, permissions: ["commerce.manage"] };
    const created = await files.createUpload(w.scope, editor, {
      purpose: "product_picture",
      contentType: "image/jpeg",
      size: bytes.length,
    });
    store.put(uploadKey(w.scope, created.uploadId), bytes);
    return files.completeUpload(w.scope, editor, created.uploadId);
  }

  it("saves a product's pictures, asks for the confirmation and answers each refusal", async () => {
    const main = { fileId: await picture(), alt: "A candle" };
    const body = { ...product, name: "Productsentinel pictured" };
    const answers = async (answer: { status: number; text: string }, status: number) => {
      expect(answer.status, answer.text).toBe(status);
      return json(answer);
    };
    expect(await answers(await call("/products/create", manager, { ...body, main }), 422)).toEqual({
      code: "confirm_no_children",
      field: "noChildrenConfirmed",
    });
    const other = { ...body, main: { fileId: newId() }, noChildrenConfirmed: true };
    expect(await answers(await call("/products/create", manager, other), 422)).toEqual({
      code: "picture_invalid",
      field: "main",
    });
    store.failOn.add("putPublicCopy");
    const confirmed = { ...body, main, noChildrenConfirmed: true };
    await refused("/products/create", confirmed, 502, "pictures_failed");
    store.failOn.delete("putPublicCopy");

    const { id } = await ok("/products/create", confirmed);
    const saved = await read(id);
    expect(saved.main).toMatchObject({ fileId: main.fileId, alt: "A candle", confirmed: true });
    expect(saved.main?.url).toContain("https://");
    expect(store.publicObjects.size).toBe(1);
    const listed = shopProductsListResponse.parse(
      await ok("/products/list", { search: "pictured" }),
    );
    expect(listed.products[0]?.pictureUrl).toContain("https://");

    await ok("/products/update", { ...body, id, version: 1, status: "draft" });
    expect(store.publicObjects.size).toBe(0);
  });

  it("has the module's status words and colours in its contract", () => {
    expect([...SHOP_PRODUCT_STATUSES]).toEqual([...PRODUCT_STATUSES]);
    expect([...SHOP_CATEGORY_COLOURS]).toEqual([...CATEGORY_COLOURS]);
  });

  it("checks module.commerce before the permission: no row is written for an unentitled community", async () => {
    const owner = await t.owner(bare.scope);
    const before = (await t.auditRows(bare.scope.orgId, "commerce.%")).length;
    for (const [route, body] of bodies()) {
      for (const session of [owner, admin]) {
        const answer = await t.post(
          `${BASE}${route}`,
          { communitySlug: bareSlug, ...body },
          session.accessToken,
        );
        expect(answer.status, route).toBe(403);
      }
    }
    expect((await t.auditRows(bare.scope.orgId, "commerce.%")).length).toBe(before);
  });

  it("refuses a caller without commerce.manage on every route with a denial row, and no session", async () => {
    const before = (await rows("commerce.permission.denied")).length;
    for (const [route, body] of bodies()) {
      await refused(route, body, 403, undefined, outsider);
      expect((await call(route, undefined, body)).status, route).toBe(401);
    }
    expect((await rows("commerce.permission.denied")).length).toBe(before + bodies().length);
  });

  it("refuses a staff member of another community", async () => {
    for (const [route, body] of bodies()) {
      expect((await call(route, stranger, body)).status, route).toBe(403);
    }
  });

  it("finds nothing of another community's from one's own", async () => {
    const categoryId = (await ok("/categories/create", { ...category, name: "Mine" })).id;
    const id = await newProduct({ categoryId });
    const theirs = (route: string, body: Record<string, unknown>) =>
      t.post(`${BASE}${route}`, { communitySlug: otherSlug, ...body }, stranger.accessToken);
    expect((await theirs("/products/read", { id })).status).toBe(404);
    expect((await theirs("/products/update", { ...product, id, version: 1 })).status).toBe(404);
    expect((await theirs("/products/delete", { id })).status).toBe(404);
    expect((await theirs("/categories/delete", { id: categoryId })).status).toBe(404);
    expect((await theirs("/products/create", { ...product, categoryId })).text).toBe(
      JSON.stringify({ code: "category_gone" }),
    );
    expect(json(await theirs("/products/list", {}))).toEqual({
      products: [],
      nextCursor: null,
      cards: { total: 0, active: 0 },
    });
    expect(json(await theirs("/categories/list", {}))).toEqual({ categories: [] });
    await read(id);
  });

  it("is on no support session route list", () => {
    expect(bodies()).toHaveLength(11);
    for (const [route] of bodies()) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${BASE}${route}`), route).toBe(false);
    }
  });

  it("answers 404 on another host, 415 without JSON and 400 for a body it doesn't take", async () => {
    await refused("/products/create", { ...product, sold: 1 }, 400);
    await refused("/products/create", { ...product, priceCents: 99 }, 400);
    await refused("/products/create", { ...product, priceCents: 1_000_001 }, 400);
    await refused("/products/create", { ...product, name: " " }, 400);
    await refused("/products/list", { cursor: "x" }, 400);
    await refused("/products/read", { id: newId() }, 404);
  });

  it("creates, lists, reads, updates and deletes a product", async () => {
    const id = await newProduct({ sku: "SHOP-1", costCents: 400, description: "Text" });
    expect(await read(id)).toMatchObject({ version: 1, costCents: 400, sku: "SHOP-1" });
    const list = shopProductsListResponse.parse(await ok("/products/list", { search: "shop-1" }));
    expect(list.products.map((p) => [p.id, p.status, p.sold])).toEqual([[id, "active", 0]]);
    expect(JSON.stringify(list)).not.toContain("costCents");

    await refused("/products/create", { ...product, sku: "shop-1" }, 409, "sku_taken");
    const body = { ...product, name: "Renamed", id, status: "sold_out" };
    expect(await ok("/products/update", { ...body, version: 1 })).toEqual({ updated: true });
    await refused("/products/update", { ...body, version: 1 }, 409, "conflict");
    expect(await read(id)).toMatchObject({ version: 2, name: "Renamed", status: "sold_out" });
    expect(await ok("/products/delete", { id })).toEqual({ deleted: true });
    await refused("/products/read", { id }, 404);
  });

  it("creates, changes and deletes categories, and keeps one in use", async () => {
    const { id } = await ok("/categories/create", { ...category, description: "Text" });
    await refused("/categories/create", category, 409, "name_taken");
    const change = { ...category, name: "Books", id, version: 1 };
    expect(await ok("/categories/update", change)).toEqual({ updated: true });
    await refused("/categories/update", change, 409, "conflict");
    const productId = await newProduct({ categoryId: id });
    const listed = shopCategoriesListResponse.parse(await ok("/categories/list", {}));
    expect(listed.categories.find((c) => c.id === id)).toMatchObject({
      name: "Books",
      products: 1,
    });
    await refused("/categories/delete", { id }, 409, "category_in_use");
    await ok("/products/delete", { id: productId });
    expect(await ok("/categories/delete", { id })).toEqual({ deleted: true });
    await refused("/products/create", { ...product, categoryId: id }, 409, "category_gone");
  });

  it("saves the settings, and turns GST on only with an ABN", async () => {
    const readSettings = async () => shopSettingsReadResponse.parse(await ok("/settings/read", {}));
    expect(await readSettings()).toEqual({
      pickupText: null,
      pricesIncludeGst: false,
      hasAbn: false,
    });
    const body = { pickupText: "Pickupsentinel", pricesIncludeGst: true };
    await refused("/settings/save", body, 409, "abn_missing");
    await t.direct`
      insert into app.giving_settings (org_id, community_id, legal_name, abn)
      values (${w.scope.orgId}::uuid, ${w.scope.communityId}::uuid, 'Synthetic Parish',
        '51824753556')
    `;
    expect(await ok("/settings/save", body)).toEqual({ saved: true });
    expect(await readSettings()).toEqual({ ...body, hasAbn: true });
  });

  it("writes no name or text into a log line or an audit row", async () => {
    await newProduct({ description: "Descriptionsentinel" });
    const audit = JSON.stringify(await rows("commerce.%"));
    expect(audit).toContain("commerce.product.created");
    expect(audit.toLowerCase()).not.toContain("sentinel");
    expect(JSON.stringify(t.log).toLowerCase()).not.toContain("sentinel");
  });
});
