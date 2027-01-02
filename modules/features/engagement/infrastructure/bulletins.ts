import type { Sql } from "postgres";

import {
  appendAuditEvent,
  DeletedItemsError,
  listDeletedItems,
  newId,
  pastRestoring,
  stillRestorable,
  withAppTransaction,
  withDeletedItemsTransaction,
  type AppTransaction,
  type DeletedItemsPage,
  type DeletedItemsQuery,
} from "@community-hub/db";
import { FileRejected, FilesError, type FilesService } from "@community-hub/files";

import { BulletinsError } from "../domain/bulletins-error.js";
import {
  BULLETIN_TITLE_MAX,
  cleanBulletinHtml,
  decidePublish,
  decideSwitch,
  duplicateTitle,
  isValidDate,
  isValidTimeZone,
  type BulletinStatus,
  type ExistingPublishState,
  type PublishDecision,
  type RequestedStatus,
} from "../domain/bulletins.js";
import {
  toPublicBulletins,
  type BulletinSourceRow,
  type PublicBulletin,
} from "../domain/bulletins-projection.js";
import type { ItemAnnouncer, ItemWriter } from "./item-announcer.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURPOSE = "bulletin_pdf";
export const BULK_DELETE_MAX = 100;
/** How many bulletins the Dashboard's recent read returns. */
const BULLETIN_RECENT_LIMIT = 4;

/**
 * Runs inside the same transaction as the change, after the rows are written. If it throws, the
 * change is rolled back and a public copy made for it is deleted. Used for the audit event.
 */
export interface BulletinWriteHooks {
  /**
   * Runs after the bulletin is read and the change decided, before the transaction, so a test can
   * interleave another write. Production passes none.
   */
  readonly afterRead?: () => Promise<void>;
  readonly onCommitting?: (tx: AppTransaction, record: BulletinRecord) => Promise<void>;
}

export interface BulletinDeleteHooks {
  readonly onCommitting?: (tx: AppTransaction, deletedIds: readonly string[]) => Promise<void>;
}

/** For Restore and Delete now, in the same transaction as the change. */
export interface DeletedBulletinHooks {
  readonly onCommitting?: (tx: AppTransaction, id: string) => Promise<void>;
}

export interface BulletinScope {
  readonly orgId: string;
  readonly communityId: string;
}

/** Log fields: the bulletin ID, outcome and error class. Never a title, body or key (rule 5). */
export interface BulletinsLogEvent {
  readonly event: string;
  readonly bulletinId?: string;
  readonly outcome?: string;
  readonly errorClass?: string;
  readonly count?: number;
}

export interface BulletinsLogger {
  log(event: BulletinsLogEvent): void;
}

export interface BulletinsRepositoryDeps {
  readonly sql: Sql;
  readonly files: FilesService;
  /** The CDN base URL of the public bucket, for the collection's pdfUrl. */
  readonly publicBaseUrl: string;
  /** Told of every write that can change whether a bulletin is live. */
  readonly announcer?: ItemAnnouncer;
  readonly logger?: BulletinsLogger;
  readonly now?: () => Date;
}

export interface BulletinRecord {
  readonly id: string;
  readonly title: string;
  readonly kind: "pdf" | "text";
  readonly bodyHtml: string | null;
  readonly fileId: string | null;
  readonly status: BulletinStatus;
  readonly publishDate: string;
  readonly publishAt: Date | null;
  readonly publishedAt: Date | null;
  readonly hasPublicCopy: boolean;
  readonly views: number;
  readonly downloads: number;
  readonly authorUserId: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface BulletinStats {
  readonly total: number;
  readonly published: number;
  readonly draft: number;
  readonly views: number;
  readonly downloads: number;
}

export interface BulletinList {
  readonly bulletins: BulletinRecord[];
  readonly stats: BulletinStats;
  /** Public copies still waiting to be removed. */
  readonly pendingRemovals: number;
}

/** One row of the Dashboard's recent bulletins. The route turns `authorUserId` into a name. */
export interface BulletinRecentRow {
  readonly id: string;
  readonly title: string;
  readonly publishDate: string;
  readonly views: number;
  readonly authorUserId: string;
}

export interface SaveBulletinInput {
  /** Omit to create. */
  readonly id?: string;
  readonly title: string;
  readonly kind: "pdf" | "text";
  readonly html?: string;
  readonly fileId?: string;
  readonly status: RequestedStatus;
  readonly publishAt: Date | null;
  readonly publishDate: string | null;
  readonly timeZone: string;
  readonly actorUserId: string;
  /** Passed on to the announcer as it comes. */
  readonly announcement?: unknown;
}

interface RecentDbRow {
  id: string;
  title: string;
  publish_date: string;
  views: number;
  author_user_id: string;
}

interface DbRow {
  id: string;
  title: string;
  kind: "pdf" | "text";
  body_html: string | null;
  file_id: string | null;
  status: BulletinStatus;
  publish_date: string;
  publish_at: Date | null;
  published_at: Date | null;
  public_object_key: string | null;
  views: number;
  downloads: number;
  author_user_id: string;
  created_at: Date;
  updated_at: Date;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function toRecord(row: DbRow): BulletinRecord {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    bodyHtml: row.body_html,
    fileId: row.file_id,
    status: row.status,
    publishDate: row.publish_date,
    publishAt: row.publish_at,
    publishedAt: row.published_at,
    hasPublicCopy: row.public_object_key !== null,
    views: row.views,
    downloads: row.downloads,
    authorUserId: row.author_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function existingState(row: DbRow): ExistingPublishState {
  return {
    status: row.status,
    publishAt: row.publish_at,
    publishedAt: row.published_at,
    publishDate: row.publish_date,
  };
}

/** Turns a file service refusal into a bulletin error. Anything else passes through. */
function mapFileError(error: unknown): unknown {
  if (error instanceof FileRejected) {
    return new BulletinsError("file_invalid");
  }
  if (error instanceof FilesError) {
    return new BulletinsError(error.code === "store_failed" ? "store_failed" : "file_invalid");
  }
  return error;
}

/** When the bulletin was published or is scheduled for, as its email sees it. */
function liveAtOf(
  status: BulletinStatus,
  publishAt: Date | null,
  publishedAt: Date | null,
  now: Date,
): Date | null {
  if (status === "published") {
    return publishedAt ?? now;
  }
  if (status !== "scheduled" || publishAt === null) {
    return null;
  }
  // Still scheduled, so not live, even if its time passed while the write was under way.
  return publishAt > now ? publishAt : new Date(now.getTime() + 1);
}

/** Whether another write changed what a publish decision was made from. */
function movedSince(read: DbRow, locked: DbRow): boolean {
  return (
    read.status !== locked.status ||
    read.publish_at?.getTime() !== locked.publish_at?.getTime() ||
    read.published_at?.getTime() !== locked.published_at?.getTime() ||
    read.file_id !== locked.file_id ||
    read.public_object_key !== locked.public_object_key
  );
}

/** The bulletin changed between the read and the lock: read it again and decide again. */
class Moved extends Error {}

const WRITE_ATTEMPTS = 3;

function assertScope(scope: BulletinScope): void {
  if (!isUuid(scope.orgId) || !isUuid(scope.communityId)) {
    throw new BulletinsError("invalid_input");
  }
}

function assertId(id: unknown): asserts id is string {
  if (!isUuid(id)) {
    throw new BulletinsError("invalid_input");
  }
}

const PURGED = "engagement.bulletin.purged";

/** Removes a deleted bulletin for good, with its PDF. Delete now and the timer both end here. */
async function removeBulletinIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard"> | undefined,
  scope: BulletinScope,
  row: { readonly id: string; readonly file_id: string | null },
): Promise<void> {
  await tx`
    delete from app.bulletins
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${row.id}::uuid
  `;
  if (row.file_id !== null) {
    if (files === undefined) {
      throw new Error("no files service");
    }
    await files.discard(tx, scope, row.file_id);
  }
}

/**
 * The hourly timer's part (ADR 0056): removes at most `limit` bulletins that have been in the
 * Deleted list for 720 hours, oldest first, discards their PDFs and audits their ids. Rows another
 * transaction holds are passed over. Without a files service one with a PDF waits.
 */
export async function purgeDeletedBulletins(
  sql: Sql,
  files: Pick<FilesService, "discard"> | undefined,
  scope: BulletinScope,
  limit: number,
): Promise<string[]> {
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const due = await tx<{ id: string; file_id: string | null }[]>`
      select id::text as id, file_id::text as file_id from app.bulletins
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and ${pastRestoring(tx)}
        ${files === undefined ? tx`and file_id is null` : tx``}
      order by deleted_at, id
      limit ${limit}
      for update skip locked
    `;
    const ids = due.map((row) => row.id);
    for (const row of due) {
      await removeBulletinIn(tx, files, scope, row);
    }
    if (ids.length > 0) {
      await appendAuditEvent(tx, {
        actorKind: "system",
        actorId: null,
        action: PURGED,
        purpose: PURGED,
        targetIds: ids,
      });
    }
    return ids;
  });
}

export function createBulletinsRepository(deps: BulletinsRepositoryDeps) {
  const { sql, files } = deps;
  const now = deps.now ?? (() => new Date());

  function log(event: BulletinsLogEvent): void {
    try {
      deps.logger?.log(event);
    } catch {
      // Logging never breaks a bulletin operation.
    }
  }

  async function selectOne(
    tx: AppTransaction,
    scope: BulletinScope,
    id: string,
    lock: boolean,
  ): Promise<DbRow | null> {
    // Row level security is the enforcement; the predicates are defence in depth.
    const rows = lock
      ? await tx<DbRow[]>`
          select id, title, kind, body_html, file_id, status, publish_date::text as publish_date,
                 publish_at, published_at, public_object_key, views, downloads, author_user_id,
                 created_at, updated_at
          from app.bulletins
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
          for update
        `
      : await tx<DbRow[]>`
          select id, title, kind, body_html, file_id, status, publish_date::text as publish_date,
                 publish_at, published_at, public_object_key, views, downloads, author_user_id,
                 created_at, updated_at
          from app.bulletins
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
        `;
    return rows[0] ?? null;
  }

  async function readOne(scope: BulletinScope, id: string): Promise<DbRow> {
    assertScope(scope);
    assertId(id);
    const row = await withAppTransaction(sql, scope, (tx) => selectOne(tx, scope, id, false));
    if (row === null) {
      throw new BulletinsError("not_found");
    }
    return row;
  }

  /** Deletes queued public copies after a commit. A failure leaves the rows for the next call. */
  async function drainAfterCommit(scope: BulletinScope): Promise<void> {
    try {
      await files.drainRemovals(scope);
    } catch (error) {
      log({ event: "bulletins.drain.failed", outcome: "kept", errorClass: errorClass(error) });
    }
  }

  async function deleteOwnCopy(key: string | null): Promise<void> {
    if (key === null) {
      return;
    }
    try {
      await files.deletePublicCopy(key);
    } catch (error) {
      // The key is unguessable and listed nowhere. The next drain does not know it, so log it.
      log({
        event: "bulletins.copy.cleanup_failed",
        outcome: "left",
        errorClass: errorClass(error),
      });
    }
  }

  interface Plan {
    readonly id: string;
    readonly existing: DbRow | null;
    readonly title: string;
    readonly kind: "pdf" | "text";
    readonly bodyHtml: string | null;
    readonly fileId: string | null;
    readonly decision: PublishDecision;
    readonly authorUserId: string;
    readonly actorUserId: string | null;
    readonly announcement: unknown;
    readonly hooks?: BulletinWriteHooks | undefined;
  }

  /**
   * The one write path of save, switch and duplicate. S3 work runs before the transaction; the
   * transaction holds database work only. A failed commit deletes its own public copy.
   */
  async function persist(scope: BulletinScope, plan: Plan): Promise<BulletinRecord> {
    const { existing, decision } = plan;
    const wantsPublic = decision.status === "published" && plan.kind === "pdf";
    const fileChanged = plan.kind === "pdf" && plan.fileId !== (existing?.file_id ?? null);

    if (fileChanged && plan.fileId !== null) {
      try {
        await files.prepareAttach(scope, plan.fileId, PURPOSE);
      } catch (error) {
        throw mapFileError(error);
      }
    }

    let newKey: string | null = null;
    if (
      wantsPublic &&
      plan.fileId !== null &&
      (fileChanged || existing?.public_object_key == null)
    ) {
      try {
        newKey = await files.publishCopy(scope, plan.fileId);
      } catch (error) {
        log({
          event: "bulletins.copy.failed",
          bulletinId: plan.id,
          outcome: "error",
          errorClass: errorClass(error),
        });
        throw new BulletinsError("public_copy_failed");
      }
    }

    const at = now();
    let queued = false;
    try {
      const saved = await withAppTransaction(sql, scope, async (tx) => {
        let locked: DbRow | null = null;
        if (existing !== null) {
          locked = await selectOne(tx, scope, plan.id, true);
          if (locked === null) {
            throw new BulletinsError("not_found");
          }
          if (movedSince(existing, locked)) {
            throw new Moved();
          }
        }

        const nextFileId = plan.kind === "pdf" ? plan.fileId : null;
        if (nextFileId !== null) {
          const holders = await tx<{ id: string }[]>`
            select id
            from app.bulletins
            where org_id = ${scope.orgId}::uuid
              and community_id = ${scope.communityId}::uuid
              and file_id = ${nextFileId}::uuid
              and id <> ${plan.id}::uuid
            limit 1
          `;
          if (holders.length > 0) {
            throw new BulletinsError("file_in_use");
          }
          if (locked?.file_id !== nextFileId) {
            await files.claimForAttach(tx, scope, nextFileId, PURPOSE);
          }
        }
        if (locked?.file_id != null && locked.file_id !== nextFileId) {
          await files.discard(tx, scope, locked.file_id);
        }

        const finalKey = wantsPublic ? (newKey ?? locked?.public_object_key ?? null) : null;
        if (wantsPublic && finalKey === null) {
          throw new BulletinsError("public_copy_failed");
        }
        if (newKey !== null && finalKey === newKey) {
          await files.confirmPublicCopy(tx, scope, newKey);
        }
        const oldKey = locked?.public_object_key ?? null;
        if (oldKey !== null && oldKey !== finalKey) {
          await files.queueRemoval(tx, scope, oldKey);
          queued = true;
        }

        if (locked === null) {
          await tx`
            insert into app.bulletins (
              org_id, community_id, id, title, kind, body_html, file_id, status,
              publish_date, publish_at, published_at, public_object_key,
              views, downloads, author_user_id, created_at, updated_at
            ) values (
              ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${plan.id}::uuid, ${plan.title},
              ${plan.kind}, ${plan.bodyHtml}, ${nextFileId}::uuid, ${decision.status},
              ${decision.publishDate}::date, ${decision.publishAt}, ${decision.publishedAt},
              ${finalKey}, 0, 0, ${plan.authorUserId}::uuid, ${at}, ${at}
            )
          `;
        } else {
          await tx`
            update app.bulletins
            set title = ${plan.title},
                kind = ${plan.kind},
                body_html = ${plan.bodyHtml},
                file_id = ${nextFileId}::uuid,
                status = ${decision.status},
                publish_date = ${decision.publishDate}::date,
                publish_at = ${decision.publishAt},
                published_at = ${decision.publishedAt},
                public_object_key = ${finalKey},
                updated_at = ${at}
            where org_id = ${scope.orgId}::uuid
              and community_id = ${scope.communityId}::uuid
              and id = ${plan.id}::uuid
          `;
        }
        const row = await selectOne(tx, scope, plan.id, false);
        if (row === null) {
          throw new BulletinsError("not_found");
        }
        await deps.announcer?.changed(tx, scope, {
          type: "bulletin",
          id: plan.id,
          wasLive: locked?.status === "published",
          liveAt: liveAtOf(row.status, row.publish_at, row.published_at, at),
          wasDueAt:
            locked?.status === "scheduled" && locked.publish_at !== null && locked.publish_at > at
              ? locked.publish_at
              : null,
          over: false,
          actorUserId: plan.actorUserId,
          request: plan.announcement,
          now: at,
        });
        await plan.hooks?.onCommitting?.(tx, toRecord(row));
        return row;
      });
      if (queued) {
        await drainAfterCommit(scope);
      }
      return toRecord(saved);
    } catch (error) {
      await deleteOwnCopy(newKey);
      if (
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "23505" &&
        (error as { constraint_name?: unknown }).constraint_name === "bulletins_file_id_unique"
      ) {
        throw new BulletinsError("file_in_use");
      }
      throw mapFileError(error);
    }
  }

  /** Staff writes name their actor: only publishing on time has none. */
  function actorOf(actorUserId: string | undefined): string | null {
    if (deps.announcer === undefined) {
      return actorUserId ?? null;
    }
    assertId(actorUserId);
    return actorUserId;
  }

  /** Reads, decides and writes, again from the start if the bulletin moved in between. */
  async function fromFreshRead(write: () => Promise<BulletinRecord>): Promise<BulletinRecord> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await write();
      } catch (error) {
        if (!(error instanceof Moved)) {
          throw error;
        }
        if (attempt === WRITE_ATTEMPTS) {
          throw new BulletinsError("conflict");
        }
      }
    }
  }

  async function save(
    scope: BulletinScope,
    input: SaveBulletinInput,
    hooks?: BulletinWriteHooks,
  ): Promise<BulletinRecord> {
    assertScope(scope);
    assertId(input.actorUserId);
    if (input.id !== undefined) {
      assertId(input.id);
    }
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (title.length < 1 || title.length > BULLETIN_TITLE_MAX) {
      throw new BulletinsError("invalid_input");
    }
    if (input.kind !== "pdf" && input.kind !== "text") {
      throw new BulletinsError("invalid_input");
    }
    if (!isValidTimeZone(input.timeZone)) {
      throw new BulletinsError("invalid_input");
    }
    if (input.publishDate !== null && !isValidDate(input.publishDate)) {
      throw new BulletinsError("invalid_input");
    }

    let bodyHtml: string | null = null;
    let fileId: string | null = null;
    if (input.kind === "text") {
      if (input.fileId !== undefined) {
        throw new BulletinsError("invalid_input");
      }
      bodyHtml = cleanBulletinHtml(input.html);
    } else {
      if (input.html !== undefined || !isUuid(input.fileId)) {
        throw new BulletinsError("invalid_input");
      }
      fileId = input.fileId;
    }

    const id = input.id === undefined ? newId() : input.id;
    return fromFreshRead(async () => {
      const existing = input.id === undefined ? null : await readOne(scope, input.id);
      const decision = decidePublish(
        now(),
        {
          status: input.status,
          publishAt: input.publishAt,
          publishDate: input.publishDate,
          timeZone: input.timeZone,
        },
        existing === null ? null : existingState(existing),
      );
      await hooks?.afterRead?.();
      return persist(scope, {
        id: existing?.id ?? id,
        existing,
        title,
        kind: input.kind,
        bodyHtml,
        fileId,
        decision,
        authorUserId: existing?.author_user_id ?? input.actorUserId,
        actorUserId: input.actorUserId,
        announcement: input.announcement,
        hooks,
      });
    });
  }

  async function setStatus(
    scope: BulletinScope,
    input: {
      id: string;
      status: "published" | "draft";
      timeZone: string;
      actorUserId?: string;
      announcement?: unknown;
    },
    hooks?: BulletinWriteHooks,
  ): Promise<BulletinRecord> {
    const actorUserId = actorOf(input.actorUserId);
    return fromFreshRead(async () => {
      const existing = await readOne(scope, input.id);
      const decision = decideSwitch(now(), input.status, existingState(existing), input.timeZone);
      await hooks?.afterRead?.();
      return persist(scope, {
        id: existing.id,
        existing,
        title: existing.title,
        kind: existing.kind,
        bodyHtml: existing.body_html,
        fileId: existing.file_id,
        decision,
        authorUserId: existing.author_user_id,
        actorUserId,
        announcement: input.announcement,
        hooks,
      });
    });
  }

  async function duplicate(
    scope: BulletinScope,
    input: { id: string; actorUserId: string; announcement?: unknown },
    hooks?: BulletinWriteHooks,
  ): Promise<BulletinRecord> {
    assertId(input.actorUserId);
    const existing = await readOne(scope, input.id);
    let fileId: string | null = null;
    if (existing.kind === "pdf") {
      if (existing.file_id === null) {
        throw new BulletinsError("file_invalid");
      }
      try {
        fileId = await files.copyFile(scope, existing.file_id);
      } catch (error) {
        throw mapFileError(error);
      }
    }
    return persist(scope, {
      id: newId(),
      existing: null,
      title: duplicateTitle(existing.title),
      kind: existing.kind,
      bodyHtml: existing.body_html,
      fileId,
      decision: {
        status: "draft",
        publishAt: null,
        publishedAt: null,
        publishDate: existing.publish_date,
      },
      authorUserId: input.actorUserId,
      actorUserId: input.actorUserId,
      announcement: input.announcement,
      hooks,
    });
  }

  /**
   * Hides up to 100 bulletins for 30 days (ADR 0056). The public copy is queued for removal now and
   * its key cleared. The PDF stays. A bulletin already deleted is not counted or touched.
   */
  async function deleteMany(
    scope: BulletinScope,
    ids: readonly string[],
    hooks?: BulletinDeleteHooks,
    writer: ItemWriter = {},
  ): Promise<number> {
    assertScope(scope);
    const actorUserId = writer.actorUserId;
    assertId(actorUserId);
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new BulletinsError("invalid_input");
    }
    if (ids.length > BULK_DELETE_MAX) {
      throw new BulletinsError("too_many");
    }
    for (const id of ids) {
      assertId(id);
    }
    const unique = [...new Set(ids.map((id) => id.toLowerCase()))];

    const deleted = await withDeletedItemsTransaction(sql, scope, async (tx) => {
      const rows = await tx<
        {
          id: string;
          public_object_key: string | null;
          status: BulletinStatus;
          publish_at: Date | null;
        }[]
      >`
        select id, public_object_key, status, publish_at
        from app.bulletins
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = any(${unique}::uuid[])
          and deleted_at is null
        order by id
        for update
      `;
      if (rows.length === 0) {
        return 0;
      }
      await tx`
        update app.bulletins
        set deleted_at = now(),
            deleted_by = ${actorUserId}::uuid,
            public_object_key = null
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = any(${rows.map((r) => r.id)}::uuid[])
      `;
      for (const row of rows) {
        if (row.public_object_key !== null) {
          await files.queueRemoval(tx, scope, row.public_object_key);
        }
      }
      const at = now();
      for (const row of rows) {
        await deps.announcer?.changed(tx, scope, {
          type: "bulletin",
          id: row.id,
          wasLive: row.status === "published",
          liveAt: null,
          wasDueAt:
            row.status === "scheduled" && row.publish_at !== null && row.publish_at > at
              ? row.publish_at
              : null,
          over: false,
          actorUserId,
          request: writer.announcement,
          now: at,
        });
      }
      await hooks?.onCommitting?.(
        tx,
        rows.map((r) => r.id),
      );
      return rows.length;
    });
    if (deleted > 0) {
      await drainAfterCommit(scope);
    }
    return deleted;
  }

  /** The Deleted list: newest first. It reads titles only. */
  async function listDeleted(
    scope: BulletinScope,
    query: DeletedItemsQuery = {},
  ): Promise<DeletedItemsPage> {
    assertScope(scope);
    return withDeletedItemsTransaction(sql, scope, (tx) =>
      listDeletedItems(tx, "app.bulletins", scope, query),
    );
  }

  /**
   * Brings a deleted bulletin back as a draft with its PDF, or archived if it was archived. Nothing
   * is published, scheduled or announced: the announcer is not told.
   */
  async function restore(
    scope: BulletinScope,
    id: string,
    hooks?: DeletedBulletinHooks,
  ): Promise<void> {
    assertScope(scope);
    assertId(id);
    const at = now();
    await withDeletedItemsTransaction(sql, scope, async (tx) => {
      const rows = await tx<{ id: string }[]>`
        update app.bulletins
        set deleted_at = null,
            deleted_by = null,
            status = case when status = 'archived' then 'archived' else 'draft' end,
            publish_at = null,
            published_at = null,
            public_object_key = null,
            updated_at = ${at}
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid
          and ${stillRestorable(tx)}
        returning id
      `;
      const row = rows[0];
      if (row === undefined) {
        throw new DeletedItemsError("not_restorable");
      }
      await hooks?.onCommitting?.(tx, row.id);
    });
  }

  /** The permanent delete, with the file, of a bulletin that is in the Deleted list. */
  async function deleteNow(
    scope: BulletinScope,
    id: string,
    hooks?: DeletedBulletinHooks,
  ): Promise<void> {
    assertScope(scope);
    assertId(id);
    await withDeletedItemsTransaction(sql, scope, async (tx) => {
      const rows = await tx<{ id: string; file_id: string | null }[]>`
        select id, file_id from app.bulletins
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid
          and ${stillRestorable(tx)}
        for update
      `;
      const row = rows[0];
      if (row === undefined) {
        throw new DeletedItemsError("not_restorable");
      }
      await removeBulletinIn(tx, files, scope, row);
      await hooks?.onCommitting?.(tx, row.id);
    });
    await drainAfterCommit(scope);
  }

  /**
   * The Dashboard's read: the four newest bulletins stored as published, by creation. It publishes
   * and removes nothing, so a scheduled bulletin shows only once the Bulletins screen or the public
   * read has promoted it.
   */
  async function recent(scope: BulletinScope): Promise<BulletinRecentRow[]> {
    assertScope(scope);
    const rows = await withAppTransaction(
      sql,
      scope,
      (tx) =>
        tx<RecentDbRow[]>`
        select id, title, publish_date::text as publish_date, views, author_user_id
        from app.bulletins
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and status = 'published'
        order by created_at desc, id desc
        limit ${BULLETIN_RECENT_LIMIT}
      `,
    );
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      publishDate: row.publish_date,
      views: row.views,
      authorUserId: row.author_user_id,
    }));
  }

  async function list(scope: BulletinScope): Promise<BulletinList> {
    assertScope(scope);
    return withAppTransaction(sql, scope, async (tx) => {
      const rows = await tx<DbRow[]>`
        select id, title, kind, null::text as body_html, file_id, status,
               publish_date::text as publish_date, publish_at, published_at, public_object_key,
               views, downloads, author_user_id, created_at, updated_at
        from app.bulletins
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
        order by created_at desc, id desc
      `;
      const pending = await tx<{ n: string }[]>`
        select count(*)::text as n
        from app.public_file_removals
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
      `;
      const stats: BulletinStats = {
        total: rows.length,
        published: rows.filter((r) => r.status === "published").length,
        draft: rows.filter((r) => r.status === "draft").length,
        views: rows.reduce((sum, r) => sum + r.views, 0),
        downloads: rows.reduce((sum, r) => sum + r.downloads, 0),
      };
      return {
        bulletins: rows.map(toRecord),
        stats,
        pendingRemovals: Number(pending[0]?.n ?? 0),
      };
    });
  }

  async function get(scope: BulletinScope, id: string): Promise<BulletinRecord> {
    return toRecord(await readOne(scope, id));
  }

  /** Opening View counts one view. */
  async function view(scope: BulletinScope, id: string): Promise<BulletinRecord> {
    assertScope(scope);
    assertId(id);
    const row = await withAppTransaction(sql, scope, async (tx) => {
      const updated = await tx<{ id: string }[]>`
        update app.bulletins
        set views = views + 1
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid
        returning id
      `;
      return updated.length === 0 ? null : selectOne(tx, scope, id, false);
    });
    if (row === null) {
      throw new BulletinsError("not_found");
    }
    return toRecord(row);
  }

  async function pdfUrl(
    scope: BulletinScope,
    id: string,
    disposition: "inline" | "attachment",
  ): Promise<string> {
    const row = await readOne(scope, id);
    if (row.kind !== "pdf" || row.file_id === null) {
      throw new BulletinsError("invalid_input");
    }
    try {
      return await files.openUrl(scope, row.file_id, disposition);
    } catch (error) {
      throw mapFileError(error);
    }
  }

  /** A 5-minute link. Counts nothing: View already counted the view. */
  function open(scope: BulletinScope, id: string): Promise<string> {
    return pdfUrl(scope, id, "inline");
  }

  /** A 5-minute link, and one download unless `count` is false (an operator's does not count). */
  async function download(
    scope: BulletinScope,
    id: string,
    options?: { count?: boolean },
  ): Promise<string> {
    const url = await pdfUrl(scope, id, "attachment");
    if (options?.count === false) {
      return url;
    }
    await withAppTransaction(sql, scope, async (tx) => {
      await tx`
        update app.bulletins
        set downloads = downloads + 1
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid
      `;
    });
    return url;
  }

  /**
   * Publishes each due scheduled bulletin, one at a time: copy outside any transaction, then a
   * conditional UPDATE. The loser of a race deletes its own copy. A failed copy leaves the
   * bulletin scheduled. Never throws for one bulletin's failure.
   */
  async function promoteDue(scope: BulletinScope): Promise<number> {
    assertScope(scope);
    const at = now();
    const due = await withAppTransaction(
      sql,
      scope,
      (tx) =>
        tx<{ id: string; kind: "pdf" | "text"; file_id: string | null }[]>`
        select id, kind, file_id
        from app.bulletins
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and status = 'scheduled'
          and publish_at <= ${at}
        order by publish_at, id
      `,
    );

    let promoted = 0;
    for (const bulletin of due) {
      let key: string | null = null;
      try {
        if (bulletin.kind === "pdf") {
          if (bulletin.file_id === null) {
            continue;
          }
          key = await files.publishCopy(scope, bulletin.file_id);
        }
      } catch (error) {
        log({
          event: "bulletins.promote.copy_failed",
          bulletinId: bulletin.id,
          outcome: "kept",
          errorClass: errorClass(error),
        });
        continue;
      }
      try {
        const updated = await withAppTransaction(sql, scope, async (tx) => {
          const rows = await tx<{ id: string }[]>`
            update app.bulletins
            set status = 'published',
                published_at = ${at},
                publish_at = null,
                public_object_key = ${key},
                updated_at = ${at}
            where org_id = ${scope.orgId}::uuid
              and community_id = ${scope.communityId}::uuid
              and id = ${bulletin.id}::uuid
              and status = 'scheduled'
              and publish_at <= ${at}
            returning id
          `;
          if (rows.length > 0 && key !== null) {
            await files.confirmPublicCopy(tx, scope, key);
          }
          if (rows.length > 0) {
            // Publishing on time: this is the write that queues the bulletin's email.
            await deps.announcer?.changed(tx, scope, {
              type: "bulletin",
              id: bulletin.id,
              wasLive: false,
              liveAt: at,
              wasDueAt: null,
              over: false,
              actorUserId: null,
              now: at,
            });
          }
          return rows;
        });
        if (updated.length === 0) {
          // Another reader promoted it first.
          await deleteOwnCopy(key);
        } else {
          promoted += 1;
        }
      } catch (error) {
        await deleteOwnCopy(key);
        log({
          event: "bulletins.promote.commit_failed",
          bulletinId: bulletin.id,
          outcome: "kept",
          errorClass: errorClass(error),
        });
      }
    }
    if (promoted > 0) {
      log({ event: "bulletins.promoted", outcome: "ok", count: promoted });
    }
    return promoted;
  }

  /**
   * The `engagement.bulletins` collection. Due scheduled bulletins are promoted first, and nothing
   * here asks whether the community can write: a caller must make sure it can, because a suspended
   * or read-only community's due bulletins wait.
   */
  async function readPublic(scope: BulletinScope): Promise<PublicBulletin[]> {
    assertScope(scope);
    await promoteDue(scope);
    const rows = await withAppTransaction(
      sql,
      scope,
      (tx) =>
        tx<BulletinSourceRow[]>`
        select id, title, kind, body_html, status, publish_date::text as publish_date,
               published_at, public_object_key
        from app.bulletins
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and status = 'published'
        order by publish_date desc, published_at desc
      `,
    );
    return toPublicBulletins(rows, deps.publicBaseUrl);
  }

  return {
    save,
    setStatus,
    duplicate,
    deleteMany,
    listDeleted,
    restore,
    deleteNow,
    recent,
    list,
    get,
    view,
    open,
    download,
    promoteDue,
    readPublic,
  };
}

export type BulletinsRepository = ReturnType<typeof createBulletinsRepository>;
