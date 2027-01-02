import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { FileRejected, FilesError, type FilesService } from "@community-hub/files";

import {
  arrangeEventPictures,
  type EventPictureRole,
  type EventPictureSlot,
  type EventPicturesInput,
} from "../domain/events.js";
import { EventsError } from "../domain/events-error.js";

// The pictures of an event (spec 2026-12-25-event-images), in the bulletins' order: files are
// prepared and copied before the save transaction, which claims them, confirms the copies, queues
// old ones for removal and writes the rows. A picture is public only while its event is live.

const PURPOSE = "event_picture";

export type EventPictureFiles = Pick<
  FilesService,
  | "prepareAttach"
  | "claimForAttach"
  | "discard"
  | "copyFile"
  | "publishCopy"
  | "confirmPublicCopy"
  | "queueRemoval"
  | "drainRemovals"
  | "deletePublicCopy"
  | "purgeDiscarded"
  | "openUrl"
>;

export interface EventPicturesDeps {
  readonly files: EventPictureFiles;
  /** The public bucket's CDN base. Without an https one no address is given out. */
  readonly publicBaseUrl: string;
}

export interface StoredPicture extends EventPictureSlot {
  readonly id: string;
  readonly eventId: string;
  readonly publicObjectKey: string | null;
  readonly confirmedAt: Date | null;
  readonly confirmedBy: string | null;
  readonly createdAt: Date;
}

/** A picture as staff read it: the private link is made after the transaction. */
export interface EventPictureDetail {
  readonly id: string;
  readonly fileId: string;
  readonly alt: string | null;
  readonly confirmed: boolean;
  readonly url: string | null;
}

export interface EventPictureSet {
  readonly banner: EventPictureDetail | null;
  readonly gallery: EventPictureDetail[];
}

type Scope = { readonly orgId: string; readonly communityId: string };
type Log = (event: {
  event: string;
  eventId?: string;
  outcome: string;
  errorClass: string;
}) => void;

interface PictureRow {
  id: string;
  event_id: string;
  role: EventPictureRole;
  position: number;
  file_id: string;
  alt: string | null;
  public_object_key: string | null;
  no_children_confirmed_at: Date | null;
  no_children_confirmed_by_user_id: string | null;
  created_at: Date;
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** A refusal of the file is the caller's picture; anything else is the store or the database. */
function fileError(error: unknown, role: EventPictureRole): EventsError {
  const refused =
    error instanceof FileRejected || (error instanceof FilesError && error.code !== "store_failed");
  return refused ? new EventsError("picture_invalid", role) : new EventsError("pictures_failed");
}

export async function loadPictures(
  tx: AppTransaction,
  scope: Scope,
  eventIds: readonly string[],
): Promise<StoredPicture[]> {
  if (eventIds.length === 0) {
    return [];
  }
  const rows = await tx<PictureRow[]>`
    select id, event_id, role, position, file_id, alt, public_object_key,
           no_children_confirmed_at, no_children_confirmed_by_user_id, created_at
    from app.event_pictures
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = any(${[...eventIds]}::uuid[])
    order by event_id, role, position, id
  `;
  return rows.map((row) => ({
    id: row.id,
    eventId: row.event_id,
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

export function pictureSet(pictures: readonly StoredPicture[]): EventPictureSet {
  const detail = (p: StoredPicture): EventPictureDetail => ({
    id: p.id,
    fileId: p.fileId,
    alt: p.alt,
    confirmed: p.confirmedAt !== null,
    url: null,
  });
  const banner = pictures.find((p) => p.role === "banner");
  return {
    banner: banner === undefined ? null : detail(banner),
    gallery: pictures.filter((p) => p.role === "gallery").map(detail),
  };
}

export interface PictureDecision {
  /** The event is published or scheduled after this save. */
  readonly published: boolean;
  readonly input: EventPicturesInput;
  readonly actorUserId: string | null;
  readonly at: Date;
  readonly eventId: string;
}

/**
 * The rows the save leaves. A published or scheduled event keeps each confirmation it has and
 * needs the box for any picture without one. A draft keeps none.
 */
export function decidePictures(
  current: readonly StoredPicture[],
  decision: PictureDecision,
): StoredPicture[] {
  const before = new Map(current.map((picture) => [picture.fileId, picture]));
  return arrangeEventPictures(current, decision.input).map((slot) => {
    const old = before.get(slot.fileId);
    let confirmedAt: Date | null = null;
    let confirmedBy: string | null = null;
    if (decision.published) {
      confirmedAt = old?.confirmedAt ?? null;
      confirmedBy = old?.confirmedBy ?? null;
      if (confirmedAt === null) {
        if (decision.input.noChildrenConfirmed !== true) {
          throw new EventsError("confirm_no_children", "noChildrenConfirmed");
        }
        if (decision.actorUserId === null) {
          throw new EventsError("invalid_input");
        }
        confirmedAt = decision.at;
        confirmedBy = decision.actorUserId;
      }
    }
    return {
      ...slot,
      id: old?.id ?? newId(),
      eventId: decision.eventId,
      publicObjectKey: old?.publicObjectKey ?? null,
      confirmedAt,
      confirmedBy,
      createdAt: old?.createdAt ?? decision.at,
    };
  });
}

export function picturesChanged(
  current: readonly StoredPicture[],
  next: readonly StoredPicture[],
): boolean {
  const shape = (pictures: readonly StoredPicture[]) =>
    pictures
      .map((p) => `${p.role}:${p.position}:${p.fileId}:${p.confirmedAt?.getTime() ?? ""}:${p.alt}`)
      .sort()
      .join("\n");
  return shape(current) !== shape(next);
}

/** What a committed write left to be done outside its transaction. */
export interface PictureAftermath {
  /** Private files whose picture is gone. */
  readonly dropped: string[];
  /** Keys of the copies the write used; the rest of those made are deleted. */
  readonly used: Set<string>;
}

export function createEventPictures(sql: Sql, deps: EventPicturesDeps, log: Log) {
  const { files } = deps;

  async function quietly(event: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      log({ event, outcome: "error", errorClass: errorClass(error) });
    }
  }

  async function prepare(scope: Scope, pictures: readonly StoredPicture[]): Promise<void> {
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
      await quietly("events.pictures.copy_cleanup_failed", () => files.deletePublicCopy(key));
    }
  }

  /** Public copies, side by side, keyed by file. All of them or none. */
  async function copy(
    scope: Scope,
    pictures: readonly StoredPicture[],
  ): Promise<Map<string, string>> {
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
   * Writes the rows inside the save. `live` is whether the event is public after it: then every
   * picture needs a key, from before or from `copies`; otherwise every key is queued for removal.
   */
  async function write(
    tx: AppTransaction,
    scope: Scope,
    change: {
      readonly eventId: string;
      readonly current: readonly StoredPicture[];
      readonly next: readonly StoredPicture[];
      readonly live: boolean;
      readonly copies: ReadonlyMap<string, string>;
    },
  ): Promise<{ rows: StoredPicture[]; aftermath: PictureAftermath }> {
    const before = new Map(change.current.map((picture) => [picture.fileId, picture]));
    const kept = new Set(change.next.map((picture) => picture.fileId));
    const used = new Set<string>();
    const rows: StoredPicture[] = [];
    for (const picture of change.next) {
      const old = before.get(picture.fileId);
      if (old === undefined) {
        const holders = await tx<{ id: string }[]>`
          select id from app.event_pictures
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and file_id = ${picture.fileId}::uuid
          limit 1
        `;
        if (holders.length > 0) {
          throw new EventsError("picture_invalid", picture.role);
        }
        try {
          await files.claimForAttach(tx, scope, picture.fileId, PURPOSE);
        } catch (error) {
          throw fileError(error, picture.role);
        }
      }
      let key: string | null = null;
      if (change.live) {
        key = old?.publicObjectKey ?? null;
        if (key === null) {
          key = change.copies.get(picture.fileId) ?? null;
          if (key === null) {
            throw new EventsError("pictures_failed");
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
      delete from app.event_pictures
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and event_id = ${change.eventId}::uuid
    `;
    for (const row of rows) {
      await tx`
        insert into app.event_pictures (
          org_id, community_id, id, event_id, role, position, file_id, alt, public_object_key,
          no_children_confirmed_at, no_children_confirmed_by_user_id, created_at
        ) values (
          ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${row.id}::uuid,
          ${change.eventId}::uuid, ${row.role}, ${row.position}, ${row.fileId}::uuid, ${row.alt},
          ${row.publicObjectKey}, ${row.confirmedAt}, ${row.confirmedBy}::uuid, ${row.createdAt}
        )
      `;
    }
    return { rows, aftermath: { dropped, used } };
  }

  /** Queues every public copy for removal and forgets its key. The rows and files stay. */
  async function takeDown(
    tx: AppTransaction,
    scope: Scope,
    pictures: readonly StoredPicture[],
  ): Promise<void> {
    for (const { id, publicObjectKey } of pictures) {
      if (publicObjectKey !== null) {
        await files.queueRemoval(tx, scope, publicObjectKey);
        await tx`
          update app.event_pictures set public_object_key = null
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
        `;
      }
    }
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
    await quietly("events.pictures.drain_failed", () => files.drainRemovals(scope));
    if (aftermath.dropped.length > 0) {
      await quietly("events.pictures.purge_failed", () =>
        files.purgeDiscarded(scope, aftermath.dropped),
      );
    }
  }

  /** Throws away files made for a save that did not happen. */
  async function discardNew(scope: Scope, fileIds: readonly string[]): Promise<void> {
    if (fileIds.length === 0) {
      return;
    }
    await quietly("events.pictures.purge_failed", async () => {
      await withAppTransaction(sql, scope, async (tx) => {
        for (const fileId of fileIds) {
          await files.discard(tx, scope, fileId);
        }
      });
      await files.purgeDiscarded(scope, fileIds);
    });
  }

  /** A duplicate's own copies of the files, keyed by the original's file. All of them or none. */
  async function copyFiles(
    scope: Scope,
    pictures: readonly StoredPicture[],
  ): Promise<Map<string, string>> {
    const made = new Map<string, string>();
    try {
      for (const picture of pictures) {
        const fileId = await files.copyFile(scope, picture.fileId);
        made.set(picture.fileId, fileId);
        await files.prepareAttach(scope, fileId, PURPOSE);
      }
    } catch (error) {
      await discardNew(scope, [...made.values()]);
      log({
        event: "events.pictures.copy_failed",
        outcome: "error",
        errorClass: errorClass(error),
      });
      throw new EventsError("pictures_failed");
    }
    return made;
  }

  /**
   * Fills in the private links, each good for five minutes. It runs after the save has committed,
   * so a link that can't be made is left null: it must not make the save look failed.
   */
  async function linked(
    scope: Scope & { readonly linkConfirmedOnly?: boolean },
    eventId: string,
    set: EventPictureSet,
  ): Promise<EventPictureSet> {
    const link = async (picture: EventPictureDetail): Promise<EventPictureDetail> => {
      if (scope.linkConfirmedOnly === true && !picture.confirmed) {
        return picture;
      }
      try {
        const url = await files.openUrl(scope, picture.fileId, "inline", { purpose: PURPOSE });
        return { ...picture, url };
      } catch (error) {
        log({
          event: "events.pictures.link_failed",
          eventId,
          outcome: "error",
          errorClass: errorClass(error),
        });
        return picture;
      }
    };
    return {
      banner: set.banner === null ? null : await link(set.banner),
      gallery: await Promise.all(set.gallery.map(link)),
    };
  }

  return {
    prepare,
    copy,
    deleteCopies,
    write,
    takeDown,
    settle,
    copyFiles,
    discardNew,
    linked,
  };
}

export type EventPictures = ReturnType<typeof createEventPictures>;
