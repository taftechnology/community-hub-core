import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createFilesService, uploadKey, type FilePurpose } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";

import { CommerceError } from "../domain/error.js";
import type { PicturesInput } from "../domain/pictures.js";
import { parseProduct, type RawProductInput } from "../domain/product.js";
import {
  connect,
  inScope,
  inScopeWithoutRls,
  makeScope,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { loadPicturesIn } from "./pictures.js";
import { createShopCatalogue } from "./product-saves.js";

// Synthetic data only.
const NOW = new Date("2027-03-10T01:00:00Z");
const ACTOR = randomUUID();
const editor = { userId: ACTOR, permissions: ["commerce.manage"] };

let direct: Direct;
let app: AppSql;
let owner: AppSql;
let scope: Scope;
let store: FakeObjectStore;
let files: ReturnType<typeof createFilesService>;
let catalogue: ReturnType<typeof createShopCatalogue>;
let logs: unknown[];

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

beforeEach(async () => {
  scope = await makeScope(direct);
  store = new FakeObjectStore();
  logs = [];
  files = createFilesService({
    sql: app,
    store,
    cdn: new FakePublicFileCdn(),
    now: () => NOW,
  });
  catalogue = inRequests(createShopCatalogue(app, { files, log: (event) => logs.push(event) }));
});

/** Every save writes an audit row, which needs a request, as a route gives it. */
function inRequests(
  real: ReturnType<typeof createShopCatalogue>,
): ReturnType<typeof createShopCatalogue> {
  const within =
    <A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
    (...args: A) =>
      withRequest({ requestId: newId() }, () => work(...args));
  return {
    list: within(real.list),
    read: within(real.read),
    create: within(real.create),
    update: within(real.update),
    remove: within(real.remove),
  };
}

/** An uploaded and checked picture, as the admin leaves it before a save. */
async function picture(at = scope, purpose: FilePurpose = "product_picture"): Promise<string> {
  const bytes = jpeg();
  const by =
    purpose === "product_picture" ? editor : { userId: ACTOR, permissions: ["events.manage"] };
  const created = await files.createUpload(at, by, {
    purpose,
    contentType: "image/jpeg",
    size: bytes.length,
  });
  store.put(uploadKey(at, created.uploadId), bytes);
  return files.completeUpload(at, by, created.uploadId);
}

const fields = (over: Partial<RawProductInput> = {}) =>
  parseProduct({
    name: `Product ${newId()}`,
    priceCents: 1500,
    featured: false,
    gstFree: false,
    status: "active",
    ...over,
  });

const create = (pictures: PicturesInput, over: Partial<RawProductInput> = {}, by = catalogue) =>
  by.create(scope, { actorUserId: ACTOR, now: NOW, fields: fields(over), pictures });
const update = (
  id: string,
  version: number,
  pictures: PicturesInput,
  over: Partial<RawProductInput> = {},
) =>
  catalogue.update(scope, {
    actorUserId: ACTOR,
    now: NOW,
    id,
    version,
    fields: fields(over),
    pictures,
  });
const remove = (id: string) => catalogue.remove(scope, { actorUserId: ACTOR, now: NOW, id });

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

const publicKeys = () => [...store.publicObjects.keys()].sort();
const rowsOf = async (id: string) => inScope(app, scope, (tx) => loadPicturesIn(tx, id));
const products = async () =>
  (await direct`select 1 from app.shop_products where community_id = ${scope.communityId}`).length;

/** An active product with a confirmed main picture and one more. */
async function shown() {
  const main = await picture();
  const extra = await picture();
  const { id } = await create({
    main: { fileId: main, alt: "A candle" },
    gallery: [{ fileId: extra }],
    noChildrenConfirmed: true,
  });
  return { id, main, extra };
}

describe("a product's pictures", () => {
  it("makes no public copy and saves nothing without the confirmation", async () => {
    const main = { fileId: await picture() };
    expect(await codeOf(create({ main }))).toBe("confirm_no_children");
    expect(await codeOf(create({ main }, { status: "sold_out" }))).toBe("confirm_no_children");
    expect(store.callsOf("putPublicCopy")).toHaveLength(0);
    expect(await products()).toBe(0);

    const { id } = await create({ main }, { status: "draft" });
    expect(publicKeys()).toEqual([]);
    expect(await codeOf(update(id, 1, {}))).toBe("confirm_no_children");
    expect(await codeOf(update(id, 1, {}, { status: "sold_out" }))).toBe("confirm_no_children");
    expect(publicKeys()).toEqual([]);
    // The database says the same.
    await expect(
      direct`update app.shop_product_pictures set public_object_key = 'public/x.jpg'
        where community_id = ${scope.communityId}`,
    ).rejects.toThrow("shop_product_pictures_public_needs_confirmation");
  });

  it("copies them in the save of a shown product, with who confirmed", async () => {
    const { id } = await shown();
    const rows = await rowsOf(id);
    expect(rows.map((r) => [r.role, r.confirmedBy, r.publicObjectKey === null])).toEqual([
      ["main", ACTOR, false],
      ["gallery", ACTOR, false],
    ]);
    expect(publicKeys()).toEqual(rows.map((r) => r.publicObjectKey).sort());
    const read = await catalogue.read(scope, id);
    expect(read?.main).toMatchObject({ alt: "A candle", confirmed: true });
    expect(read?.main?.url).toContain("https://");
    expect(read?.gallery).toHaveLength(1);
    const listed = await catalogue.list(scope, {});
    expect(listed.products[0]?.pictureUrl).toContain("https://");

    // Sold out keeps them, and words and order ask nothing.
    await update(id, 1, {}, { status: "sold_out" });
    expect(publicKeys()).toHaveLength(2);
    expect(store.callsOf("putPublicCopy")).toHaveLength(2);
  });

  it("takes the copies away for Draft and Inactive, and asks again", async () => {
    for (const status of ["draft", "inactive"]) {
      const { id } = await shown();
      await update(id, 1, {}, { status });
      expect(publicKeys(), status).toEqual([]);
      expect((await rowsOf(id)).map((r) => [r.publicObjectKey, r.confirmedAt])).toEqual([
        [null, null],
        [null, null],
      ]);
      expect(await codeOf(update(id, 2, {}))).toBe("confirm_no_children");
      await update(id, 2, { noChildrenConfirmed: true });
      expect(publicKeys()).toHaveLength(2);
      await remove(id);
    }
  });

  it("takes the copies and the files away on Delete", async () => {
    const { id, main, extra } = await shown();
    await remove(id);
    expect(publicKeys()).toEqual([]);
    expect(await rowsOf(id)).toEqual([]);
    const left = await direct`
      select 1 from app.files where id = any(${[main, extra]}::uuid[]) and status <> 'discarded'
    `;
    expect(left).toHaveLength(0);
    expect([...store.objects.keys()].filter((key) => key.includes(main))).toEqual([]);
  });

  it("asks again for a new picture, and removes the one it replaces", async () => {
    const { id, extra } = await shown();
    const before = publicKeys();
    const next = { main: { fileId: await picture() } };
    expect(await codeOf(update(id, 1, next))).toBe("confirm_no_children");
    expect(publicKeys()).toEqual(before);
    await update(id, 1, { ...next, noChildrenConfirmed: true });
    const rows = await rowsOf(id);
    expect(rows.map((r) => r.fileId)).toEqual([next.main.fileId, extra]);
    expect(publicKeys()).toEqual(rows.map((r) => r.publicObjectKey).sort());
    expect(publicKeys()).not.toEqual(before);
  });

  it("saves nothing when a copy can't be made, and removes the copies already made", async () => {
    const first = await picture();
    const second = await picture();
    // The first copy is made and the second fails. The fake's hook runs once, so it sets itself
    // again.
    let copies = 0;
    const failSecond = () => {
      copies += 1;
      if (copies === 2) {
        store.failOn.add("putPublicCopy");
      } else {
        queueMicrotask(() => store.before.set("putPublicCopy", failSecond));
      }
    };
    store.before.set("putPublicCopy", failSecond);
    const pictures = {
      main: { fileId: first },
      gallery: [{ fileId: second }],
      noChildrenConfirmed: true,
    };
    expect(await codeOf(create(pictures))).toBe("pictures_failed");
    expect(await products()).toBe(0);
    expect(store.callsOf("putPublicCopy")).toHaveLength(2);
    expect(publicKeys()).toEqual([]);

    store.failOn.clear();
    store.before.clear();
    const { id } = await create({}, { name: "Before" });
    store.failOn.add("putPublicCopy");
    expect(await codeOf(update(id, 1, pictures, { name: "After" }))).toBe("pictures_failed");
    expect((await catalogue.read(scope, id))?.name).toBe("Before");
  });

  it("removes the copies made for a save the database refuses, and copies nothing for a stale one", async () => {
    await create({}, { sku: "TAKEN" });
    const pictures = { main: { fileId: await picture() }, noChildrenConfirmed: true };
    expect(await codeOf(create(pictures, { sku: "taken" }))).toBe("sku_taken");
    expect(publicKeys()).toEqual([]);
    const { id } = await create({});
    await update(id, 1, {});
    const made = store.callsOf("putPublicCopy").length;
    expect(await codeOf(update(id, 1, pictures))).toBe("conflict");
    expect(store.callsOf("putPublicCopy")).toHaveLength(made);
  });

  it("refuses a file of another purpose, another community or another product", async () => {
    const { main } = await shown();
    const elsewhere = await makeScope(direct);
    const theirs = await picture(elsewhere);
    const event = await picture(scope, "event_picture");
    for (const fileId of [main, theirs, event, newId()]) {
      const work = create({ main: { fileId }, noChildrenConfirmed: true });
      expect(await codeOf(work)).toBe("picture_invalid");
    }
    expect(await products()).toBe(1);
    expect(publicKeys()).toHaveLength(2);
  });

  it("saves a product without pictures where there is no file store, and refuses one with", async () => {
    const without = inRequests(
      createShopCatalogue(app, { files: undefined, log: () => undefined }),
    );
    expect(await codeOf(create({}, {}, without))).toBe("done");
    const main = { fileId: await picture() };
    expect(await codeOf(create({ main }, {}, without))).toBe("pictures_failed");
  });

  it("reads no other community's pictures, also where row-level security does not apply", async () => {
    const { id } = await shown();
    const other = await makeScope(direct, scope.orgId);
    expect(await inScopeWithoutRls(owner, other, (tx) => loadPicturesIn(tx, id))).toEqual([]);
    expect(await inScopeWithoutRls(owner, scope, (tx) => loadPicturesIn(tx, id))).toHaveLength(2);
  });
});
