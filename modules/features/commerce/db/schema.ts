// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package, so the column constructors come in as arguments. A buyer's details
// use the encrypted column types.
// The fixed lists are written out in the checks here and in domain/values.ts; db/schema.test.ts
// keeps them equal.
import type { blindIndexColumn, encryptedColumn } from "@community-hub/db";
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type PgColumn,
  type PgSchema,
} from "drizzle-orm/pg-core";

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

function communityIsolation(t: { orgId: PgColumn; communityId: PgColumn }) {
  return pgPolicy("community_isolation", {
    for: "all",
    using: communityPredicate(t.orgId, t.communityId),
    withCheck: communityPredicate(t.orgId, t.communityId),
  });
}

export interface CommerceSchemaRefs {
  readonly persons: {
    readonly orgId: PgColumn;
    readonly id: PgColumn;
  };
  readonly files: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
  readonly payments: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
  readonly encryptedColumn: typeof encryptedColumn;
  readonly blindIndexColumn: typeof blindIndexColumn;
}

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

// All amounts are integer cents in AUD. A product is A$1 to A$10,000 (100 to 1000000 cents). An
// order's total is bounded as the ledger is, so that the amount taken on a held payment fits.
export function commerceTables(app: PgSchema, refs: CommerceSchemaRefs) {
  const shopCategories = app
    .table(
      "shop_categories",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        version: integer("version").notNull(),
        name: text("name").notNull(),
        description: text("description"),
        colour: text("colour").notNull().default("blue"),
        createdBy: uuid("created_by").notNull(),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
        deletedAt: tz("deleted_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of a product's composite foreign key.
        unique("shop_categories_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        // Whatever the capitals; a deleted category's name is free again.
        uniqueIndex("shop_categories_name_unique")
          .on(t.orgId, t.communityId, sql`lower(${t.name})`)
          .where(sql`${t.deletedAt} is null`),
        check("shop_categories_version", sql`${t.version} >= 1`),
        check("shop_categories_name_len", sql`char_length(${t.name}) between 1 and 60`),
        check(
          "shop_categories_description_len",
          sql`char_length(${t.description}) between 1 and 200`,
        ),
        check(
          "shop_categories_colour",
          sql`${t.colour} in ('blue', 'green', 'orange', 'violet', 'pink', 'fuchsia', 'teal', 'amber', 'rose', 'cyan')`,
        ),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const shopProducts = app
    .table(
      "shop_products",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        version: integer("version").notNull(),
        status: text("status").notNull(),
        name: text("name").notNull(),
        sku: text("sku"),
        categoryId: uuid("category_id"),
        description: text("description"),
        priceCents: integer("price_cents").notNull(),
        // Staff only: no public route reads it.
        costCents: integer("cost_cents"),
        featured: boolean("featured").notNull().default(false),
        gstFree: boolean("gst_free").notNull().default(false),
        createdBy: uuid("created_by").notNull(),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
        deletedAt: tz("deleted_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("shop_products_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        uniqueIndex("shop_products_sku_unique")
          .on(t.orgId, t.communityId, sql`lower(${t.sku})`)
          .where(sql`${t.sku} is not null and ${t.deletedAt} is null`),
        foreignKey({
          columns: [t.orgId, t.communityId, t.categoryId],
          foreignColumns: [shopCategories.orgId, shopCategories.communityId, shopCategories.id],
          name: "shop_products_category_fk",
        }).onDelete("restrict"),
        index("shop_products_category_idx").on(t.orgId, t.communityId, t.categoryId),
        index("shop_products_newest_idx").on(
          t.orgId,
          t.communityId,
          t.createdAt.desc(),
          t.id.desc(),
        ),
        check("shop_products_version", sql`${t.version} >= 1`),
        check(
          "shop_products_status",
          sql`${t.status} in ('draft', 'active', 'sold_out', 'inactive')`,
        ),
        check("shop_products_name_len", sql`char_length(${t.name}) between 1 and 100`),
        check("shop_products_sku_len", sql`char_length(${t.sku}) between 1 and 40`),
        check(
          "shop_products_description_len",
          sql`char_length(${t.description}) between 1 and 2000`,
        ),
        check("shop_products_price", sql`${t.priceCents} between 100 and 1000000`),
        check("shop_products_cost", sql`${t.costCents} between 0 and 1000000`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const shopProductPictures = app
    .table(
      "shop_product_pictures",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        productId: uuid("product_id").notNull(),
        role: text("role").notNull(),
        position: integer("position").notNull(),
        fileId: uuid("file_id").notNull(),
        alt: text("alt"),
        publicObjectKey: text("public_object_key"),
        noChildrenConfirmedAt: tz("no_children_confirmed_at"),
        noChildrenConfirmedByUserId: uuid("no_children_confirmed_by_user_id"),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("shop_product_pictures_file_id_unique").on(t.fileId),
        uniqueIndex("shop_product_pictures_one_main")
          .on(t.orgId, t.productId)
          .where(sql`${t.role} = 'main'`),
        index("shop_product_pictures_product_idx").on(t.orgId, t.communityId, t.productId),
        foreignKey({
          columns: [t.orgId, t.communityId, t.productId],
          foreignColumns: [shopProducts.orgId, shopProducts.communityId, shopProducts.id],
          name: "shop_product_pictures_product_fk",
        }).onDelete("cascade"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.fileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "shop_product_pictures_file_fk",
        }).onDelete("restrict"),
        check("shop_product_pictures_role", sql`${t.role} in ('main', 'gallery')`),
        check("shop_product_pictures_position", sql`${t.position} between 0 and 11`),
        check("shop_product_pictures_alt_len", sql`char_length(${t.alt}) between 1 and 200`),
        check(
          "shop_product_pictures_confirmation_pair",
          sql`(${t.noChildrenConfirmedAt} is null) = (${t.noChildrenConfirmedByUserId} is null)`,
        ),
        // No public copy of a picture nobody confirmed shows no child.
        check(
          "shop_product_pictures_public_needs_confirmation",
          sql`${t.publicObjectKey} is null or ${t.noChildrenConfirmedAt} is not null`,
        ),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const shopSettings = app
    .table(
      "shop_settings",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        // Locked while an order number is taken.
        nextNumber: integer("next_number").notNull().default(1),
        pickupText: text("pickup_text"),
        pricesIncludeGst: boolean("prices_include_gst").notNull().default(false),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.communityId] }),
        check("shop_settings_next_number", sql`${t.nextNumber} >= 1`),
        check("shop_settings_pickup_text_len", sql`char_length(${t.pickupText}) between 1 and 500`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const shopOrders = app
    .table(
      "shop_orders",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        version: integer("version").notNull(),
        state: text("state").notNull(),
        status: text("status").notNull().default("new"),
        // Given when the order is paid, from app.shop_settings.next_number.
        number: integer("number"),
        totalCents: integer("total_cents").notNull(),
        gstCents: integer("gst_cents").notNull(),
        gstIncluded: boolean("gst_included").notNull(),
        itemCount: integer("item_count").notNull(),
        paymentId: uuid("payment_id"),
        personId: uuid("person_id"),
        // Sealed under the community key. Never filtered, sorted or aggregated by value (rule 3):
        // the search is by the email's blind index. Name, email and index are null together, in
        // what is left of an order erased unpaid.
        name: refs.encryptedColumn("name", { label: "commerce.shop_orders.name" }),
        email: refs.encryptedColumn("email", { label: "commerce.shop_orders.email" }),
        emailBidx: refs.blindIndexColumn("email_bidx", {
          purpose: "commerce.shop_orders.email",
        }),
        phone: refs.encryptedColumn("phone", { label: "commerce.shop_orders.phone" }),
        note: refs.encryptedColumn("note", { label: "commerce.shop_orders.note" }),
        receiptStatus: text("receipt_status"),
        receiptAttempts: integer("receipt_attempts").notNull().default(0),
        receiptNextAt: tz("receipt_next_at"),
        receiptSentAt: tz("receipt_sent_at"),
        // The status email to the buyer that waits, was sent or failed.
        emailKind: text("email_kind"),
        emailStatus: text("email_status"),
        emailAttempts: integer("email_attempts").notNull().default(0),
        emailNextAt: tz("email_next_at"),
        // The "new order" email to staff.
        alertStatus: text("alert_status"),
        alertAttempts: integer("alert_attempts").notNull().default(0),
        alertNextAt: tz("alert_next_at"),
        createdAt: tz("created_at").notNull(),
        paidAt: tz("paid_at"),
        // When the order became Completed or Cancelled.
        finishedAt: tz("finished_at"),
        updatedAt: tz("updated_at").notNull(),
        deletedAt: tz("deleted_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of a line's and a change's composite foreign key.
        unique("shop_orders_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        uniqueIndex("shop_orders_number_unique")
          .on(t.orgId, t.communityId, t.number)
          .where(sql`${t.number} is not null`),
        uniqueIndex("shop_orders_payment_unique")
          .on(t.orgId, t.communityId, t.paymentId)
          .where(sql`${t.paymentId} is not null`),
        foreignKey({
          columns: [t.orgId, t.communityId, t.paymentId],
          foreignColumns: [refs.payments.orgId, refs.payments.communityId, refs.payments.id],
          name: "shop_orders_payment_fk",
        }).onDelete("restrict"),
        // The migration says ON DELETE SET NULL (person_id), which Drizzle cannot express: only
        // that column is cleared, never the scope. The key does not name the community: the
        // trigger shop_orders_visible_adult does.
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [refs.persons.orgId, refs.persons.id],
          name: "shop_orders_person_fk",
        }).onDelete("set null"),
        index("shop_orders_person_idx")
          .on(t.orgId, t.communityId, t.personId)
          .where(sql`${t.personId} is not null`),
        index("shop_orders_email_idx").on(t.orgId, t.communityId, t.emailBidx),
        index("shop_orders_newest_idx").on(t.orgId, t.communityId, t.paidAt.desc(), t.id.desc()),
        check("shop_orders_version", sql`${t.version} >= 1`),
        check("shop_orders_state", sql`${t.state} in ('waiting', 'attention', 'placed')`),
        check("shop_orders_status", sql`${t.status} in ('new', 'ready', 'completed', 'cancelled')`),
        // Staff move only an order that is placed.
        check("shop_orders_status_placed", sql`${t.state} = 'placed' or ${t.status} = 'new'`),
        // A contact is linked only once the order is paid.
        check("shop_orders_person_paid", sql`${t.personId} is null or ${t.state} <> 'waiting'`),
        check("shop_orders_number", sql`${t.number} >= 1`),
        // An unpaid order has no number and no payment day.
        check("shop_orders_number_paid", sql`(${t.number} is null) = (${t.state} = 'waiting')`),
        check("shop_orders_paid_at", sql`(${t.paidAt} is null) = (${t.state} = 'waiting')`),
        check("shop_orders_total", sql`${t.totalCents} between 100 and 10000000`),
        check(
          "shop_orders_gst",
          sql`${t.gstCents} between 0 and ${t.totalCents} and (${t.gstIncluded} or ${t.gstCents} = 0)`,
        ),
        check("shop_orders_item_count", sql`${t.itemCount} between 1 and 1980`),
        check(
          "shop_orders_buyer",
          sql`(${t.name} is null) = (${t.email} is null) and (${t.email} is null) = (${t.emailBidx} is null) and (${t.name} is not null or (${t.phone} is null and ${t.note} is null))`,
        ),
        check(
          "shop_orders_deleted_erased",
          sql`${t.deletedAt} is null or (${t.phone} is null and ${t.note} is null)`,
        ),
        check(
          "shop_orders_receipt_status",
          sql`${t.receiptStatus} in ('pending', 'sent', 'failed')`,
        ),
        check(
          "shop_orders_receipt_sent_at",
          sql`(${t.receiptStatus} is not distinct from 'sent') = (${t.receiptSentAt} is not null)`,
        ),
        check("shop_orders_receipt_attempts", sql`${t.receiptAttempts} >= 0`),
        check("shop_orders_email_kind", sql`${t.emailKind} in ('ready', 'completed', 'cancelled')`),
        check("shop_orders_email_status", sql`${t.emailStatus} in ('pending', 'sent', 'failed')`),
        check("shop_orders_email_pair", sql`(${t.emailKind} is null) = (${t.emailStatus} is null)`),
        check("shop_orders_email_attempts", sql`${t.emailAttempts} >= 0`),
        check("shop_orders_alert_status", sql`${t.alertStatus} in ('pending', 'sent', 'failed')`),
        check("shop_orders_alert_attempts", sql`${t.alertAttempts} >= 0`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  // What was bought, as it was then. A line outlives its product.
  const shopOrderItems = app
    .table(
      "shop_order_items",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        orderId: uuid("order_id").notNull(),
        position: integer("position").notNull(),
        productId: uuid("product_id"),
        name: text("name").notNull(),
        sku: text("sku"),
        priceCents: integer("price_cents").notNull(),
        quantity: integer("quantity").notNull(),
        gstFree: boolean("gst_free").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("shop_order_items_position_unique").on(
          t.orgId,
          t.communityId,
          t.orderId,
          t.position,
        ),
        foreignKey({
          columns: [t.orgId, t.communityId, t.orderId],
          foreignColumns: [shopOrders.orgId, shopOrders.communityId, shopOrders.id],
          name: "shop_order_items_order_fk",
        }).onDelete("restrict"),
        // The migration says ON DELETE SET NULL (product_id).
        foreignKey({
          columns: [t.orgId, t.communityId, t.productId],
          foreignColumns: [shopProducts.orgId, shopProducts.communityId, shopProducts.id],
          name: "shop_order_items_product_fk",
        }).onDelete("set null"),
        index("shop_order_items_product_idx").on(t.orgId, t.communityId, t.productId),
        check("shop_order_items_position", sql`${t.position} between 0 and 19`),
        check("shop_order_items_name_len", sql`char_length(${t.name}) between 1 and 100`),
        check("shop_order_items_sku_len", sql`char_length(${t.sku}) between 1 and 40`),
        check("shop_order_items_price", sql`${t.priceCents} between 100 and 1000000`),
        check("shop_order_items_quantity", sql`${t.quantity} between 1 and 99`),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  const shopOrderChanges = app
    .table(
      "shop_order_changes",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        orderId: uuid("order_id").notNull(),
        status: text("status").notNull(),
        // Null when the payment made the change, not a person.
        changedBy: uuid("changed_by"),
        changedAt: tz("changed_at").notNull(),
        emailRequested: boolean("email_requested").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.orderId],
          foreignColumns: [shopOrders.orgId, shopOrders.communityId, shopOrders.id],
          name: "shop_order_changes_order_fk",
        }).onDelete("restrict"),
        index("shop_order_changes_order_idx").on(t.orgId, t.communityId, t.orderId, t.changedAt),
        check(
          "shop_order_changes_status",
          sql`${t.status} in ('new', 'ready', 'completed', 'cancelled')`,
        ),
        communityIsolation(t),
      ],
    )
    .enableRLS();

  // A row for each staff member who wants an email about new orders.
  const shopOrderAlerts = app
    .table(
      "shop_order_alerts",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        userId: uuid("user_id").notNull(),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [primaryKey({ columns: [t.orgId, t.communityId, t.userId] }), communityIsolation(t)],
    )
    .enableRLS();

  return {
    shopCategories,
    shopProducts,
    shopProductPictures,
    shopSettings,
    shopOrders,
    shopOrderItems,
    shopOrderChanges,
    shopOrderAlerts,
  };
}
