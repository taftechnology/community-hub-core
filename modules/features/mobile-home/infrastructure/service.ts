import type { Sql } from "postgres";

import { readAppContact } from "@community-hub/community-info";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import { listPublishedFormsIn, type PublishedFormSummary } from "@community-hub/forms";

import { MobileHomeError } from "../domain/error.js";
import {
  projectHome,
  projectScreen,
  type AppContact,
  type ProjectionNote,
} from "../domain/projection.js";
import {
  validateLatest,
  validateNavigation,
  validatePost,
  validateTiles,
  type Checked,
  type LatestInput,
} from "../domain/validate.js";
import { defaultTiles } from "../domain/defaults.js";
import {
  getHome,
  lockHome,
  lockPictures,
  pictureInUse,
  saveHomeTab,
  type HomeRecord,
  type HomeScope,
} from "./home.js";
import {
  deletePostRow,
  getPost,
  insertPost,
  listPosts,
  listPublicPosts,
  updatePostRow,
  type PostRecord,
} from "./posts.js";

const PURPOSE = "mobile_home_picture" as const;

const PICTURE_USED = "This picture is already used. Upload it again.";

/**
 * Refuses a file that already serves another place in this community. One file in two places would
 * be discarded when either is replaced, while the other still points at it. The caller holds
 * `lockPictures`, and calls this only for a slot whose file is changing.
 */
async function refuseUsedPicture(
  tx: AppTransaction,
  scope: HomeScope,
  fileId: string,
  field: string,
): Promise<void> {
  if (await pictureInUse(tx, scope, fileId)) {
    throw new MobileHomeError("invalid_fields", { [field]: PICTURE_USED });
  }
}

type Files = Pick<
  FilesService,
  | "prepareAttach"
  | "claimForAttach"
  | "publishCopy"
  | "confirmPublicCopy"
  | "deletePublicCopy"
  | "queueRemoval"
  | "discard"
  | "drainRemovals"
>;

export interface MobileHomeLogEvent {
  readonly event: "mobile_home.drain.failed" | "mobile_home.copy.cleanup_failed";
  readonly errorClass: string;
}

export interface MobileHomeServiceDeps {
  readonly sql: Sql;
  readonly files: Files;
  readonly now?: () => Date;
  /** Class-only log lines: never a value, an id or an address. */
  readonly log?: (event: MobileHomeLogEvent) => void;
}

/** Runs inside the write's own transaction, so an audit row commits with the change or not at all. */
export interface WriteHooks {
  readonly onCommitting?: (tx: AppTransaction, result: { targetIds: string[] }) => Promise<void>;
}

export interface AdminHome {
  readonly home: HomeRecord | null;
  readonly forms: PublishedFormSummary[];
  readonly contact: AppContact;
}

/** What every tab save carries: the version the editor loaded (null for the first save) and who. */
export interface TabSave {
  readonly expectedVersion: number | null;
  readonly actorUserId: string;
}

function refuse<T>(checked: Checked<T>): T {
  if (!checked.ok) {
    throw new MobileHomeError("invalid_fields", checked.errors, checked.code);
  }
  return checked.value;
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** The form ids a stored or submitted list of tiles points at. Reads defensively. */
function formIdsOf(tiles: unknown): Map<string, string> {
  const found = new Map<string, string>();
  if (!Array.isArray(tiles)) {
    return found;
  }
  tiles.forEach((tile: unknown, index) => {
    if (typeof tile !== "object" || tile === null) {
      return;
    }
    const t = tile as { formId?: unknown; items?: unknown };
    if (typeof t.formId === "string") {
      found.set(t.formId, `tiles.${index}.formId`);
    }
    if (Array.isArray(t.items)) {
      t.items.forEach((item: unknown, at) => {
        const formId = (item as { formId?: unknown } | null)?.formId;
        if (typeof formId === "string") {
          found.set(formId, `tiles.${index}.items.${at}.formId`);
        }
      });
    }
  });
  return found;
}

/** The home as the app reads it, inside a transaction the caller already holds for the scope. */
export async function readPublicHomeIn(
  tx: AppTransaction,
  scope: HomeScope,
  context: { readonly publicBaseUrl: string; readonly note?: (n: ProjectionNote) => void },
) {
  const home = await getHome(tx, scope);
  const posts = await listPublicPosts(tx, scope);
  const contact = await readAppContact(tx, scope);
  return projectHome(home, posts, {
    publicBaseUrl: context.publicBaseUrl,
    fallbackLogoKey: contact.logoPublicKey,
    ...(context.note === undefined ? {} : { note: context.note }),
  });
}

/** One custom screen as the app reads it; null for a screen the app does not serve. */
export async function readPublicScreenIn(
  tx: AppTransaction,
  scope: HomeScope,
  key: string,
  context: { readonly note?: (n: ProjectionNote) => void } = {},
) {
  const home = await getHome(tx, scope);
  const published = new Map(
    (await listPublishedFormsIn(tx)).map((form) => [form.id, { id: form.id, slug: form.slug }]),
  );
  const contact = await readAppContact(tx, scope);
  return projectScreen(home?.tiles ?? defaultTiles(), key, published, contact, context.note);
}

export function createMobileHomeService(deps: MobileHomeServiceDeps) {
  const { sql, files } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);

  async function drain(scope: HomeScope): Promise<void> {
    try {
      await files.drainRemovals(scope);
    } catch (error) {
      log({ event: "mobile_home.drain.failed", errorClass: errorClass(error) });
    }
  }

  async function deleteOwnCopies(keys: readonly (string | null)[]): Promise<void> {
    for (const key of keys) {
      if (key === null) {
        continue;
      }
      try {
        await files.deletePublicCopy(key);
      } catch (error) {
        log({ event: "mobile_home.copy.cleanup_failed", errorClass: errorClass(error) });
      }
    }
  }

  /** S3 work for one new picture. Runs before the transaction, which holds database work only. */
  async function publish(scope: HomeScope, fileId: string): Promise<string> {
    await files.prepareAttach(scope, fileId, PURPOSE);
    return files.publishCopy(scope, fileId);
  }

  async function contactOf(tx: AppTransaction, scope: HomeScope): Promise<AppContact> {
    return readAppContact(tx, scope);
  }

  async function readAdmin(scope: HomeScope): Promise<AdminHome> {
    return withAppTransaction(sql, scope, async (tx) => ({
      home: await getHome(tx, scope),
      forms: await listPublishedFormsIn(tx),
      contact: await contactOf(tx, scope),
    }));
  }

  async function saveLatest(
    scope: HomeScope,
    input: TabSave & { readonly latest: LatestInput },
    hooks?: WriteHooks,
  ): Promise<HomeRecord> {
    const latest = refuse(validateLatest(input.latest));
    if (latest.logoFileId !== null && latest.logoFileId === latest.pictureFileId) {
      throw new MobileHomeError("invalid_fields", {
        "welcome.pictureFileId": "Use a different picture from the logo",
      });
    }
    const current = await withAppTransaction(sql, scope, (tx) => getHome(tx, scope));
    if ((current?.version ?? null) !== input.expectedVersion) {
      throw new MobileHomeError("version_conflict");
    }
    const logoChanged = latest.logoFileId !== (current?.logoFileId ?? null);
    const pictureChanged = latest.pictureFileId !== (current?.welcomePictureFileId ?? null);

    // Published on save, never on upload: a picture nobody saves is never public.
    let newLogoKey: string | null = null;
    let newPictureKey: string | null = null;
    try {
      if (logoChanged && latest.logoFileId !== null) {
        newLogoKey = await publish(scope, latest.logoFileId);
      }
      if (pictureChanged && latest.pictureFileId !== null) {
        newPictureKey = await publish(scope, latest.pictureFileId);
      }
    } catch (error) {
      await deleteOwnCopies([newLogoKey, newPictureKey]);
      throw error;
    }
    const logoPublicKey = logoChanged ? newLogoKey : (current?.logoPublicKey ?? null);
    const welcomePicturePublicKey = pictureChanged
      ? newPictureKey
      : (current?.welcomePicturePublicKey ?? null);

    let queued = false;
    try {
      const saved = await withAppTransaction(sql, scope, async (tx) => {
        await lockPictures(tx, scope);
        const locked = await lockHome(tx, scope);
        if (logoChanged && latest.logoFileId !== null && latest.logoFileId !== locked?.logoFileId) {
          await refuseUsedPicture(tx, scope, latest.logoFileId, "logo");
        }
        if (
          pictureChanged &&
          latest.pictureFileId !== null &&
          latest.pictureFileId !== locked?.welcomePictureFileId
        ) {
          await refuseUsedPicture(tx, scope, latest.pictureFileId, "welcome.picture");
        }
        const result = await saveHomeTab(tx, scope, {
          tab: "latest",
          input: {
            expectedVersion: input.expectedVersion,
            actorUserId: input.actorUserId,
            now: now(),
            latest,
            logoPublicKey,
            welcomePicturePublicKey,
          },
        });
        if (logoChanged) {
          if (latest.logoFileId !== null && newLogoKey !== null) {
            await files.claimForAttach(tx, scope, latest.logoFileId, PURPOSE);
            await files.confirmPublicCopy(tx, scope, newLogoKey);
          }
          if (result.previous.logoFileId !== null) {
            await files.discard(tx, scope, result.previous.logoFileId);
          }
          if (result.previous.logoPublicKey !== null) {
            await files.queueRemoval(tx, scope, result.previous.logoPublicKey);
            queued = true;
          }
        }
        if (pictureChanged) {
          if (latest.pictureFileId !== null && newPictureKey !== null) {
            await files.claimForAttach(tx, scope, latest.pictureFileId, PURPOSE);
            await files.confirmPublicCopy(tx, scope, newPictureKey);
          }
          if (result.previous.welcomePictureFileId !== null) {
            await files.discard(tx, scope, result.previous.welcomePictureFileId);
          }
          if (result.previous.welcomePicturePublicKey !== null) {
            await files.queueRemoval(tx, scope, result.previous.welcomePicturePublicKey);
            queued = true;
          }
        }
        await hooks?.onCommitting?.(tx, { targetIds: [scope.communityId] });
        return result;
      });
      if (queued) {
        await drain(scope);
      }
      return saved.record;
    } catch (error) {
      await deleteOwnCopies([newLogoKey, newPictureKey]);
      throw error;
    }
  }

  async function saveScreens(
    scope: HomeScope,
    input: TabSave & { readonly tiles: Parameters<typeof validateTiles>[0] },
    hooks?: WriteHooks,
  ): Promise<HomeRecord> {
    const tiles = refuse(validateTiles(input.tiles));
    const { current, published } = await withAppTransaction(sql, scope, async (tx) => ({
      current: await getHome(tx, scope),
      published: await listPublishedFormsIn(tx),
    }));
    if ((current?.version ?? null) !== input.expectedVersion) {
      throw new MobileHomeError("version_conflict");
    }
    // A form must be published when first chosen. One already chosen may later be unpublished
    // without blocking every other edit; the app then leaves it out.
    const known = new Set(published.map((form) => form.id));
    const before = formIdsOf(current?.tiles ?? defaultTiles());
    const missing: Record<string, string> = {};
    for (const [formId, path] of formIdsOf(tiles)) {
      if (!known.has(formId) && !before.has(formId)) {
        missing[path] = "Choose a form that is published";
      }
    }
    if (Object.keys(missing).length > 0) {
      throw new MobileHomeError("form_not_found", missing);
    }
    return withAppTransaction(sql, scope, async (tx) => {
      const result = await saveHomeTab(tx, scope, {
        tab: "screens",
        input: {
          expectedVersion: input.expectedVersion,
          actorUserId: input.actorUserId,
          now: now(),
          tiles,
        },
      });
      await hooks?.onCommitting?.(tx, { targetIds: [scope.communityId] });
      return result.record;
    });
  }

  async function saveNavigation(
    scope: HomeScope,
    input: TabSave & { readonly navigation: Parameters<typeof validateNavigation>[0] },
    hooks?: WriteHooks,
  ): Promise<HomeRecord> {
    const navigation = refuse(validateNavigation(input.navigation));
    return withAppTransaction(sql, scope, async (tx) => {
      const result = await saveHomeTab(tx, scope, {
        tab: "navigation",
        input: {
          expectedVersion: input.expectedVersion,
          actorUserId: input.actorUserId,
          now: now(),
          navigation,
        },
      });
      await hooks?.onCommitting?.(tx, { targetIds: [scope.communityId] });
      return result.record;
    });
  }

  // ---- Posts ---------------------------------------------------------------------------------

  async function listAdminPosts(scope: HomeScope): Promise<PostRecord[]> {
    return withAppTransaction(sql, scope, (tx) => listPosts(tx, scope));
  }

  async function createPost(
    scope: HomeScope,
    input: {
      readonly actorUserId: string;
      readonly title: string;
      readonly text: string;
      readonly pictureFileId: string | null;
    },
    hooks?: WriteHooks,
  ): Promise<PostRecord> {
    const post = refuse(validatePost({ title: input.title, text: input.text }));
    const id = newId();
    let key: string | null = null;
    if (input.pictureFileId !== null) {
      key = await publish(scope, input.pictureFileId);
    }
    try {
      return await withAppTransaction(sql, scope, async (tx) => {
        if (input.pictureFileId !== null && key !== null) {
          await lockPictures(tx, scope);
          await refuseUsedPicture(tx, scope, input.pictureFileId, "picture");
          await files.claimForAttach(tx, scope, input.pictureFileId, PURPOSE);
          await files.confirmPublicCopy(tx, scope, key);
        }
        const record = await insertPost(tx, scope, {
          id,
          title: post.title,
          text: post.text,
          pictureFileId: input.pictureFileId,
          picturePublicKey: key,
          actorUserId: input.actorUserId,
          now: now(),
        });
        await hooks?.onCommitting?.(tx, { targetIds: [record.id] });
        return record;
      });
    } catch (error) {
      await deleteOwnCopies([key]);
      throw error;
    }
  }

  async function updatePost(
    scope: HomeScope,
    input: {
      readonly id: string;
      readonly title: string;
      readonly text: string;
      readonly pictureFileId: string | null;
    },
    hooks?: WriteHooks,
  ): Promise<PostRecord> {
    const post = refuse(validatePost({ title: input.title, text: input.text }));
    const current = await withAppTransaction(sql, scope, (tx) =>
      getPost(tx, scope, input.id, false),
    );
    if (current === null) {
      throw new MobileHomeError("not_found");
    }
    // A guess from an unlocked read, used only to decide whether to publish a copy before the
    // transaction. Whether the picture changed is decided again from the locked row.
    let key: string | null = null;
    if (input.pictureFileId !== null && input.pictureFileId !== current.pictureFileId) {
      key = await publish(scope, input.pictureFileId);
    }
    let queued = false;
    let keyUsed = false;
    try {
      const record = await withAppTransaction(sql, scope, async (tx) => {
        await lockPictures(tx, scope);
        const locked = await getPost(tx, scope, input.id, true);
        if (locked === null) {
          throw new MobileHomeError("not_found");
        }
        let pictureFileId = locked.pictureFileId;
        let picturePublicKey = locked.picturePublicKey;
        if (input.pictureFileId !== locked.pictureFileId) {
          if (input.pictureFileId !== null) {
            if (key === null) {
              // Another update changed the picture after the unlocked read, so no copy was made
              // for this file. Attaching it now would leave the post on an unclaimed file.
              throw new MobileHomeError("version_conflict");
            }
            await refuseUsedPicture(tx, scope, input.pictureFileId, "picture");
            await files.claimForAttach(tx, scope, input.pictureFileId, PURPOSE);
            await files.confirmPublicCopy(tx, scope, key);
            keyUsed = true;
          }
          if (locked.pictureFileId !== null) {
            await files.discard(tx, scope, locked.pictureFileId);
          }
          if (locked.picturePublicKey !== null) {
            await files.queueRemoval(tx, scope, locked.picturePublicKey);
            queued = true;
          }
          pictureFileId = input.pictureFileId;
          picturePublicKey = key;
        }
        const updated = await updatePostRow(tx, scope, input.id, {
          title: post.title,
          text: post.text,
          pictureFileId,
          picturePublicKey,
          now: now(),
        });
        await hooks?.onCommitting?.(tx, { targetIds: [updated.id] });
        return updated;
      });
      if (!keyUsed) {
        // Another update set the same file first: the copy made for this one is not needed.
        await deleteOwnCopies([key]);
      }
      if (queued) {
        await drain(scope);
      }
      return record;
    } catch (error) {
      await deleteOwnCopies([key]);
      throw error;
    }
  }

  async function deletePost(scope: HomeScope, id: string, hooks?: WriteHooks): Promise<void> {
    let queued = false;
    await withAppTransaction(sql, scope, async (tx) => {
      const locked = await getPost(tx, scope, id, true);
      if (locked === null) {
        throw new MobileHomeError("not_found");
      }
      await deletePostRow(tx, scope, id);
      if (locked.picturePublicKey !== null) {
        await files.queueRemoval(tx, scope, locked.picturePublicKey);
        queued = true;
      }
      if (locked.pictureFileId !== null) {
        await files.discard(tx, scope, locked.pictureFileId);
      }
      await hooks?.onCommitting?.(tx, { targetIds: [id] });
    });
    if (queued) {
      await drain(scope);
    }
  }

  // ---- Public reads --------------------------------------------------------------------------

  async function readPublicHome(
    scope: HomeScope,
    context: { readonly publicBaseUrl: string; readonly note?: (n: ProjectionNote) => void },
  ) {
    return withAppTransaction(sql, scope, (tx) => readPublicHomeIn(tx, scope, context));
  }

  async function readPublicScreen(
    scope: HomeScope,
    key: string,
    context: { readonly note?: (n: ProjectionNote) => void } = {},
  ) {
    return withAppTransaction(sql, scope, (tx) => readPublicScreenIn(tx, scope, key, context));
  }

  return {
    readAdmin,
    saveLatest,
    saveScreens,
    saveNavigation,
    listPosts: listAdminPosts,
    createPost,
    updatePost,
    deletePost,
    readPublicHome,
    readPublicScreen,
  };
}

export type MobileHomeService = ReturnType<typeof createMobileHomeService>;
