import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";

import { VolunteersError } from "../domain/error.js";
import {
  DOCUMENTS_PAGE,
  MAX_DOCUMENTS,
  MAX_DOCUMENTS_AT_ONCE,
  cleanFileName,
} from "../domain/volunteer.js";
import { VOLUNTEER_AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import { SEAL_LABELS } from "./labels.js";
import type { VolunteersScope, VolunteersSealer } from "./ports.js";
import { lockWritableVolunteer, shownNamesIn } from "./volunteers.js";

// The files of a volunteer. The row holds the uploader's name sealed under the community key; the
// file itself is the files service's. Every query names the organisation and community.

const PURPOSE = "volunteer_document" as const;

export interface DocumentRow {
  readonly id: string;
  readonly volunteerId: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly createdAt: Date;
}

export interface ListedDocument extends DocumentRow {
  readonly volunteerName: string;
}

/** Where the next page starts: the last row of this one. */
export interface DocumentCursor {
  readonly createdAt: string;
  readonly id: string;
}

interface DbDocument {
  id: string;
  volunteer_id: string;
  name: Uint8Array;
  content_type: string;
  size_bytes: number;
  created_at: Date;
}

async function toRows(
  tx: AppTransaction,
  sealer: VolunteersSealer,
  rows: readonly DbDocument[],
): Promise<DocumentRow[]> {
  if (rows.length === 0) {
    return [];
  }
  const session = await sealer.openExisting(tx);
  if (session === null) {
    throw new VolunteersError("unavailable");
  }
  const out: DocumentRow[] = [];
  for (const row of rows) {
    out.push({
      id: row.id,
      volunteerId: row.volunteer_id,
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
 * Attaches uploaded files to a volunteer, all or none: at most 10 at once and 20 in all. The staff
 * member says they hold no child's details. The route ran `files.prepareAttach` for each first.
 */
export async function addDocumentsIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer; readonly files: Pick<FilesService, "claimForAttach"> },
  scope: VolunteersScope,
  input: {
    readonly actorUserId: string;
    readonly volunteerId: string;
    readonly documents: readonly { readonly fileId: string; readonly name: string }[];
    readonly noChildDetails: boolean;
    readonly now: Date;
  },
): Promise<{ ids: string[] }> {
  const documents = input.documents.map((document) => ({
    fileId: document.fileId.toLowerCase(),
    name: cleanFileName(document.name),
  }));
  if (
    input.noChildDetails !== true ||
    documents.length < 1 ||
    documents.length > MAX_DOCUMENTS_AT_ONCE ||
    documents.some((document) => !isUuid(document.fileId) || document.name === null) ||
    new Set(documents.map((document) => document.fileId)).size !== documents.length
  ) {
    throw new VolunteersError("invalid_input");
  }
  // The volunteer's row lock makes two adds count each other.
  const volunteer = await lockWritableVolunteer(tx, input.volunteerId);
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n from app.volunteer_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and volunteer_id = ${volunteer.id}::uuid
  `;
  if ((count?.n ?? 0) + documents.length > MAX_DOCUMENTS) {
    throw new VolunteersError("limit_reached");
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
        insert into app.volunteer_documents
          (org_id, community_id, id, volunteer_id, file_id, name, created_by, created_at)
        values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${id}::uuid, ${volunteer.id}::uuid, ${document.fileId}::uuid, ${Buffer.from(name)},
          ${input.actorUserId}::uuid, ${input.now})
      `;
    } catch (error) {
      const e = error as { code?: string; constraint_name?: string } | null;
      if (e?.code === "23505" && e.constraint_name === "volunteer_documents_file_id_unique") {
        throw new VolunteersError("file_in_use");
      }
      throw error;
    }
    ids.push(id);
  }
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: VOLUNTEER_AUDIT.documentAdded,
    purpose: VOLUNTEER_AUDIT.documentAdded,
    targetIds: [volunteer.id, ...ids],
  });
  return { ids };
}

/** One volunteer's documents, newest first. Null when there is no volunteer to show. */
export async function listVolunteerDocumentsIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: { readonly volunteerId: string },
): Promise<DocumentRow[] | null> {
  if (!isUuid(input.volunteerId) || !(await shownNamesIn(tx, deps)).has(input.volunteerId)) {
    return null;
  }
  const rows = await tx<DbDocument[]>`
    select d.id::text as id, d.volunteer_id::text as volunteer_id, d.name, f.content_type,
      f.size_bytes::int as size_bytes, d.created_at
    from app.volunteer_documents d
    join app.files f
      on f.org_id = d.org_id and f.community_id = d.community_id and f.id = d.file_id
    where d.org_id = current_setting('app.org_id')::uuid
      and d.community_id = current_setting('app.community_id')::uuid
      and d.volunteer_id = ${input.volunteerId}::uuid
    order by d.created_at desc, d.id desc
  `;
  return toRows(tx, deps.sealer, rows);
}

/**
 * Every shown volunteer's documents, newest first, 50 a page. The search is on the volunteer's name,
 * matched here: a name kept only on a check is encrypted.
 */
export async function listDocumentsIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: { readonly search?: string | undefined; readonly cursor?: DocumentCursor | undefined },
): Promise<{ documents: ListedDocument[]; next: DocumentCursor | null }> {
  if (
    input.cursor !== undefined &&
    (!isUuid(input.cursor.id) || Number.isNaN(Date.parse(input.cursor.createdAt)))
  ) {
    throw new VolunteersError("invalid_input");
  }
  const names = await shownNamesIn(tx, deps);
  const search = input.search?.trim().toLowerCase() ?? "";
  const wanted = [...names].filter(([, name]) => name.toLowerCase().includes(search));
  const after = input.cursor === undefined ? null : new Date(input.cursor.createdAt);
  const afterId = input.cursor?.id ?? null;
  const rows = await tx<DbDocument[]>`
    select d.id::text as id, d.volunteer_id::text as volunteer_id, d.name, f.content_type,
      f.size_bytes::int as size_bytes, d.created_at
    from app.volunteer_documents d
    join app.files f
      on f.org_id = d.org_id and f.community_id = d.community_id and f.id = d.file_id
    where d.org_id = current_setting('app.org_id')::uuid
      and d.community_id = current_setting('app.community_id')::uuid
      and d.volunteer_id = any(${wanted.map(([id]) => id)}::uuid[])
      and (${after}::timestamptz is null or (d.created_at, d.id) < (${after}, ${afterId}::uuid))
    order by d.created_at desc, d.id desc
    limit ${DOCUMENTS_PAGE + 1}
  `;
  const shown = await toRows(tx, deps.sealer, rows.slice(0, DOCUMENTS_PAGE));
  const last = shown.at(-1);
  return {
    documents: shown.map((row) => ({ ...row, volunteerName: names.get(row.volunteerId) ?? "" })),
    next:
      rows.length > DOCUMENTS_PAGE && last !== undefined
        ? { createdAt: last.createdAt.toISOString(), id: last.id }
        : null,
  };
}

/** The file of a document, audited. The route makes the link after this commits. */
export async function openDocumentIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: { readonly actorUserId: string; readonly id: string },
): Promise<{ fileId: string } | null> {
  if (!isUuid(input.id)) {
    return null;
  }
  const [row] = await tx<{ file_id: string; volunteer_id: string }[]>`
    select file_id::text as file_id, volunteer_id::text as volunteer_id
    from app.volunteer_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  if (row === undefined || !(await shownNamesIn(tx, deps)).has(row.volunteer_id)) {
    return null;
  }
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: VOLUNTEER_AUDIT.documentOpened,
    purpose: VOLUNTEER_AUDIT.documentOpened,
    targetIds: [input.id],
  });
  return { fileId: row.file_id };
}

/** Removes a document and discards its file. The caller purges the file after commit. */
export async function removeDocumentIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard">,
  scope: VolunteersScope,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<{ fileId: string } | null> {
  if (!isUuid(input.id)) {
    return null;
  }
  const [found] = await tx<{ volunteer_id: string }[]>`
    select volunteer_id::text as volunteer_id from app.volunteer_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  if (found === undefined) {
    return null;
  }
  try {
    await lockWritableVolunteer(tx, found.volunteer_id);
  } catch (error) {
    // A volunteer that is not shown has no document to speak of.
    if (error instanceof VolunteersError && error.code === "not_found") {
      return null;
    }
    throw error;
  }
  const [row] = await tx<{ file_id: string }[]>`
    delete from app.volunteer_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
    returning file_id::text as file_id
  `;
  if (row === undefined) {
    return null;
  }
  await files.discard(tx, scope, row.file_id);
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: VOLUNTEER_AUDIT.documentRemoved,
    purpose: VOLUNTEER_AUDIT.documentRemoved,
    targetIds: [input.id],
  });
  return { fileId: row.file_id };
}
