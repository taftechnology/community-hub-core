// A product's saves with its pictures. Each runs its own transactions, because the public copies are
// made between them: a copy that can't be made saves nothing.

import type { Sql } from "postgres";

import { newId, withAppTransaction } from "@community-hub/db";

import { CommerceError } from "../domain/error.js";
import { decidePictures, isShown, type Picture, type PicturesInput } from "../domain/pictures.js";
import type { ProductInput } from "../domain/product.js";
import {
  createShopPictures,
  loadPicturesIn,
  pictureSet,
  type PictureAftermath,
  type PictureSet,
  type ShopLog,
  type ShopPictureFiles,
} from "./pictures.js";
import {
  createProductIn,
  deleteProductIn,
  listProductsIn,
  readProductIn,
  updateProductIn,
  type ProductDetail,
  type ProductListRow,
  type ProductPage,
} from "./products.js";

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

export type ProductWithPictures = ProductDetail & PictureSet;

export type ProductListEntry = Omit<ProductListRow, "pictureFileId"> & {
  readonly pictureUrl: string | null;
};

export interface ProductList extends Omit<ProductPage, "products"> {
  readonly products: ProductListEntry[];
}

const NOTHING: PictureAftermath = { dropped: [], used: new Set() };

/** A caller without a file store (none configured) can change no picture. */
export function createShopCatalogue(
  sql: Sql,
  deps: { readonly files: ShopPictureFiles | undefined; readonly log: ShopLog },
) {
  const pictures = deps.files === undefined ? undefined : createShopPictures(deps.files, deps.log);

  function needStore(input: PicturesInput): void {
    if (pictures === undefined && (input.main !== undefined || input.gallery !== undefined)) {
      throw new CommerceError("pictures_failed");
    }
  }

  async function list(
    scope: Scope,
    input: Parameters<typeof listProductsIn>[2],
  ): Promise<ProductList> {
    const page = await withAppTransaction(sql, scope, (tx) => listProductsIn(tx, scope, input));
    const products = await Promise.all(
      page.products.map(async ({ pictureFileId, ...row }) => ({
        ...row,
        pictureUrl:
          pictureFileId === null || pictures === undefined
            ? null
            : await pictures.link(scope, pictureFileId),
      })),
    );
    return { ...page, products };
  }

  async function read(scope: Scope, id: string): Promise<ProductWithPictures | null> {
    const found = await withAppTransaction(sql, scope, async (tx) => {
      const product = await readProductIn(tx, id);
      return product === null ? null : { product, rows: await loadPicturesIn(tx, id) };
    });
    if (found === null) {
      return null;
    }
    const set = pictureSet(found.rows);
    const linked = async <T extends { fileId: string; url: string | null }>(picture: T) => ({
      ...picture,
      url: pictures === undefined ? null : await pictures.link(scope, picture.fileId),
    });
    return {
      ...found.product,
      main: set.main === null ? null : await linked(set.main),
      gallery: await Promise.all(set.gallery.map(linked)),
    };
  }

  async function create(
    scope: Scope,
    input: {
      readonly actorUserId: string;
      readonly now: Date;
      readonly fields: ProductInput;
      readonly pictures: PicturesInput;
    },
  ): Promise<{ id: string }> {
    needStore(input.pictures);
    const shown = isShown(input.fields.status);
    // The product's id is made with its row; the pictures are filled in once it exists.
    const next = decidePictures([], {
      shown,
      input: input.pictures,
      actorUserId: input.actorUserId,
      at: input.now,
      productId: "",
      newId,
    });
    let copies = new Map<string, string>();
    if (pictures !== undefined && next.length > 0) {
      await pictures.prepare(scope, next);
      if (shown) {
        copies = await pictures.copy(scope, next);
      }
    }
    let aftermath = NOTHING;
    let made: { id: string };
    try {
      made = await withAppTransaction(sql, scope, async (tx) => {
        const row = await createProductIn(tx, input);
        if (pictures !== undefined && next.length > 0) {
          aftermath = await pictures.write(tx, scope, {
            productId: row.id,
            current: [],
            next: next.map((picture) => ({ ...picture, productId: row.id })),
            shown,
            copies,
          });
        }
        return row;
      });
    } catch (error) {
      await pictures?.deleteCopies(copies.values());
      throw error;
    }
    await pictures?.settle(scope, copies, aftermath);
    return made;
  }

  async function update(
    scope: Scope,
    input: {
      readonly actorUserId: string;
      readonly now: Date;
      readonly id: string;
      readonly version: number;
      readonly fields: ProductInput;
      readonly pictures: PicturesInput;
    },
  ): Promise<void> {
    needStore(input.pictures);
    const shown = isShown(input.fields.status);
    const decide = (current: readonly Picture[]) =>
      decidePictures(current, {
        shown,
        input: input.pictures,
        actorUserId: input.actorUserId,
        at: input.now,
        productId: input.id,
        newId,
      });

    // Copies are made before the transaction, from a first read. The transaction decides again.
    let copies = new Map<string, string>();
    if (pictures !== undefined) {
      const found = await withAppTransaction(sql, scope, async (tx) => {
        const product = await readProductIn(tx, input.id);
        return product?.version === input.version ? loadPicturesIn(tx, input.id) : null;
      });
      if (found !== null) {
        const next = decide(found);
        const held = new Set(found.map((picture) => picture.fileId));
        await pictures.prepare(
          scope,
          next.filter((picture) => !held.has(picture.fileId)),
        );
        if (shown) {
          copies = await pictures.copy(
            scope,
            next.filter((picture) => picture.publicObjectKey === null),
          );
        }
      }
    }

    let aftermath = NOTHING;
    try {
      await withAppTransaction(sql, scope, async (tx) => {
        await updateProductIn(tx, input);
        if (pictures !== undefined) {
          const current = await loadPicturesIn(tx, input.id);
          aftermath = await pictures.write(tx, scope, {
            productId: input.id,
            current,
            next: decide(current),
            shown,
            copies,
          });
        }
      });
    } catch (error) {
      await pictures?.deleteCopies(copies.values());
      throw error;
    }
    await pictures?.settle(scope, copies, aftermath);
  }

  async function remove(
    scope: Scope,
    input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
  ): Promise<void> {
    let aftermath = NOTHING;
    await withAppTransaction(sql, scope, async (tx) => {
      await deleteProductIn(tx, input);
      if (pictures !== undefined) {
        aftermath = await pictures.write(tx, scope, {
          productId: input.id,
          current: await loadPicturesIn(tx, input.id),
          next: [],
          shown: false,
          copies: new Map(),
        });
      }
    });
    await pictures?.settle(scope, new Map(), aftermath);
  }

  return { list, read, create, update, remove };
}
