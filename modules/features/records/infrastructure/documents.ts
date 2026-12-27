import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";

import { RecordsError } from "../domain/error.js";
import {
  DOCUMENTS_PAGE,
  MAX_DOCUMENTS,
  MAX_DOCUMENTS_AT_ONCE,
  cleanFileName,
  isDateOnly,
  periodRange,
  type DocumentPeriod,
} from "../domain/record.js";
import { RECORD_AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import { SEAL_LABELS } from "./labels.js";
import type { RecordsScope, RecordsSealer } from "./ports.js";

// The files of a record. The row holds the uploader's name sealed under the community key; the file
// itself is the files service's. Every query names the organisation and community.

const PURPOSE = "record_document" as const;

export interface DocumentRow {
  readonly id: string;
  readonly recordId: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly createdAt: Date;
}

export interface ListedDocument extends DocumentRow {
  readonly recordTitle: string;
}

/** Where the next page starts: the last row of this one. */
export interface DocumentCursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface DocumentListInput {
  /** The community's time zone and its day, which the date filters count from. */
  readonly timeZone: string;
  readonly today: string;
  readonly search?: string | undefined;
  readonly period?: DocumentPeriod | undefined;
  readonly day?: string | undefined;
  readonly cursor?: DocumentCursor | undefined;
}

interface DbDocument {
  id: string;
  record_id: string;
  record_title: string;
  name: Uint8Array;
  content_type: string;
  size_bytes: number;
  created_at: Date;
}

async function toRows(
  tx: AppTransaction,
  sealer: RecordsSealer,
  rows: readonly DbDocument[],
): Promise<ListedDocument[]> {
  if (rows.length === 0) {
    return [];
  }
  const session = await sealer.openExisting(tx);
  if (session === null) {
    throw new RecordsError("unavailable");
  }
  const out: ListedDocument[] = [];
  for (const row of rows) {
    out.push({
      id: row.id,
      recordId: row.record_id,
      recordTitle: row.record_title,
      name: await session.open({
        label: SEAL_LABELS.documentName,
        rowId: row.id,
        bytes: new Uint8Array(row.name),
      }),
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      createdAt: new Date(row.created_at),
    });
  }
  return out;
}

/**
 * Attaches uploaded files to a record, all or none: at most 10 at once and 20 in all. The route ran
 * `files.prepareAttach` for each first.
 */
export async function addDocumentsIn(
  tx: AppTransaction,
  deps: { readonly sealer: RecordsSealer; readonly files: Pick<FilesService, "claimForAttach"> },
  scope: RecordsScope,
  input: {
    readonly actorUserId: string;
    readonly recordId: string;
    readonly documents: readonly { readonly fileId: string; readonly name: string }[];
    readonly now: Date;
  },
): Promise<{ ids: string[] }> {
  const documents = input.documents.map((document) => ({
    fileId: document.fileId.toLowerCase(),
    name: cleanFileName(document.name),
  }));
  if (
    documents.length < 1 ||
    documents.length > MAX_DOCUMENTS_AT_ONCE ||
    documents.some((document) => !isUuid(document.fileId) || document.name === null) ||
    new Set(documents.map((document) => document.fileId)).size !== documents.length
  ) {
    throw new RecordsError("invalid_input");
  }
  // The lock makes two adds to one record count each other.
  const locked = !isUuid(input.recordId)
    ? []
    : await tx`
        select 1 from app.records
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${input.recordId}::uuid
        for update
      `;
  if (locked.length === 0) {
    throw new RecordsError("not_found");
  }
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n from app.record_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and record_id = ${input.recordId}::uuid
  `;
  if ((count?.n ?? 0) + documents.length > MAX_DOCUMENTS) {
    throw new RecordsError("limit_reached");
  }
  const session = await deps.sealer.openOrCreate(tx);
  const ids: string[] = [];
  for (const document of documents) {
    await deps.files.claimForAttach(tx, scope, document.fileId, PURPOSE);
    const id = newId();
    const name = await session.seal({
      label: SEAL_LABELS.documentName,
      rowId: id,
      value: document.name as string,
    });
    try {
      await tx`
        insert into app.record_documents
          (org_id, community_id, id, record_id, file_id, name, created_by, created_at)
        values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${id}::uuid, ${input.recordId}::uuid, ${document.fileId}::uuid, ${Buffer.from(name)},
          ${input.actorUserId}::uuid, ${input.now})
      `;
    } catch (error) {
      const e = error as { code?: string; constraint_name?: string } | null;
      if (e?.code === "23505" && e.constraint_name === "record_documents_file_id_unique") {
        throw new RecordsError("file_in_use");
      }
      throw error;
    }
    ids.push(id);
  }
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: RECORD_AUDIT.documentAdded,
    purpose: RECORD_AUDIT.documentAdded,
    targetIds: [input.recordId, ...ids],
  });
  return { ids };
}

/** One record's documents, newest first. Null when there is no such record. */
export async function listRecordDocumentsIn(
  tx: AppTransaction,
  deps: { readonly sealer: RecordsSealer },
  input: { readonly recordId: string },
): Promise<DocumentRow[] | null> {
  if (!isUuid(input.recordId)) {
    return null;
  }
  const found = await tx`
    select 1 from app.records
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.recordId}::uuid
  `;
  if (found.length === 0) {
    return null;
  }
  const rows = await tx<DbDocument[]>`
    select d.id::text as id, d.record_id::text as record_id, '' as record_title, d.name,
      f.content_type, f.size_bytes::int as size_bytes, d.created_at
    from app.record_documents d
    join app.files f
      on f.org_id = d.org_id and f.community_id = d.community_id and f.id = d.file_id
    where d.org_id = current_setting('app.org_id')::uuid
      and d.community_id = current_setting('app.community_id')::uuid
      and d.record_id = ${input.recordId}::uuid
    order by d.created_at desc, d.id desc
  `;
  const listed = await toRows(tx, deps.sealer, rows);
  return listed.map((row) => ({
    id: row.id,
    recordId: row.recordId,
    name: row.name,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
  }));
}

/** Every document of the community, newest first, 50 a page. */
export async function listDocumentsIn(
  tx: AppTransaction,
  deps: { readonly sealer: RecordsSealer },
  input: DocumentListInput,
): Promise<{ documents: ListedDocument[]; next: DocumentCursor | null }> {
  if (input.day !== undefined && !isDateOnly(input.day)) {
    throw new RecordsError("invalid_input");
  }
  if (
    input.cursor !== undefined &&
    (!isUuid(input.cursor.id) || Number.isNaN(Date.parse(input.cursor.createdAt)))
  ) {
    throw new RecordsError("invalid_input");
  }
  const range =
    input.day !== undefined
      ? { from: input.day, to: input.day }
      : input.period !== undefined
        ? periodRange(input.period, input.today)
        : null;
  const search = input.search?.trim() ?? "";
  const pattern = search === "" ? null : `%${search.replace(/[\\%_]/g, "\\$&")}%`;
  const from = range?.from ?? null;
  const to = range?.to ?? null;
  const after = input.cursor === undefined ? null : new Date(input.cursor.createdAt);
  const afterId = input.cursor?.id ?? null;
  const rows = await tx<DbDocument[]>`
    select d.id::text as id, d.record_id::text as record_id, r.title as record_title, d.name,
      f.content_type, f.size_bytes::int as size_bytes, d.created_at
    from app.record_documents d
    join app.records r
      on r.org_id = d.org_id and r.community_id = d.community_id and r.id = d.record_id
    join app.files f
      on f.org_id = d.org_id and f.community_id = d.community_id and f.id = d.file_id
    where d.org_id = current_setting('app.org_id')::uuid
      and d.community_id = current_setting('app.community_id')::uuid
      and (${pattern}::text is null or r.title ilike ${pattern})
      and (${from}::date is null
        or (d.created_at at time zone ${input.timeZone})::date
          between ${from}::date and ${to}::date)
      and (${after}::timestamptz is null or (d.created_at, d.id) < (${after}, ${afterId}::uuid))
    order by d.created_at desc, d.id desc
    limit ${DOCUMENTS_PAGE + 1}
  `;
  const shown = await toRows(tx, deps.sealer, rows.slice(0, DOCUMENTS_PAGE));
  const last = shown.at(-1);
  return {
    documents: shown,
    next:
      rows.length > DOCUMENTS_PAGE && last !== undefined
        ? { createdAt: last.createdAt.toISOString(), id: last.id }
        : null,
  };
}

/** The file of a document, audited. The route makes the link after this commits. */
export async function openDocumentIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<{ fileId: string } | null> {
  if (!isUuid(input.id)) {
    return null;
  }
  const rows = await tx<{ file_id: string }[]>`
    select file_id::text as file_id from app.record_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: RECORD_AUDIT.documentOpened,
    purpose: RECORD_AUDIT.documentOpened,
    targetIds: [input.id],
  });
  return { fileId: row.file_id };
}

/** Removes a document and discards its file. The caller purges the file after commit. */
export async function removeDocumentIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard">,
  scope: RecordsScope,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<{ fileId: string } | null> {
  if (!isUuid(input.id)) {
    return null;
  }
  const rows = await tx<{ file_id: string }[]>`
    delete from app.record_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
    returning file_id::text as file_id
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  await files.discard(tx, scope, row.file_id);
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: RECORD_AUDIT.documentRemoved,
    purpose: RECORD_AUDIT.documentRemoved,
    targetIds: [input.id],
  });
  return { fileId: row.file_id };
}
