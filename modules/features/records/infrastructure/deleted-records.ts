import {
  appendAuditEvent,
  DeletedItemsError,
  listDeletedItems,
  pastRestoring,
  stillRestorable,
  withDeletedItemsTransaction,
  type AppTransaction,
  type DeletedItemsPage,
  type DeletedItemsQuery,
} from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import type { Sql } from "postgres";

import { RECORD_LIMIT } from "../domain/record.js";
import { RECORD_AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import type { RecordsScope } from "./ports.js";

// Delete, the Deleted list, Restore and Delete now of records (ADR 0056). Each runs in the
// transaction that sees deleted rows, so each statement says which rows it means.

type Who = { readonly actorUserId: string; readonly id: string };

async function audit(
  tx: AppTransaction,
  actorUserId: string,
  action: string,
  id: string,
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action,
    purpose: action,
    targetIds: [id],
  });
}

/**
 * Hides a record for 30 days. Its documents and files stay. False when there is no such record.
 * An edit or an upload at the same moment waits on the row, and then finds none.
 */
export async function deleteRecord(sql: Sql, scope: RecordsScope, input: Who): Promise<boolean> {
  if (!isUuid(input.id)) {
    return false;
  }
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const rows = await tx`
      update app.records
      set deleted_at = now(), deleted_by = ${input.actorUserId}::uuid
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${input.id}::uuid
        and deleted_at is null
      returning id
    `;
    if (rows.length === 0) {
      return false;
    }
    await audit(tx, input.actorUserId, RECORD_AUDIT.deleted, input.id);
    return true;
  });
}

export async function listDeletedRecords(
  sql: Sql,
  scope: RecordsScope,
  query: DeletedItemsQuery,
): Promise<DeletedItemsPage> {
  return withDeletedItemsTransaction(sql, scope, (tx) =>
    listDeletedItems(tx, "app.records", scope, query),
  );
}

async function restorable(tx: AppTransaction, scope: RecordsScope, id: string): Promise<boolean> {
  const rows = await tx`
    select 1 from app.records
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
      and ${stillRestorable(tx)}
    for update
  `;
  return rows.length > 0;
}

/**
 * Brings a record back as it was. `limit_reached` when the list is full: the lock is the one adding
 * takes, so a restore and an add, or two restores, count each other.
 */
export async function restoreRecord(sql: Sql, scope: RecordsScope, input: Who): Promise<void> {
  if (!isUuid(input.id)) {
    throw new DeletedItemsError("not_restorable");
  }
  await withDeletedItemsTransaction(sql, scope, async (tx) => {
    await tx`
      select pg_advisory_xact_lock(
        hashtextextended('records:' || current_setting('app.community_id'), 0)
      )
    `;
    if (!(await restorable(tx, scope, input.id))) {
      throw new DeletedItemsError("not_restorable");
    }
    const [count] = await tx<{ n: number }[]>`
      select count(*)::int as n
      from app.records
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and deleted_at is null
    `;
    if ((count?.n ?? 0) >= RECORD_LIMIT) {
      throw new DeletedItemsError("limit_reached");
    }
    await tx`
      update app.records
      set deleted_at = null, deleted_by = null
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${input.id}::uuid
    `;
    await audit(tx, input.actorUserId, RECORD_AUDIT.restored, input.id);
  });
}

/**
 * Removes a deleted record for good, with its documents, and discards their files. Delete now and
 * the timer both end here. The caller holds the record's row.
 */
async function removeRecordIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard"> | undefined,
  scope: RecordsScope,
  id: string,
): Promise<string[]> {
  const documents = await tx<{ file_id: string }[]>`
    delete from app.record_documents
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and record_id = ${id}::uuid
    returning file_id::text as file_id
  `;
  const fileIds = documents.map((document) => document.file_id);
  for (const fileId of fileIds) {
    if (files === undefined) {
      throw new Error("no files service");
    }
    await files.discard(tx, scope, fileId);
  }
  await tx`
    delete from app.records
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
  `;
  return fileIds;
}

/**
 * Removes a record of the Deleted list and its documents and discards every file. The caller purges
 * the returned files after commit.
 */
export async function deleteRecordNow(
  sql: Sql,
  files: Pick<FilesService, "discard">,
  scope: RecordsScope,
  input: Who,
): Promise<{ fileIds: string[] }> {
  if (!isUuid(input.id)) {
    throw new DeletedItemsError("not_restorable");
  }
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    if (!(await restorable(tx, scope, input.id))) {
      throw new DeletedItemsError("not_restorable");
    }
    const fileIds = await removeRecordIn(tx, files, scope, input.id);
    await audit(tx, input.actorUserId, RECORD_AUDIT.deletedNow, input.id);
    return { fileIds };
  });
}

/**
 * The hourly timer's part (ADR 0056): removes at most `limit` records that have been in the Deleted
 * list for 720 hours, oldest first, with their documents, discards their files and audits their
 * ids. Rows another transaction holds are passed over. Without a files service one with a file
 * waits.
 */
export async function purgeDeletedRecords(
  sql: Sql,
  files: Pick<FilesService, "discard"> | undefined,
  scope: RecordsScope,
  limit: number,
): Promise<{ ids: string[]; fileIds: string[] }> {
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const due = await tx<{ id: string }[]>`
      select id::text as id from app.records
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and ${pastRestoring(tx)}
        ${
          files === undefined
            ? tx`and not exists (
                select 1 from app.record_documents d
                where d.org_id = records.org_id and d.community_id = records.community_id
                  and d.record_id = records.id
              )`
            : tx``
        }
      order by deleted_at, id
      limit ${limit}
      for update skip locked
    `;
    const ids = due.map((row) => row.id);
    const fileIds: string[] = [];
    for (const id of ids) {
      fileIds.push(...(await removeRecordIn(tx, files, scope, id)));
    }
    if (ids.length > 0) {
      await appendAuditEvent(tx, {
        actorKind: "system",
        actorId: null,
        action: RECORD_AUDIT.purged,
        purpose: RECORD_AUDIT.purged,
        targetIds: ids,
      });
    }
    return { ids, fileIds };
  });
}
