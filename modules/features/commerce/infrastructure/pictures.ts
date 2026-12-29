// The pictures of a product (spec 2026-12-28-commerce, "Pictures"), in the event pictures' order:
// files are prepared and copied before the save transaction, which claims them, confirms the
// copies, queues old ones for removal and writes the rows. Nothing is scheduled.

import type { AppTransaction } from "@community-hub/db";
import { FileRejected, FilesError, type FilesService } from "@community-hub/files";

import { CommerceError } from "../domain/error.js";
import type { Picture } from "../domain/pictures.js";
import type { PictureRole } from "../domain/values.js";

const PURPOSE = "product_picture";

export type ShopPictureFiles = Pick<
  FilesService,
  | "prepareAttach"
  | "claimForAttach"
  | "discard"
  | "publishCopy"
  | "confirmPublicCopy"
  | "queueRemoval"
  | "drainRemovals"
  | "deletePublicCopy"
  | "purgeDiscarded"
  | "openUrl"
>;

export type ShopLog = (event: { event: string; outcome: string; errorClass: string }) => void;

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

/** A picture as staff read it: the private link is made outside the transaction. */
export interface PictureDetail {
  readonly fileId: string;
  readonly alt: string | null;
  readonly confirmed: boolean;
  readonly url: string | null;
}

export interface PictureSet {
  readonly main: PictureDetail | null;
  readonly gallery: PictureDetail[];
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** A refusal of the file is the caller's picture; anything else is the store or the database. */
function fileError(error: unknown, role: PictureRole): CommerceError {
  const refused =
    error instanceof FileRejected || (error instanceof FilesError && error.code !== "store_failed");
  return refused
    ? new CommerceError("picture_invalid", role)
    : new CommerceError("pictures_failed");
}

export async function loadPicturesIn(tx: AppTransaction, productId: string): Promise<Picture[]> {
  const rows = await tx<
    {
      id: string;
      role: PictureRole;
      position: number;
      file_id: string;
      alt: string | null;
      public_object_key: string | null;
      no_children_confirmed_at: Date | null;
      no_children_confirmed_by_user_id: string | null;
      created_at: Date;
    }[]
  >`
    select id::text as id, role, position, file_id::text as file_id, alt, public_object_key,
      no_children_confirmed_at,
      no_children_confirmed_by_user_id::text as no_children_confirmed_by_user_id, created_at
    from app.shop_product_pictures
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and product_id = ${productId}::uuid
    order by role desc, position, id
  `;
  return rows.map((row) => ({
    id: row.id,
    productId,
    role: row.role,
    position: row.position,
    fileId: row.file_id,
    alt: row.alt,
    publicObjectKey: row.public_object_key,
    confirmedAt: row.no_children_confirmed_at,
    confirmedBy: row.no_children_confirmed_by_user_id,
    createdAt: row.created_at,
  }));
}

export function pictureSet(pictures: readonly Picture[]): PictureSet {
  const detail = (p: Picture): PictureDetail => ({
    fileId: p.fileId,
    alt: p.alt,
    confirmed: p.confirmedAt !== null,
    url: null,
  });
  const main = pictures.find((p) => p.role === "main");
  return {
    main: main === undefined ? null : detail(main),
    gallery: pictures.filter((p) => p.role === "gallery").map(detail),
  };
}

/** What a committed write left to be done outside its transaction. */
export interface PictureAftermath {
  /** Private files whose picture is gone. */
  readonly dropped: string[];
  /** Keys of the copies the write used; the rest of those made are deleted. */
  readonly used: Set<string>;
}

export function createShopPictures(files: ShopPictureFiles, log: ShopLog) {
  async function quietly(event: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      log({ event, outcome: "error", errorClass: errorClass(error) });
    }
  }

  async function prepare(scope: Scope, pictures: readonly Picture[]): Promise<void> {
    for (const picture of pictures) {
      try {
        await files.prepareAttach(scope, picture.fileId, PURPOSE);
      } catch (error) {
        throw fileError(error, picture.role);
      }
    }
  }

  async function deleteCopies(keys: Iterable<string>): Promise<void> {
    for (const key of keys) {
      await quietly("commerce.pictures.copy_cleanup_failed", () => files.deletePublicCopy(key));
    }
  }

  /** Public copies, side by side, keyed by file. All of them or none. */
  async function copy(scope: Scope, pictures: readonly Picture[]): Promise<Map<string, string>> {
    const results = await Promise.allSettled(
      pictures.map(async (picture) => {
        try {
          return [picture.fileId, await files.publishCopy(scope, picture.fileId)] as const;
        } catch (error) {
          throw fileError(error, picture.role);
        }
      }),
    );
    const made = new Map(results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])));
    const failed = results.find((r) => r.status === "rejected");
    if (failed !== undefined) {
      await deleteCopies(made.values());
      throw failed.reason;
    }
    return made;
  }

  /**
   * Writes the rows inside the save. `shown` is whether the website shows the product after it: then
   * every picture needs a key, from before or from `copies`; otherwise every key is queued for
   * removal.
   */
  async function write(
    tx: AppTransaction,
    scope: Scope,
    change: {
      readonly productId: string;
      readonly current: readonly Picture[];
      readonly next: readonly Picture[];
      readonly shown: boolean;
      readonly copies: ReadonlyMap<string, string>;
    },
  ): Promise<PictureAftermath> {
    const before = new Map(change.current.map((picture) => [picture.fileId, picture]));
    const kept = new Set(change.next.map((picture) => picture.fileId));
    const used = new Set<string>();
    const rows: Picture[] = [];
    for (const picture of change.next) {
      const old = before.get(picture.fileId);
      if (old === undefined) {
        const holders = await tx`
          select 1 from app.shop_product_pictures
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and file_id = ${picture.fileId}::uuid
          limit 1
        `;
        if (holders.length > 0) {
          throw new CommerceError("picture_invalid", picture.role);
        }
        try {
          await files.claimForAttach(tx, scope, picture.fileId, PURPOSE);
        } catch (error) {
          throw fileError(error, picture.role);
        }
      }
      let key: string | null = null;
      if (change.shown) {
        key = old?.publicObjectKey ?? null;
        if (key === null) {
          key = change.copies.get(picture.fileId) ?? null;
          if (key === null) {
            throw new CommerceError("pictures_failed");
          }
          await files.confirmPublicCopy(tx, scope, key);
          used.add(key);
        }
      }
      rows.push({ ...picture, publicObjectKey: key });
    }

    const keys = new Set(rows.map((row) => row.publicObjectKey));
    const dropped: string[] = [];
    for (const old of change.current) {
      if (old.publicObjectKey !== null && !keys.has(old.publicObjectKey)) {
        await files.queueRemoval(tx, scope, old.publicObjectKey);
      }
      if (!kept.has(old.fileId)) {
        await files.discard(tx, scope, old.fileId);
        dropped.push(old.fileId);
      }
    }

    await tx`
      delete from app.shop_product_pictures
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and product_id = ${change.productId}::uuid
    `;
    for (const row of rows) {
      await tx`
        insert into app.shop_product_pictures
          (org_id, community_id, id, product_id, role, position, file_id, alt, public_object_key,
           no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
        values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${row.id}::uuid, ${change.productId}::uuid, ${row.role}, ${row.position},
          ${row.fileId}::uuid, ${row.alt}, ${row.publicObjectKey}, ${row.confirmedAt},
          ${row.confirmedBy}::uuid, ${row.createdAt})
      `;
    }
    return { dropped, used };
  }

  /**
   * After a committed write: unused copies go, then the removal list is drained, which also retries
   * what an earlier save could not remove.
   */
  async function settle(
    scope: Scope,
    made: ReadonlyMap<string, string>,
    aftermath: PictureAftermath,
  ): Promise<void> {
    await deleteCopies([...made.values()].filter((key) => !aftermath.used.has(key)));
    await quietly("commerce.pictures.drain_failed", () => files.drainRemovals(scope));
    if (aftermath.dropped.length > 0) {
      await quietly("commerce.pictures.purge_failed", () =>
        files.purgeDiscarded(scope, aftermath.dropped),
      );
    }
  }

  /** A private link, good for five minutes, or null when it can't be made. */
  async function link(scope: Scope, fileId: string): Promise<string | null> {
    try {
      return await files.openUrl(scope, fileId, "inline", { purpose: PURPOSE });
    } catch (error) {
      log({
        event: "commerce.pictures.link_failed",
        outcome: "error",
        errorClass: errorClass(error),
      });
      return null;
    }
  }

  return { prepare, copy, deleteCopies, write, settle, link };
}

export type ShopPictures = ReturnType<typeof createShopPictures>;
