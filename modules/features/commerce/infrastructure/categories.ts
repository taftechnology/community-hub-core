// Product categories. Every query names the organisation and community.

import { newId, type AppTransaction } from "@community-hub/db";

import { CommerceError } from "../domain/error.js";
import { CATEGORY_LIMIT, type CategoryInput } from "../domain/product.js";
import type { CategoryColour } from "../domain/values.js";
import { COMMERCE_AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import { audit } from "./record.js";
import { lockSettings } from "./settings.js";

export interface CategoryRow extends CategoryInput {
  readonly id: string;
  readonly version: number;
  /** Products of the category that are not deleted. */
  readonly products: number;
}

/** The categories that are not deleted, by name: at most 50. */
export async function listCategoriesIn(tx: AppTransaction): Promise<CategoryRow[]> {
  const rows = await tx<
    {
      id: string;
      version: number;
      name: string;
      description: string | null;
      colour: CategoryColour;
      products: number;
    }[]
  >`
    select c.id::text as id, c.version, c.name, c.description, c.colour,
      (
        select count(*)::int from app.shop_products p
        where p.org_id = c.org_id and p.community_id = c.community_id
          and p.category_id = c.id and p.deleted_at is null
      ) as products
    from app.shop_categories c
    where c.org_id = current_setting('app.org_id')::uuid
      and c.community_id = current_setting('app.community_id')::uuid
      and c.deleted_at is null
    order by lower(c.name), c.id
  `;
  return rows.map((row) => ({ ...row }));
}

/** `name_taken` when another category that is not deleted has the name, whatever the capitals. */
async function freeName(tx: AppTransaction, name: string, exceptId: string | null): Promise<void> {
  const taken = await tx`
    select 1 from app.shop_categories
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null and lower(name) = lower(${name})
      and (${exceptId}::uuid is null or id <> ${exceptId}::uuid)
  `;
  if (taken.length > 0) {
    throw new CommerceError("name_taken");
  }
}

/** The version of a category that is not deleted, or `not_found`. */
async function versionOf(tx: AppTransaction, id: string): Promise<number> {
  const rows = !isUuid(id)
    ? []
    : await tx<{ version: number }[]>`
        select version from app.shop_categories
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${id}::uuid and deleted_at is null
      `;
  const row = rows[0];
  if (row === undefined) {
    throw new CommerceError("not_found");
  }
  return row.version;
}

export async function createCategoryIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly fields: CategoryInput },
): Promise<{ id: string }> {
  await lockSettings(tx);
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n from app.shop_categories
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
  `;
  if ((count?.n ?? 0) >= CATEGORY_LIMIT) {
    throw new CommerceError("limit_reached");
  }
  const { fields } = input;
  await freeName(tx, fields.name, null);
  const id = newId();
  await tx`
    insert into app.shop_categories
      (org_id, community_id, id, version, name, description, colour, created_by, created_at,
       updated_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, 1, ${fields.name}, ${fields.description}, ${fields.colour},
      ${input.actorUserId}::uuid, ${input.now}, ${input.now})
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.categoryCreated, [id]);
  return { id };
}

/** Saves over the version the caller read. */
export async function updateCategoryIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly id: string;
    readonly version: number;
    readonly fields: CategoryInput;
  },
): Promise<void> {
  await lockSettings(tx);
  if ((await versionOf(tx, input.id)) !== input.version) {
    throw new CommerceError("conflict");
  }
  const { fields } = input;
  await freeName(tx, fields.name, input.id);
  await tx`
    update app.shop_categories
    set version = version + 1, name = ${fields.name}, description = ${fields.description},
      colour = ${fields.colour}, updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.categoryUpdated, [input.id]);
}

/** `category_in_use` while a product that is not deleted has it. */
export async function deleteCategoryIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
): Promise<void> {
  await lockSettings(tx);
  await versionOf(tx, input.id);
  const used = await tx`
    select 1 from app.shop_products
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and category_id = ${input.id}::uuid and deleted_at is null
    limit 1
  `;
  if (used.length > 0) {
    throw new CommerceError("category_in_use");
  }
  await tx`
    update app.shop_categories
    set version = version + 1, deleted_at = ${input.now}, updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.categoryDeleted, [input.id]);
}
