import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

function loadRuntime(): { directUrl: string } {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as {
    directUrl: string;
  };
}

async function asApp<T>(sql: Sql, scope: Scope | null, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    if (scope !== null) {
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    }
    return work(tx);
  })) as T;
}

async function failureOf(work: () => Promise<unknown>) {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  expect(caught, "the statement was expected to be refused").not.toBeNull();
  return caught as { code?: string; constraint_name?: string; message: string };
}

describe("commerce migration 0077", () => {
  let database: FreshDatabase;
  let sql: Sql;
  let numbers = 0;

  async function community(orgId = newId(), id = newId()): Promise<Scope> {
    const t = id.replaceAll("-", "");
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`sh-o-${orgId.replaceAll("-", "").slice(-12)}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${id}, ${orgId}, ${`sh-c-${t}`}, 'au')`;
    return { orgId, communityId: id };
  }

  async function adult(scope: Scope, hidden = false): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Synthetic',
          'Adult')
      `;
      if (hidden) {
        await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${id}`;
      }
    });
    return id;
  }

  async function minor(scope: Scope): Promise<string> {
    const household = newId();
    const keyId = newId();
    const id = newId();
    const sealed = (mark: number) =>
      Buffer.concat([
        Buffer.from([0x01]),
        Buffer.from(keyId.replaceAll("-", ""), "hex"),
        Buffer.alloc(12, mark),
        Buffer.alloc(32, mark),
      ]);
    await asApp(sql, scope, async (tx) => {
      await tx`insert into app.households (id, org_id, community_id) values (${household}, ${scope.orgId}, ${scope.communityId})`;
      await tx`
        insert into app.household_keys (id, org_id, community_id, household_id, wrapped, key_version, parent_key_id)
        values (${keyId}, ${scope.orgId}, ${scope.communityId}, ${household}, ${BLOB}, '1', ${newId()})
      `;
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis,
           given_name_restricted, family_name_restricted)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${household}, 1, true, 'unknown',
          ${sealed(1)}, ${sealed(2)})
      `;
    });
    return id;
  }

  async function file(scope: Scope, purpose = "product_picture", contentType = "image/jpeg") {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.files
          (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key,
           created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${purpose}, ${contentType}, 10,
          'ready', 'etag', ${`k/${id}`}, ${newId()}, now(), now())
      `;
    });
    return id;
  }

  async function payment(scope: Scope, purpose = "order"): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.payments
          (org_id, community_id, id, reference, purpose, purpose_id, amount_cents,
           provider_account_id, status, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${`ref${id.replaceAll("-", "")}`},
          ${purpose}, ${newId()}, 1500, 'acct_synthetic', 'paid', now())
      `;
    });
    return id;
  }

  async function category(scope: Scope, name?: string, deleted = false): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.shop_categories
          (org_id, community_id, id, version, name, created_by, created_at, updated_at, deleted_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, 1,
          ${name ?? `Category ${(numbers += 1)}`}, ${newId()}, now(), now(),
          case when ${deleted} then now() end)
      `;
    });
    return id;
  }

  type Product = Partial<{
    categoryId: string | null;
    sku: string | null;
    price: number;
    cost: number | null;
    status: string;
    name: string;
    deleted: boolean;
  }>;

  async function product(scope: Scope, over: Product = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.shop_products
          (org_id, community_id, id, version, status, name, sku, category_id, price_cents,
           cost_cents, created_by, created_at, updated_at, deleted_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, 1, ${over.status ?? "active"},
          ${over.name ?? "Candle"}, ${over.sku ?? null}, ${over.categoryId ?? null},
          ${over.price ?? 1500}, ${over.cost ?? null}, ${newId()}, now(), now(),
          case when ${over.deleted === true} then now() end)
      `;
    });
    return id;
  }

  type Picture = Partial<{
    role: string;
    position: number;
    publicKey: string | null;
    confirmedAt: boolean;
    confirmedBy: boolean;
    fileId: string;
  }>;

  async function picture(
    scope: Scope,
    productId: string,
    over: Picture = {},
    as: Scope = scope,
  ): Promise<string> {
    const id = newId();
    const fileId = over.fileId ?? (await file(scope));
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.shop_product_pictures
          (org_id, community_id, id, product_id, role, position, file_id, public_object_key,
           no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${productId}, ${over.role ?? "main"},
          ${over.position ?? 0}, ${fileId}, ${over.publicKey ?? null},
          case when ${over.confirmedAt === true} then now() end,
          ${over.confirmedBy === true ? newId() : null}, now())
      `;
    });
    return id;
  }

  type Order = Partial<{
    personId: string | null;
    state: string;
    status: string;
    number: number | null;
    total: number;
    gst: number;
    gstIncluded: boolean;
    items: number;
    paymentId: string | null;
    name: Buffer | null;
    email: Buffer | null;
    bidx: Buffer | null;
    phone: Buffer | null;
  }>;

  async function order(scope: Scope, over: Order = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    const state = over.state ?? "placed";
    const number = over.number === undefined ? (numbers += 1) : over.number;
    const name = over.name === undefined ? BLOB : over.name;
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.shop_orders
          (org_id, community_id, id, version, state, status, number, total_cents, gst_cents,
           gst_included, item_count, payment_id, person_id, name, email, email_bidx, phone,
           created_at, paid_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, 1, ${state}, ${over.status ?? "new"},
          ${number ?? null}, ${over.total ?? 1500}, ${over.gst ?? 0}, ${over.gstIncluded ?? false},
          ${over.items ?? 1}, ${over.paymentId ?? null}, ${over.personId ?? null}, ${name},
          ${over.email === undefined ? name : over.email},
          ${over.bidx === undefined ? name : over.bidx}, ${over.phone ?? null}, now(),
          case when ${state !== "waiting"} then now() end, now())
      `;
    });
    return id;
  }

  async function line(
    scope: Scope,
    orderId: string,
    over: Partial<{
      productId: string | null;
      quantity: number;
      price: number;
      position: number;
    }> = {},
    as: Scope = scope,
  ): Promise<string> {
    const id = newId();
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.shop_order_items
          (org_id, community_id, id, order_id, position, product_id, name, sku, price_cents,
           quantity, gst_free)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${orderId}, ${over.position ?? 0},
          ${over.productId ?? null}, 'Candle', 'C-1', ${over.price ?? 1500}, ${over.quantity ?? 1},
          false)
      `;
    });
    return id;
  }

  async function change(scope: Scope, orderId: string, status = "new", as: Scope = scope) {
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.shop_order_changes
          (org_id, community_id, id, order_id, status, changed_at, email_requested)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${orderId}, ${status}, now(), false)
      `;
    });
  }

  // One row in each of the eight tables.
  async function shop(scope: Scope) {
    const categoryId = await category(scope);
    const productId = await product(scope, { categoryId });
    await picture(scope, productId);
    const orderId = await order(scope, { personId: await adult(scope) });
    await line(scope, orderId, { productId });
    await change(scope, orderId);
    await asApp(sql, scope, async (tx) => {
      await tx`insert into app.shop_settings (org_id, community_id) values (${scope.orgId}, ${scope.communityId})`;
      await tx`insert into app.shop_order_alerts (org_id, community_id, user_id, created_at) values (${scope.orgId}, ${scope.communityId}, ${newId()}, now())`;
    });
    return { categoryId, productId, orderId };
  }

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  const TABLES = [
    "shop_categories",
    "shop_order_alerts",
    "shop_order_changes",
    "shop_order_items",
    "shop_orders",
    "shop_product_pictures",
    "shop_products",
    "shop_settings",
  ];

  describe("tenancy", () => {
    it("has RLS and FORCE RLS on the eight tables, with a definer read for the timer only", async () => {
      const rows = await sql<{ relname: string; rls: boolean; forced: boolean }[]>`
        select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ${sql(TABLES)}
        order by c.relname collate "C"
      `;
      expect([...rows]).toEqual(TABLES.map((relname) => ({ relname, rls: true, forced: true })));
      const policies = await sql<{ tablename: string; policyname: string }[]>`
        select tablename, policyname from pg_policies
        where schemaname = 'app' and tablename in ${sql(TABLES)}
        order by tablename collate "C", policyname collate "C"
      `;
      expect(policies.map((p) => `${p.tablename}.${p.policyname}`)).toEqual(
        TABLES.flatMap((t) =>
          t === "shop_orders"
            ? [`${t}.community_isolation`, `${t}.shop_orders_definer_read`]
            : [`${t}.community_isolation`],
        ),
      );
    });

    it("keeps another community from reading or writing a row", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const other = await community();
      const { productId, orderId } = await shop(first);

      for (const scope of [sibling, other]) {
        await asApp(sql, scope, async (tx) => {
          for (const table of TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
          }
          for (const table of [
            "shop_order_alerts",
            "shop_order_items",
            "shop_orders",
            "shop_product_pictures",
          ]) {
            expect(await tx.unsafe(`delete from app.${table} returning 1`), table).toHaveLength(0);
          }
          expect(await tx`update app.shop_products set version = 2 returning 1`).toHaveLength(0);
          expect(await tx`update app.shop_orders set version = 2 returning 1`).toHaveLength(0);
        });
        for (const write of [
          () => product(first, {}, scope),
          () => order(first, {}, scope),
          () => line(first, orderId, { position: 1 }, scope),
          () => change(first, orderId, "new", scope),
        ]) {
          expect((await failureOf(write)).code).toBe("42501");
        }
        expect(
          (
            await failureOf(() =>
              picture(first, productId, { position: 1, role: "gallery" }, scope),
            )
          ).code,
        ).toBe("42501");
      }
      await asApp(sql, first, async (tx) => {
        for (const table of TABLES) {
          expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(1);
        }
      });
    });

    it("refuses a row naming another community's row", async () => {
      const first = await community();
      const sibling = await community(first.orgId);
      const mine = await shop(first);
      const theirs = await shop(sibling);

      const refused = async (work: () => Promise<unknown>, constraint: string) => {
        expect((await failureOf(work)).constraint_name).toBe(constraint);
      };
      await refused(
        () => product(first, { categoryId: theirs.categoryId }),
        "shop_products_category_fk",
      );
      await refused(
        () => picture(first, theirs.productId, { role: "gallery" }),
        "shop_product_pictures_product_fk",
      );
      const theirFile = await file(sibling);
      await refused(
        () => picture(first, mine.productId, { role: "gallery", fileId: theirFile }),
        "shop_product_pictures_file_fk",
      );
      await refused(() => line(first, theirs.orderId), "shop_order_items_order_fk");
      await refused(
        () => line(first, mine.orderId, { position: 1, productId: theirs.productId }),
        "shop_order_items_product_fk",
      );
      await refused(() => change(first, theirs.orderId), "shop_order_changes_order_fk");
      const theirPayment = await payment(sibling);
      await refused(() => order(first, { paymentId: theirPayment }), "shop_orders_payment_fk");
    });

    it("takes an order's contact only as a visible adult of the same community", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const child = await minor(scope);
      for (const personId of [await adult(sibling), await adult(scope, true), child]) {
        const failure = await failureOf(() => order(scope, { personId }));
        expect(failure.constraint_name, personId).toBe("shop_orders_visible_adult");
      }
      // And not by a later link either.
      const orderId = await order(scope);
      const linked = await failureOf(() =>
        asApp(
          sql,
          scope,
          (tx) => tx`update app.shop_orders set person_id = ${child} where id = ${orderId}`,
        ),
      );
      expect(linked.constraint_name).toBe("shop_orders_visible_adult");
    });

    it("keeps a line, without the product, when the product row goes", async () => {
      const scope = await community();
      const { productId, orderId } = await shop(scope);
      await sql`delete from app.shop_product_pictures where product_id = ${productId}`;
      await sql`delete from app.shop_products where id = ${productId}`;
      const [row] = await sql`
        select org_id, community_id, product_id, name from app.shop_order_items
        where order_id = ${orderId}
      `;
      expect(row).toEqual({
        org_id: scope.orgId,
        community_id: scope.communityId,
        product_id: null,
        name: "Candle",
      });
    });
  });

  describe("the unique keys", () => {
    it("keeps an order number unique in a community only", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      await order(scope, { number: 7 });
      await order(sibling, { number: 7 });
      expect((await failureOf(() => order(scope, { number: 7 }))).constraint_name).toBe(
        "shop_orders_number_unique",
      );
      // An unpaid order holds its number too.
      await order(scope, { state: "waiting", number: 8 });
      expect((await failureOf(() => order(scope, { number: 8 }))).constraint_name).toBe(
        "shop_orders_number_unique",
      );
    });

    it("keeps a SKU and a category name unique, whatever the capitals, among those not deleted", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      await product(scope, { sku: "ab-1" });
      await product(sibling, { sku: "ab-1" });
      await product(scope, { sku: null });
      await product(scope, { sku: null });
      expect((await failureOf(() => product(scope, { sku: "AB-1" }))).constraint_name).toBe(
        "shop_products_sku_unique",
      );
      await product(scope, { sku: "old", deleted: true });
      await product(scope, { sku: "old" });

      await category(scope, "Books");
      await category(sibling, "Books");
      expect((await failureOf(() => category(scope, "BOOKS"))).constraint_name).toBe(
        "shop_categories_name_unique",
      );
      await category(scope, "Cards", true);
      await category(scope, "Cards");
    });

    it("keeps one main picture to a product", async () => {
      const scope = await community();
      const productId = await product(scope);
      await picture(scope, productId);
      expect((await failureOf(() => picture(scope, productId))).constraint_name).toBe(
        "shop_product_pictures_one_main",
      );
    });
  });

  describe("the checks", () => {
    it.each([
      ["a price under A$1", { price: 99 }, "shop_products_price"],
      ["a price over A$10,000", { price: 1_000_001 }, "shop_products_price"],
      ["a cost below nothing", { cost: -1 }, "shop_products_cost"],
      ["an unknown status", { status: "live" }, "shop_products_status"],
      ["an empty name", { name: "" }, "shop_products_name_len"],
      ["a SKU over 40 characters", { sku: "x".repeat(41) }, "shop_products_sku_len"],
    ])("refuses %s on a product", async (_name, over, constraint) => {
      const scope = await community();
      expect((await failureOf(() => product(scope, over))).constraint_name).toBe(constraint);
    });

    it.each([
      ["an unknown state", { state: "paid" }, "shop_orders_state"],
      ["an unknown status", { status: "sent" }, "shop_orders_status"],
      [
        "a status on an unpaid order",
        { state: "waiting", status: "ready" },
        "shop_orders_status_placed",
      ],
      ["a number below one", { number: 0 }, "shop_orders_number"],
      ["a total under A$1", { total: 99 }, "shop_orders_total"],
      ["a total over the ledger's limit", { total: 10_000_001 }, "shop_orders_total"],
      ["GST with no GST price", { gst: 10 }, "shop_orders_gst"],
      ["GST over the total", { gst: 1501, gstIncluded: true }, "shop_orders_gst"],
      ["no items", { items: 0 }, "shop_orders_item_count"],
      ["a name without an email", { email: null, bidx: null }, "shop_orders_buyer"],
      ["an email without its index", { bidx: null }, "shop_orders_buyer"],
      ["a phone on an order that names nobody", { name: null, phone: BLOB }, "shop_orders_buyer"],
    ])("refuses %s on an order", async (_name, over, constraint) => {
      const scope = await community();
      expect((await failureOf(() => order(scope, over))).constraint_name).toBe(constraint);
    });

    it("refuses an order with no number, paid or not", async () => {
      const scope = await community();
      for (const state of ["waiting", "placed"] as const) {
        const failure = await failureOf(() => order(scope, { state, number: null }));
        expect(failure).toMatchObject({ code: "23502", column_name: "number" });
      }
    });

    it("links a contact to an order only once it is paid", async () => {
      const scope = await community();
      const personId = await adult(scope);
      const inserted = await failureOf(() => order(scope, { state: "waiting", personId }));
      expect(inserted.constraint_name).toBe("shop_orders_person_paid");
      const orderId = await order(scope, { state: "waiting" });
      const linked = await failureOf(() =>
        asApp(
          sql,
          scope,
          (tx) => tx`update app.shop_orders set person_id = ${personId} where id = ${orderId}`,
        ),
      );
      expect(linked.constraint_name).toBe("shop_orders_person_paid");
      await order(scope, { state: "attention", personId });
      await order(scope, { state: "placed", personId });
    });

    it("allows the stub of an order that was erased unpaid", async () => {
      await order(await community(), { state: "waiting", name: null });
    });

    it.each([
      ["no items at all", { quantity: 0 }, "shop_order_items_quantity"],
      ["over 99 of one product", { quantity: 100 }, "shop_order_items_quantity"],
      ["a price under A$1", { price: 99 }, "shop_order_items_price"],
      ["a twenty-first line", { position: 20 }, "shop_order_items_position"],
    ])("refuses %s on a line", async (_name, over, constraint) => {
      const scope = await community();
      const orderId = await order(scope);
      expect((await failureOf(() => line(scope, orderId, over))).constraint_name).toBe(constraint);
    });

    it("takes no public copy of a picture without the confirmation", async () => {
      const scope = await community();
      const productId = await product(scope);
      const unconfirmed = await failureOf(() => picture(scope, productId, { publicKey: "p/1" }));
      expect(unconfirmed.constraint_name).toBe("shop_product_pictures_public_needs_confirmation");
      const half = await failureOf(() => picture(scope, productId, { confirmedAt: true }));
      expect(half.constraint_name).toBe("shop_product_pictures_confirmation_pair");
      await picture(scope, productId, { publicKey: "p/1", confirmedAt: true, confirmedBy: true });
      // Nor by taking the confirmation away later.
      const removed = await failureOf(() =>
        asApp(
          sql,
          scope,
          (tx) => tx`
            update app.shop_product_pictures
            set no_children_confirmed_at = null, no_children_confirmed_by_user_id = null
          `,
        ),
      );
      expect(removed.constraint_name).toBe("shop_product_pictures_public_needs_confirmation");
    });
  });

  describe("the grants", () => {
    it("never lets app change a buyer's name or email, or a line or a change", async () => {
      const scope = await community();
      await shop(scope);
      for (const statement of [
        "update app.shop_orders set name = null",
        "update app.shop_orders set email = null",
        "update app.shop_orders set email_bidx = null",
        // A number is given when the order is written, and never changes.
        "update app.shop_orders set number = 99",
        "update app.shop_order_items set quantity = 2",
        "update app.shop_order_changes set status = 'ready'",
        "delete from app.shop_order_changes",
        "delete from app.shop_products",
        "delete from app.shop_categories",
        "delete from app.shop_settings",
      ]) {
        const failure = await failureOf(() => asApp(sql, scope, (tx) => tx.unsafe(statement)));
        expect(failure.code, statement).toBe("42501");
      }
    });
  });

  describe("the widened checks", () => {
    it("accepts the permission, the activity kind, the source, the payment and the picture", async () => {
      const scope = await community();
      const roleId = newId();
      const personId = await adult(scope);
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.custom_roles (org_id, community_id, id, key, name, description)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'shopkeeper', 'Shopkeeper', 'Shop')
        `;
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'commerce.manage')
        `;
        await tx`
          insert into app.person_activity
            (id, org_id, community_id, person_id, actor_user_id, kind, occurred_at)
          values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, ${newId()},
            'order_placed', now())
        `;
        await tx`
          insert into app.persons
            (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name, source)
          values (${newId()}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult',
            'Synthetic', 'Buyer', 'shop')
        `;
      });
      await payment(scope, "order");
      await file(scope);
      const wrong = await failureOf(() => file(scope, "product_picture", "image/png"));
      expect(wrong.constraint_name).toBe("files_purpose_content_type");
    });
  });

  describe("app.due_shop_communities", () => {
    const call = "select * from app.due_shop_communities(10, null)";

    it("refuses a tenant scope and a limit outside 1 to 500", async () => {
      const scope = await community();
      for (const setting of ["app.org_id", "app.community_id"]) {
        const failure = await failureOf(() =>
          asApp(sql, null, async (tx) => {
            await tx`select set_config(${setting}, ${scope.orgId}, true)`;
            await tx.unsafe(call);
          }),
        );
        expect(failure.message).toContain("tenant scope must not be set");
      }
      for (const limit of ["0", "501", "null"]) {
        const failure = await failureOf(() =>
          asApp(sql, null, (tx) =>
            tx.unsafe(`select * from app.due_shop_communities(${limit}, null)`),
          ),
        );
        expect(failure.message, limit).toContain("limit must be between");
      }
    });

    it("is owned by migrator, answers ids only and is granted to app only", async () => {
      const rows = await sql`
        select pg_get_function_result(p.oid) as result, r.rolname as owner, p.prosecdef as definer,
          p.proconfig as config, has_function_privilege('app', p.oid, 'EXECUTE') as app,
          has_function_privilege('public', p.oid, 'EXECUTE') as pub
        from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app' and p.proname = 'due_shop_communities'
      `;
      expect([...rows]).toEqual([
        {
          result: "TABLE(org_id uuid, community_id uuid)",
          owner: "migrator",
          definer: true,
          config: ["search_path=pg_catalog, app"],
          app: true,
          pub: false,
        },
      ]);
    });

    it("lists communities with an email that waits or details due for erasing, by id, in pages", async () => {
      for (const table of ["shop_order_changes", "shop_order_items", "shop_orders"]) {
        await sql.unsafe(`delete from app.${table}`);
      }
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const due: Scope[] = [];
      const made = async (n: number, listed: boolean, set: string, over: Order = {}) => {
        const scope = await community(newId(), id(n));
        const orderId = await order(scope, over);
        await sql.unsafe(`update app.shop_orders set ${set} where id = '${orderId}'`);
        if (listed) due.push(scope);
      };
      const phone = { phone: BLOB };
      await made(1, true, "receipt_status = 'pending'");
      await made(2, true, "email_kind = 'ready', email_status = 'pending'");
      await made(3, true, "alert_status = 'pending'");
      await made(4, true, "created_at = now() - interval '169 hours'", { state: "waiting" });
      await made(5, true, "finished_at = now() - interval '91 days'", phone);
      await made(6, true, "paid_at = now() - interval '366 days'", phone);
      await made(7, false, "created_at = now() - interval '167 hours'", { state: "waiting" });
      await made(8, false, "created_at = now() - interval '169 hours'", {
        state: "waiting",
        name: null,
      });
      await made(9, false, "finished_at = now() - interval '89 days'", phone);
      await made(10, false, "paid_at = now() - interval '364 days'", phone);
      // Nothing left to erase.
      await made(11, false, "paid_at = now() - interval '366 days'");
      await made(12, false, "receipt_status = 'failed'");

      const page = (limit: number, after: string | null) =>
        asApp(sql, null, (tx) => tx`select * from app.due_shop_communities(${limit}, ${after})`);
      const expected = due.map((s) => ({ org_id: s.orgId, community_id: s.communityId }));
      expect([...(await page(500, null))]).toEqual(expected);
      expect([...(await page(2, due[1]!.communityId))]).toEqual(expected.slice(2, 4));
    });
  });
});
