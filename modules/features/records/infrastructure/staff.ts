import { appendAuditEvent, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";

import { RecordsError } from "../domain/error.js";
import {
  MAX_ESTIMATED_DAYS,
  MIN_ESTIMATED_DAYS,
  STAFF_LIST_LIMIT,
  isStatus,
  type CertificateStatus,
  type DeliveryMethod,
} from "../domain/request.js";
import { AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import { SEAL_LABELS } from "./labels.js";
import type { RecordsScope, RecordsSealer } from "./ports.js";

// What a staff member does with the requests. Nothing here imports `child-details.ts`: a child's
// document type, person and purpose are held under the request's own key, and the staff list, the
// sheet read and the attach, status and delete paths never open it. Only the Community Admin's View
// (`child-view.ts`) does, behind a fresh second factor.

const PURPOSE = "certificate_pdf" as const;

export interface StaffDeps {
  readonly sealer: RecordsSealer;
}

export interface StaffRequestRow {
  readonly id: string;
  readonly referenceNo: string;
  readonly isChild: boolean;
  /** An adult's request only; a child's is null and never read. */
  readonly documentType: string | null;
  readonly deliveryMethod: DeliveryMethod;
  readonly status: CertificateStatus;
  readonly estimatedDays: number;
  readonly hasPdf: boolean;
  readonly createdAt: Date;
  readonly requester: {
    readonly name: string | null;
    readonly email: string | null;
    /** True when the contact is hidden awaiting purge. */
    readonly deleted: boolean;
  };
}

export interface StaffList {
  readonly rows: StaffRequestRow[];
  readonly truncated: boolean;
  readonly stats: {
    readonly total: number;
    readonly pending: number;
    readonly processing: number;
    readonly completed: number;
  };
}

interface ListRow {
  id: string;
  reference_no: string;
  is_child: boolean;
  document_type: Uint8Array | null;
  delivery_method: DeliveryMethod;
  status: CertificateStatus;
  estimated_days: number;
  has_pdf: boolean;
  created_at: Date;
  contact_id: string;
  given_name: string | null;
  family_name: string | null;
  email: Uint8Array | null;
  deleted_at: Date | null;
  is_minor: boolean | null;
}

/**
 * The newest 500 requests, optionally for one status (filtered in SQL on the clear column), with the
 * counts for the stat cards. Writes one audit row with the returned ids. An adult's document type is
 * opened with the community key; a child's request has none, and its key is never opened.
 */
export async function listRequestsIn(
  tx: AppTransaction,
  deps: StaffDeps,
  input: { readonly actorUserId: string; readonly status?: CertificateStatus | undefined },
): Promise<StaffList> {
  if (input.status !== undefined && !isStatus(input.status)) {
    throw new RecordsError("invalid_input");
  }
  const status = input.status ?? null;
  const rows = await tx<ListRow[]>`
    select r.id::text as id, r.reference_no, r.is_child, r.document_type, r.delivery_method,
      r.status, r.estimated_days, r.file_id is not null as has_pdf, r.created_at,
      r.contact_id::text as contact_id, p.given_name, p.family_name, p.email, p.deleted_at,
      p.is_minor
    from app.certificate_requests r
    left join app.persons p on p.org_id = r.org_id and p.id = r.contact_id
    where r.org_id = current_setting('app.org_id')::uuid
      and r.community_id = current_setting('app.community_id')::uuid
      and (${status}::text is null or r.status = ${status})
    order by r.created_at desc, r.id desc
    limit ${STAFF_LIST_LIMIT + 1}
  `;
  const counts = await tx<{ status: string; n: string }[]>`
    select status, count(*)::text as n
    from app.certificate_requests
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    group by status
  `;
  const count = (name: string): number => Number(counts.find((c) => c.status === name)?.n ?? "0");
  const truncated = rows.length > STAFF_LIST_LIMIT;
  const shown = rows.slice(0, STAFF_LIST_LIMIT);

  const needsKey = shown.some(
    (r) => r.document_type !== null || (r.email !== null && r.is_minor !== true),
  );
  const session = needsKey ? await deps.sealer.openExisting(tx) : null;
  const out: StaffRequestRow[] = [];
  for (const row of shown) {
    const deleted = row.deleted_at !== null || row.is_minor === null;
    const minorContact = row.is_minor === true;
    let documentType: string | null = null;
    if (!row.is_child && row.document_type !== null && session !== null) {
      documentType = await session.open({
        label: SEAL_LABELS.documentType,
        rowId: row.id,
        bytes: new Uint8Array(row.document_type),
      });
    }
    let email: string | null = null;
    if (!deleted && !minorContact && row.email !== null && session !== null) {
      email = await session.open({
        label: "people.email",
        rowId: row.contact_id,
        bytes: new Uint8Array(row.email),
      });
    }
    const name =
      deleted || minorContact || row.given_name === null || row.family_name === null
        ? null
        : `${row.given_name} ${row.family_name}`;
    out.push({
      id: row.id,
      referenceNo: row.reference_no,
      isChild: row.is_child,
      documentType,
      deliveryMethod: row.delivery_method,
      status: row.status,
      estimatedDays: row.estimated_days,
      hasPdf: row.has_pdf,
      createdAt: new Date(row.created_at),
      requester: { name, email, deleted },
    });
  }
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: AUDIT.listed,
    purpose: AUDIT.listed,
    targetIds: out.map((r) => r.id),
  });
  return {
    rows: out,
    truncated,
    stats: {
      total: counts.reduce((sum, c) => sum + Number(c.n), 0),
      pending: count("PENDING"),
      processing: count("PROCESSING"),
      completed: count("COMPLETED"),
    },
  };
}

export interface AdultDetails {
  readonly id: string;
  readonly documentType: string;
  readonly person: string;
  readonly purpose: string | null;
}

/**
 * An adult's person and purpose, for the sheet. A child's request, or an id that is not there,
 * answers null: the route answers 404 for both, so an id never says which. One audit row.
 */
export async function readAdultDetailsIn(
  tx: AppTransaction,
  deps: StaffDeps,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<AdultDetails | null> {
  if (!isUuid(input.id)) {
    return null;
  }
  const rows = await tx<{ document_type: Uint8Array; details: Uint8Array }[]>`
    select document_type, details
    from app.certificate_requests
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
      and is_child = false
  `;
  const row = rows[0];
  const session = row === undefined ? null : await deps.sealer.openExisting(tx);
  if (row === undefined || session === null) {
    return null;
  }
  const documentType = await session.open({
    label: SEAL_LABELS.documentType,
    rowId: input.id,
    bytes: new Uint8Array(row.document_type),
  });
  const details = JSON.parse(
    await session.open({
      label: SEAL_LABELS.details,
      rowId: input.id,
      bytes: new Uint8Array(row.details),
    }),
  ) as { person?: unknown; purpose?: unknown };
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: AUDIT.read,
    purpose: AUDIT.read,
    targetIds: [input.id],
  });
  return {
    id: input.id,
    documentType,
    person: typeof details.person === "string" ? details.person : "",
    purpose: typeof details.purpose === "string" ? details.purpose : null,
  };
}

interface LockedRow {
  status: CertificateStatus;
  file_id: string | null;
}

async function lockRequest(tx: AppTransaction, id: string): Promise<LockedRow | null> {
  if (!isUuid(id)) {
    return null;
  }
  const rows = await tx<LockedRow[]>`
    select status, file_id::text as file_id
    from app.certificate_requests
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${id}::uuid
    for update
  `;
  return rows[0] ?? null;
}

/** Sets the status and estimated days. COMPLETED needs a PDF (`needs_pdf`); an unknown id is `not_found`. */
export async function setStatusIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly id: string;
    readonly status: CertificateStatus;
    readonly estimatedDays: number;
    readonly now: Date;
  },
): Promise<void> {
  if (
    !isStatus(input.status) ||
    !Number.isInteger(input.estimatedDays) ||
    input.estimatedDays < MIN_ESTIMATED_DAYS ||
    input.estimatedDays > MAX_ESTIMATED_DAYS
  ) {
    throw new RecordsError("invalid_input");
  }
  const row = await lockRequest(tx, input.id);
  if (row === null) {
    throw new RecordsError("not_found");
  }
  if (input.status === "COMPLETED" && row.file_id === null) {
    throw new RecordsError("needs_pdf");
  }
  await tx`
    update app.certificate_requests
    set status = ${input.status}, estimated_days = ${input.estimatedDays}, updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: AUDIT.statusChanged,
    purpose: AUDIT.statusChanged,
    targetIds: [input.id],
  });
}

/**
 * The only S3 work of an attach. Runs before the save transaction, as every attach does; a failure
 * is the files service's own error.
 */
export function prepareAttachPdf(
  files: Pick<FilesService, "prepareAttach">,
  scope: RecordsScope,
  fileId: string,
): Promise<{ fileId: string }> {
  return files.prepareAttach(scope, fileId, PURPOSE);
}

function isFileUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; constraint_name?: string } | null;
  return e?.code === "23505" && e.constraint_name === "certificate_requests_file_unique";
}

/**
 * Attaches an uploaded PDF in the save transaction: claims it, discards the earlier one, and marks
 * the request COMPLETED. The caller ran `prepareAttachPdf` first and runs `sweepStale` after commit.
 */
export async function attachPdfIn(
  tx: AppTransaction,
  files: Pick<FilesService, "claimForAttach" | "discard">,
  scope: RecordsScope,
  input: {
    readonly actorUserId: string;
    readonly id: string;
    readonly fileId: string;
    readonly now: Date;
  },
): Promise<void> {
  const row = await lockRequest(tx, input.id);
  if (row === null) {
    throw new RecordsError("not_found");
  }
  // One PDF belongs to one request: a file another request holds is refused before it is claimed.
  const held = !isUuid(input.fileId)
    ? []
    : await tx`
    select 1 from app.certificate_requests
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and file_id = ${input.fileId}::uuid
      and id <> ${input.id}::uuid
    limit 1
  `;
  if (held.length > 0) {
    throw new RecordsError("file_in_use");
  }
  await files.claimForAttach(tx, scope, input.fileId, PURPOSE);
  if (row.file_id !== null && row.file_id !== input.fileId) {
    await files.discard(tx, scope, row.file_id);
  }
  try {
    await tx`
      update app.certificate_requests
      set file_id = ${input.fileId}::uuid, status = 'COMPLETED', updated_at = ${input.now}
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${input.id}::uuid
    `;
  } catch (error) {
    // A concurrent attach of the same file to another request loses on the unique constraint.
    if (isFileUniqueViolation(error)) {
      throw new RecordsError("file_in_use");
    }
    throw error;
  }
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: AUDIT.pdfAttached,
    purpose: AUDIT.pdfAttached,
    targetIds: [input.id, input.fileId],
  });
}

/** Deletes a request: discards its PDF, deletes the row (the key cascades). The caller sweeps after commit. */
export async function deleteRequestIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard">,
  scope: RecordsScope,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<boolean> {
  const row = await lockRequest(tx, input.id);
  if (row === null) {
    return false;
  }
  if (row.file_id !== null) {
    await files.discard(tx, scope, row.file_id);
  }
  await tx`
    delete from app.certificate_requests
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: AUDIT.deleted,
    purpose: AUDIT.deleted,
    targetIds: [input.id],
  });
  return true;
}
