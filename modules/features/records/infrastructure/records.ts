import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";

import { RecordsError } from "../domain/error.js";
import {
  RECORD_LIMIT,
  statusOn,
  type RecordInput,
  type RecordState,
  type RecordStatus,
} from "../domain/record.js";
import { RECORD_AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import type { RecordsScope } from "./ports.js";

// A community's records. Every query names the organisation and community as well as relying on RLS.

export interface RecordRow {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly dueDate: string;
  readonly notifyBeforeDays: number;
  readonly autoRenewal: boolean;
  readonly state: RecordState;
  /** On the day the caller gave, which is the community's own. */
  readonly status: RecordStatus;
  readonly createdAt: Date;
}

interface DbRecord {
  id: string;
  version: number;
  title: string;
  due_date: string;
  notify_before_days: number;
  auto_renewal: boolean;
  closed_as: "completed" | "renewed" | null;
  created_at: Date;
}

function toRow(row: DbRecord, today: string): RecordRow {
  const fields = {
    state: row.closed_as ?? ("open" as const),
    dueDate: row.due_date,
    notifyBeforeDays: row.notify_before_days,
  };
  return {
    id: row.id,
    version: row.version,
    title: row.title,
    ...fields,
    autoRenewal: row.auto_renewal,
    status: statusOn(fields, today),
    createdAt: new Date(row.created_at),
  };
}

/** The whole list, newest first: at most 500, which the screen searches and filters. */
export async function listRecordsIn(
  tx: AppTransaction,
  input: { readonly today: string },
): Promise<RecordRow[]> {
  const rows = await tx<DbRecord[]>`
    select id::text as id, version, title, due_date::text as due_date, notify_before_days,
      auto_renewal, closed_as, created_at
    from app.records
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    order by created_at desc, id desc
    limit ${RECORD_LIMIT}
  `;
  return rows.map((row) => toRow(row, input.today));
}

export async function readRecordIn(
  tx: AppTransaction,
  input: { readonly id: string; readonly today: string },
): Promise<RecordRow | null> {
  if (!isUuid(input.id)) {
    return null;
  }
  const rows = await tx<DbRecord[]>`
    select id::text as id, version, title, due_date::text as due_date, notify_before_days,
      auto_renewal, closed_as, created_at
    from app.records
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  return rows[0] === undefined ? null : toRow(rows[0], input.today);
}

async function audit(
  tx: AppTransaction,
  actorUserId: string,
  action: string,
  targetIds: string[],
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action,
    purpose: action,
    targetIds,
  });
}

/** The 501st record is `limit_reached`. The lock makes two adds at once count each other. */
export async function createRecordIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly fields: RecordInput },
): Promise<{ id: string }> {
  await tx`
    select pg_advisory_xact_lock(
      hashtextextended('records:' || current_setting('app.community_id'), 0)
    )
  `;
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n
    from app.records
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  if ((count?.n ?? 0) >= RECORD_LIMIT) {
    throw new RecordsError("limit_reached");
  }
  const id = newId();
  const { fields } = input;
  await tx`
    insert into app.records
      (org_id, community_id, id, version, title, due_date, notify_before_days, auto_renewal,
       closed_as, created_by, created_at, updated_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, 1, ${fields.title}, ${fields.dueDate}::date, ${fields.notifyBeforeDays},
      ${fields.autoRenewal}, ${fields.state === "open" ? null : fields.state},
      ${input.actorUserId}::uuid, ${input.now}, ${input.now})
  `;
  await audit(tx, input.actorUserId, RECORD_AUDIT.created, [id]);
  return { id };
}

async function lockRecord(tx: AppTransaction, id: string): Promise<DbRecord | null> {
  if (!isUuid(id)) {
    return null;
  }
  const rows = await tx<DbRecord[]>`
    select id::text as id, version, title, due_date::text as due_date, notify_before_days,
      auto_renewal, closed_as, created_at
    from app.records
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${id}::uuid
    for update
  `;
  return rows[0] ?? null;
}

/**
 * Saves over the version the caller read; a stale one is `conflict`. A change to the date, the notify
 * days or the status allows one new reminder; the title and auto renewal do not.
 */
export async function updateRecordIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly id: string;
    readonly version: number;
    readonly fields: RecordInput;
    readonly now: Date;
  },
): Promise<void> {
  const row = await lockRecord(tx, input.id);
  if (row === null) {
    throw new RecordsError("not_found");
  }
  if (row.version !== input.version) {
    throw new RecordsError("conflict");
  }
  const { fields } = input;
  const closedAs = fields.state === "open" ? null : fields.state;
  const again =
    row.due_date !== fields.dueDate ||
    row.notify_before_days !== fields.notifyBeforeDays ||
    row.closed_as !== closedAs;
  await tx`
    update app.records
    set version = version + 1, title = ${fields.title}, due_date = ${fields.dueDate}::date,
      notify_before_days = ${fields.notifyBeforeDays}, auto_renewal = ${fields.autoRenewal},
      closed_as = ${closedAs}, updated_at = ${input.now},
      reminded_at = case when ${again} then null else reminded_at end,
      reminder_next_at = case when ${again} then null else reminder_next_at end,
      reminder_attempts = case when ${again} then 0 else reminder_attempts end
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await audit(tx, input.actorUserId, RECORD_AUDIT.updated, [input.id]);
}

/**
 * Removes the record and its documents and discards every file. Null when there is no such record.
 * The caller purges the returned files after commit.
 */
export async function deleteRecordIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard">,
  scope: RecordsScope,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<{ fileIds: string[] } | null> {
  if ((await lockRecord(tx, input.id)) === null) {
    return null;
  }
  const documents = await tx<{ file_id: string }[]>`
    delete from app.record_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and record_id = ${input.id}::uuid
    returning file_id::text as file_id
  `;
  const fileIds = documents.map((document) => document.file_id);
  for (const fileId of fileIds) {
    await files.discard(tx, scope, fileId);
  }
  await tx`
    delete from app.records
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await audit(tx, input.actorUserId, RECORD_AUDIT.deleted, [input.id]);
  return { fileIds };
}
