import { blindIndexColumn, encryptedColumn, labelOf } from "@community-hub/db";
import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, PgDialect, pgSchema, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import {
  CATEGORY_COLOURS,
  ORDER_EMAIL_KINDS,
  ORDER_STATES,
  ORDER_STATUSES,
  PICTURE_ROLES,
  PRODUCT_STATUSES,
  SEND_STATUSES,
} from "../domain/values.js";
import commerceModule from "../module.manifest.js";
import { commerceTables } from "./schema.js";

function tables() {
  const app = pgSchema("app");
  const persons = app.table("persons", { orgId: uuid("org_id"), id: uuid("id") });
  const files = app.table("files", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  const payments = app.table("payments", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  return commerceTables(app, { persons, files, payments, encryptedColumn, blindIndexColumn });
}

// The classification of every column, restated here from the spec's Data section so a change to
// the manifest alone fails this test.
const by = (table: string, cls: string, columns: string) =>
  columns.split(" ").map((column) => [`${table}.${column}`, cls] as const);

const CLASSES: Record<string, string> = Object.fromEntries([
  ...by("shop_categories", "internal", "org_id community_id id version created_by"),
  ...by("shop_categories", "internal", "created_at updated_at deleted_at"),
  ...by("shop_categories", "public", "name description colour"),
  ...by("shop_products", "internal", "org_id community_id id version cost_cents created_by"),
  ...by("shop_products", "internal", "created_at updated_at deleted_at"),
  ...by("shop_products", "public", "name sku description price_cents category_id featured"),
  ...by("shop_products", "public", "gst_free status"),
  ...by("shop_product_pictures", "internal", "org_id community_id id product_id role position"),
  ...by("shop_product_pictures", "internal", "file_id public_object_key created_at"),
  ...by("shop_product_pictures", "internal", "no_children_confirmed_at"),
  ...by("shop_product_pictures", "internal", "no_children_confirmed_by_user_id"),
  ...by("shop_product_pictures", "public", "alt"),
  ...by("shop_settings", "internal", "org_id community_id next_number prices_include_gst"),
  ...by("shop_settings", "public", "pickup_text"),
  ...by("shop_orders", "internal", "org_id community_id id version state status number"),
  ...by("shop_orders", "internal", "total_cents gst_cents gst_included item_count payment_id"),
  ...by("shop_orders", "internal", "person_id receipt_status receipt_attempts receipt_next_at"),
  ...by("shop_orders", "internal", "receipt_sent_at email_kind email_status email_attempts"),
  ...by("shop_orders", "internal", "email_next_at alert_status alert_attempts alert_next_at"),
  ...by("shop_orders", "internal", "created_at paid_at finished_at updated_at deleted_at"),
  ...by("shop_orders", "confidential", "name phone note"),
  ...by("shop_orders", "confidential-blind", "email email_bidx"),
  ...by("shop_order_items", "internal", "org_id community_id id order_id position product_id"),
  ...by("shop_order_items", "internal", "name sku price_cents quantity gst_free"),
  ...by("shop_order_changes", "internal", "org_id community_id id order_id status changed_by"),
  ...by("shop_order_changes", "internal", "changed_at email_requested"),
  ...by("shop_order_alerts", "internal", "org_id community_id user_id created_at"),
]);

describe("commerce schema", () => {
  it("has org_id and community_id on each of the eight tables", () => {
    const all = Object.values(tables());
    expect(all).toHaveLength(8);
    for (const table of all) {
      const columns = Object.values(getTableColumns(table)).map((c) => c.name);
      expect(columns).toContain("org_id");
      expect(columns).toContain("community_id");
    }
  });

  it("classifies exactly the declared columns, as the spec's Data section says", () => {
    const declared = Object.values(tables()).flatMap((table) =>
      Object.values(getTableColumns(table)).map((c) => `${getTableName(table)}.${c.name}`),
    );
    expect(Object.keys(commerceModule.dataClasses ?? {}).sort()).toEqual(declared.sort());
    expect(commerceModule.dataClasses).toEqual(CLASSES);
  });

  it("keeps a buyer's details encrypted under their own labels, with one blind index", () => {
    const { shopOrders } = tables();
    for (const [column, name] of [
      [shopOrders.name, "name"],
      [shopOrders.email, "email"],
      [shopOrders.phone, "phone"],
      [shopOrders.note, "note"],
    ] as const) {
      expect(column.getSQLType(), name).toBe("bytea");
      expect(labelOf(column)).toBe(`commerce.shop_orders.${name}`);
    }
    expect(shopOrders.emailBidx.getSQLType()).toBe("bytea");
    expect(
      Object.values(getTableColumns(shopOrders))
        .map((c) => c.name)
        .filter((name) => name.endsWith("bidx")),
    ).toEqual(["email_bidx"]);
  });

  it("writes the same fixed lists into its database checks as the domain holds", () => {
    const dialect = new PgDialect();
    const all = tables();
    const listed = (table: (typeof all)[keyof typeof all], name: string) => {
      const found = getTableConfig(table).checks.find((c) => c.name === name);
      expect(found, name).toBeDefined();
      const text = dialect.sqlToQuery(found!.value).sql;
      return [...text.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    };
    expect(listed(all.shopCategories, "shop_categories_colour")).toEqual([...CATEGORY_COLOURS]);
    expect(listed(all.shopProducts, "shop_products_status")).toEqual([...PRODUCT_STATUSES]);
    expect(listed(all.shopProductPictures, "shop_product_pictures_role")).toEqual([
      ...PICTURE_ROLES,
    ]);
    expect(listed(all.shopOrders, "shop_orders_state")).toEqual([...ORDER_STATES]);
    expect(listed(all.shopOrders, "shop_orders_status")).toEqual([...ORDER_STATUSES]);
    expect(listed(all.shopOrderChanges, "shop_order_changes_status")).toEqual([...ORDER_STATUSES]);
    expect(listed(all.shopOrders, "shop_orders_email_kind")).toEqual([...ORDER_EMAIL_KINDS]);
    for (const check of ["receipt_status", "email_status", "alert_status"]) {
      expect(listed(all.shopOrders, `shop_orders_${check}`), check).toEqual([...SEND_STATUSES]);
    }
  });

  it("declares the module's feature and permission", () => {
    expect(commerceModule.features).toEqual(["module.commerce"]);
    expect(commerceModule.permissions).toEqual(["commerce.manage"]);
  });
});
