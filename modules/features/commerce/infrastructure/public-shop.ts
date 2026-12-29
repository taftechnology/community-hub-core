// What the parish's website is told about the shop (spec 2026-12-28-commerce, "Buying"). An
// allow-list: every query names the columns it may show, so the cost, the number sold, the SKU and
// a file's id are never read. Only an Active or Sold out product that is not deleted is shown.
// Every query names the organisation and community.

import type { AppTransaction } from "@community-hub/db";

import type { CategoryColour } from "../domain/values.js";
import { isUuid } from "./ids.js";

export interface PublicPicture {
  /** The key of the public copy. */
  readonly key: string;
  readonly alt: string | null;
}

export interface PublicProduct {
  readonly id: string;
  readonly categoryId: string | null;
  readonly name: string;
  readonly description: string | null;
  readonly priceCents: number;
  readonly featured: boolean;
  readonly soldOut: boolean;
  /** The main picture first. */
  readonly pictures: PublicPicture[];
}

export interface PublicCategory {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly colour: CategoryColour;
}

export interface PublicCatalogue {
  readonly products: PublicProduct[];
  /** Only those that a product shown here is in. */
  readonly categories: PublicCategory[];
  readonly pickupText: string | null;
}

/** Newest first. With `productId`, that product alone, and null when the website doesn't show it. */
export async function readPublicShopIn(
  tx: AppTransaction,
  options: { readonly productId?: string | undefined } = {},
): Promise<PublicCatalogue | null> {
  const one = options.productId;
  if (one !== undefined && !isUuid(one)) {
    return null;
  }
  const rows = await tx<
    {
      id: string;
      category_id: string | null;
      name: string;
      description: string | null;
      price_cents: number;
      featured: boolean;
      status: string;
    }[]
  >`
    select id::text as id, category_id::text as category_id, name, description, price_cents,
      featured, status
    from app.shop_products
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null and status in ('active', 'sold_out')
      ${one === undefined ? tx`` : tx`and id = ${one}::uuid`}
    order by created_at desc, id desc
  `;
  if (one !== undefined && rows.length === 0) {
    return null;
  }
  const ids = rows.map((row) => row.id);
  const pictures = await tx<{ product_id: string; key: string; alt: string | null }[]>`
    select product_id::text as product_id, public_object_key as key, alt
    from app.shop_product_pictures
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and product_id = any(${ids}::uuid[]) and public_object_key is not null
    order by role desc, position, id
  `;
  const byProduct = new Map<string, PublicPicture[]>();
  for (const picture of pictures) {
    const list = byProduct.get(picture.product_id) ?? [];
    list.push({ key: picture.key, alt: picture.alt });
    byProduct.set(picture.product_id, list);
  }
  const wanted = [...new Set(rows.flatMap((row) => row.category_id ?? []))];
  const categories = await tx<
    { id: string; name: string; description: string | null; colour: CategoryColour }[]
  >`
    select id::text as id, name, description, colour from app.shop_categories
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null and id = any(${wanted}::uuid[])
    order by lower(name), id
  `;
  const [settings] = await tx<{ pickup_text: string | null }[]>`
    select pickup_text from app.shop_settings
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  return {
    products: rows.map((row) => ({
      id: row.id,
      categoryId: row.category_id,
      name: row.name,
      description: row.description,
      priceCents: row.price_cents,
      featured: row.featured,
      soldOut: row.status === "sold_out",
      pictures: byProduct.get(row.id) ?? [],
    })),
    categories: categories.map((row) => ({ ...row })),
    pickupText: settings?.pickup_text ?? null,
  };
}
