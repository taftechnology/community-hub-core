// The catalogue as staff keep it. Every query names the organisation and community.

import { newId, type AppTransaction } from "@community-hub/db";

import { CommerceError } from "../domain/error.js";
import { PRODUCT_LIMIT, type ProductInput } from "../domain/product.js";
import type { ProductStatus } from "../domain/values.js";
import { COMMERCE_AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import { audit } from "./record.js";
import { lockSettings } from "./settings.js";
import { soldCountsIn } from "./sold.js";

export const PRODUCT_PAGE = 25;

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface ProductListRow {
  readonly id: string;
  readonly version: number;
  readonly status: ProductStatus;
  readonly name: string;
  readonly sku: string | null;
  readonly categoryId: string | null;
  readonly categoryName: string | null;
  readonly priceCents: number;
  readonly featured: boolean;
  readonly gstFree: boolean;
  readonly sold: number;
  /** The main picture's file, or null. */
  readonly pictureFileId: string | null;
}

export interface ProductDetail extends ProductInput {
  readonly id: string;
  readonly version: number;
}

export interface ProductPage {
  readonly products: readonly ProductListRow[];
  readonly nextCursor: string | null;
  /** Of every product that is not deleted, whatever the search. */
  readonly cards: { readonly total: number; readonly active: number };
}

const CURSOR_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([0-9a-f-]{36})$/;

function cursorOf(cursor: string | undefined): { at: string; id: string } | null {
  if (cursor === undefined) {
    return null;
  }
  const [, at, id] = CURSOR_RE.exec(cursor) ?? [];
  if (at === undefined || !isUuid(id) || Number.isNaN(Date.parse(at))) {
    throw new CommerceError("invalid_input");
  }
  return { at, id };
}

/** Newest first, 25 to a page. The search is a part of the name or the SKU, whatever the capitals. */
export async function listProductsIn(
  tx: AppTransaction,
  scope: Scope,
  input: {
    readonly search?: string | undefined;
    readonly categoryId?: string | undefined;
    readonly cursor?: string | undefined;
  },
): Promise<ProductPage> {
  const search = (input.search ?? "").trim();
  const pattern = search === "" ? null : `%${search.replace(/[\\%_]/g, "\\$&")}%`;
  const category = input.categoryId ?? null;
  if (category !== null && !isUuid(category)) {
    throw new CommerceError("invalid_input");
  }
  const after = cursorOf(input.cursor);
  const rows = await tx<
    {
      id: string;
      version: number;
      status: ProductStatus;
      name: string;
      sku: string | null;
      category_id: string | null;
      category_name: string | null;
      price_cents: number;
      featured: boolean;
      gst_free: boolean;
      created_at: Date;
      picture_file_id: string | null;
    }[]
  >`
    select p.id::text as id, p.version, p.status, p.name, p.sku, p.category_id::text as category_id,
      c.name as category_name, p.price_cents, p.featured, p.gst_free, p.created_at,
      pic.file_id::text as picture_file_id
    from app.shop_products p
    left join app.shop_categories c
      on c.org_id = p.org_id and c.community_id = p.community_id and c.id = p.category_id
    left join app.shop_product_pictures pic
      on pic.org_id = p.org_id and pic.community_id = p.community_id and pic.product_id = p.id
        and pic.role = 'main'
    where p.org_id = current_setting('app.org_id')::uuid
      and p.community_id = current_setting('app.community_id')::uuid
      and p.deleted_at is null
      ${pattern === null ? tx`` : tx`and (p.name ilike ${pattern} or p.sku ilike ${pattern})`}
      ${category === null ? tx`` : tx`and p.category_id = ${category}::uuid`}
      ${after === null ? tx`` : tx`and (p.created_at, p.id) < (${after.at}::timestamptz, ${after.id}::uuid)`}
    order by p.created_at desc, p.id desc
    limit ${PRODUCT_PAGE + 1}
  `;
  const page = rows.slice(0, PRODUCT_PAGE);
  const sold = await soldCountsIn(
    tx,
    scope,
    page.map((row) => row.id),
  );
  const [cards] = await tx<{ total: number; active: number }[]>`
    select count(*)::int as total, count(*) filter (where status = 'active')::int as active
    from app.shop_products
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
  `;
  const last = page.at(-1);
  return {
    products: page.map((row) => ({
      id: row.id,
      version: row.version,
      status: row.status,
      name: row.name,
      sku: row.sku,
      categoryId: row.category_id,
      categoryName: row.category_name,
      priceCents: row.price_cents,
      featured: row.featured,
      gstFree: row.gst_free,
      sold: sold.get(row.id) ?? 0,
      pictureFileId: row.picture_file_id,
    })),
    nextCursor:
      rows.length > PRODUCT_PAGE && last !== undefined
        ? `${last.created_at.toISOString()}_${last.id}`
        : null,
    cards: { total: cards?.total ?? 0, active: cards?.active ?? 0 },
  };
}

/** One product that is not deleted, or null. */
export async function readProductIn(tx: AppTransaction, id: string): Promise<ProductDetail | null> {
  if (!isUuid(id)) {
    return null;
  }
  const [row] = await tx<
    {
      version: number;
      status: ProductStatus;
      name: string;
      sku: string | null;
      category_id: string | null;
      description: string | null;
      price_cents: number;
      cost_cents: number | null;
      featured: boolean;
      gst_free: boolean;
    }[]
  >`
    select version, status, name, sku, category_id::text as category_id, description, price_cents,
      cost_cents, featured, gst_free
    from app.shop_products
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${id}::uuid and deleted_at is null
  `;
  return row === undefined
    ? null
    : {
        id,
        version: row.version,
        status: row.status,
        name: row.name,
        sku: row.sku,
        categoryId: row.category_id,
        description: row.description,
        priceCents: row.price_cents,
        costCents: row.cost_cents,
        featured: row.featured,
        gstFree: row.gst_free,
      };
}

/** `category_gone` unless the category is one of this community's and not deleted. */
async function liveCategory(tx: AppTransaction, id: string | null): Promise<void> {
  if (id === null) {
    return;
  }
  const rows = !isUuid(id)
    ? []
    : await tx`
        select 1 from app.shop_categories
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${id}::uuid and deleted_at is null
      `;
  if (rows.length === 0) {
    throw new CommerceError("category_gone");
  }
}

/** `sku_taken` when another product that is not deleted has the SKU, whatever the capitals. */
async function freeSku(
  tx: AppTransaction,
  sku: string | null,
  exceptId: string | null,
): Promise<void> {
  if (sku === null) {
    return;
  }
  const taken = await tx`
    select 1 from app.shop_products
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null and lower(sku) = lower(${sku})
      and (${exceptId}::uuid is null or id <> ${exceptId}::uuid)
  `;
  if (taken.length > 0) {
    throw new CommerceError("sku_taken");
  }
}

export async function createProductIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly fields: ProductInput },
): Promise<{ id: string }> {
  await lockSettings(tx);
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n from app.shop_products
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
  `;
  if ((count?.n ?? 0) >= PRODUCT_LIMIT) {
    throw new CommerceError("limit_reached");
  }
  const { fields } = input;
  await liveCategory(tx, fields.categoryId);
  await freeSku(tx, fields.sku, null);
  const id = newId();
  await tx`
    insert into app.shop_products
      (org_id, community_id, id, version, status, name, sku, category_id, description, price_cents,
       cost_cents, featured, gst_free, created_by, created_at, updated_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, 1, ${fields.status}, ${fields.name}, ${fields.sku}, ${fields.categoryId},
      ${fields.description}, ${fields.priceCents}, ${fields.costCents}, ${fields.featured},
      ${fields.gstFree}, ${input.actorUserId}::uuid, ${input.now}, ${input.now})
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.productCreated, [id]);
  return { id };
}

/** Saves over the version the caller read. Orders keep what they were made with. */
export async function updateProductIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly id: string;
    readonly version: number;
    readonly fields: ProductInput;
  },
): Promise<void> {
  await lockSettings(tx);
  const current = await readProductIn(tx, input.id);
  if (current === null) {
    throw new CommerceError("not_found");
  }
  if (current.version !== input.version) {
    throw new CommerceError("conflict");
  }
  const { fields } = input;
  await liveCategory(tx, fields.categoryId);
  await freeSku(tx, fields.sku, input.id);
  await tx`
    update app.shop_products
    set version = version + 1, status = ${fields.status}, name = ${fields.name},
      sku = ${fields.sku}, category_id = ${fields.categoryId}, description = ${fields.description},
      price_cents = ${fields.priceCents}, cost_cents = ${fields.costCents},
      featured = ${fields.featured}, gst_free = ${fields.gstFree}, updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.productUpdated, [input.id]);
}

/** The row stays, since order lines point at it: the product is only marked deleted. */
export async function deleteProductIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
): Promise<void> {
  await lockSettings(tx);
  const rows = !isUuid(input.id)
    ? []
    : await tx`
        update app.shop_products
        set version = version + 1, deleted_at = ${input.now}, updated_at = ${input.now}
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${input.id}::uuid and deleted_at is null
        returning id
      `;
  if (rows.length === 0) {
    throw new CommerceError("not_found");
  }
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.productDeleted, [input.id]);
}
