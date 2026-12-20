import { randomBytes } from "node:crypto";

import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import { readRequesterFamilyIn } from "@community-hub/people";

import { isAdultsRequest } from "../domain/decision.js";
import { RecordsError } from "../domain/error.js";
import {
  CANCELLABLE_STATUSES,
  DEFAULT_ESTIMATED_DAYS,
  HISTORY_LIMIT,
  newReference,
  type CertificateInput,
  type CertificateStatus,
} from "../domain/request.js";
import { AUDIT } from "./audit.js";
import { openChildDetails, sealChildDetails } from "./child-details.js";
import { SEAL_LABELS } from "./labels.js";
import type { RecordsScope, RecordsSealer } from "./ports.js";

// What a parishioner does with their own requests: make one, read them back, cancel one. Every query
// is bound to the community by the transaction and to the requester's contact by `contact_id`, never
// by an email address.

const REFERENCE_ATTEMPTS = 5;

export interface MemberDeps {
  readonly sealer: RecordsSealer;
  readonly now?: () => Date;
  readonly random?: (length: number) => Uint8Array;
}

export interface CreatedRequest {
  readonly id: string;
  readonly referenceNo: string;
  readonly status: "PENDING";
  readonly estimatedDays: number;
  /** True when the server sealed the request as a child's. Not sent to the app. */
  readonly isChild: boolean;
}

function isReferenceClash(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const e = error as { code?: unknown; constraint_name?: unknown };
  return e.code === "23505" && e.constraint_name === "certificate_requests_reference_unique";
}

/**
 * Makes one request in the transaction the caller opened. The child decision, the sealing and the
 * insert are one unit; the audit row is ids only. After five reference clashes it gives up
 * (`unavailable`, which the route answers 503).
 */
export async function createRequestIn(
  tx: AppTransaction,
  deps: MemberDeps,
  input: CertificateInput & { readonly contactId: string; readonly userId: string },
): Promise<CreatedRequest> {
  const now = deps.now?.() ?? new Date();
  const random = deps.random ?? ((length: number) => randomBytes(length));
  const family = await readRequesterFamilyIn(tx, input.contactId);
  const isChild = !isAdultsRequest(input.person, family);
  const session = await deps.sealer.openOrCreate(tx);
  const id = newId();

  let documentType: Uint8Array | null = null;
  let details: Uint8Array | null = null;
  let childDetails: Uint8Array | null = null;
  let childKey: { keyId: string; parentKeyId: string; wrapped: Uint8Array } | null = null;
  if (isChild) {
    const sealed = await sealChildDetails(session, id, {
      documentType: input.documentType,
      person: input.person,
      purpose: input.purpose,
    });
    childDetails = sealed.ciphertext;
    childKey = { keyId: sealed.keyId, parentKeyId: sealed.parentKeyId, wrapped: sealed.wrapped };
  } else {
    documentType = await session.seal({
      rowId: id,
      label: SEAL_LABELS.documentType,
      value: input.documentType,
    });
    details = await session.seal({
      rowId: id,
      label: SEAL_LABELS.details,
      value: JSON.stringify({ person: input.person, purpose: input.purpose }),
    });
  }
  const bytes = (value: Uint8Array | null): Buffer | null =>
    value === null ? null : Buffer.from(value);

  for (let attempt = 1; attempt <= REFERENCE_ATTEMPTS; attempt += 1) {
    const reference = newReference(random);
    try {
      await tx.savepoint("certificate_request", async (sp) => {
        await sp`
          insert into app.certificate_requests (
            org_id, community_id, id, reference_no, contact_id, user_id, is_child,
            document_type, details, child_details, delivery_method, status, estimated_days,
            created_at, updated_at
          ) values (
            current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
            ${id}::uuid, ${reference}, ${input.contactId}::uuid, ${input.userId}::uuid, ${isChild},
            ${bytes(documentType)}, ${bytes(details)}, ${bytes(childDetails)}, ${input.delivery},
            'PENDING', ${DEFAULT_ESTIMATED_DAYS}, ${now}, ${now}
          )
        `;
      });
    } catch (error) {
      if (isReferenceClash(error)) {
        continue;
      }
      throw error;
    }
    if (childKey !== null) {
      await tx`
        insert into app.certificate_request_keys (
          org_id, community_id, id, request_id, wrapped, key_version, parent_key_id
        ) values (
          current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${childKey.keyId}::uuid, ${id}::uuid, ${Buffer.from(childKey.wrapped)}, '1',
          ${childKey.parentKeyId}::uuid
        )
      `;
    }
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: input.userId,
      action: AUDIT.created,
      purpose: AUDIT.created,
      targetIds: [id, input.contactId],
    });
    return {
      id,
      referenceNo: reference,
      status: "PENDING",
      estimatedDays: DEFAULT_ESTIMATED_DAYS,
      isChild,
    };
  }
  throw new RecordsError("unavailable");
}

export interface MemberRequest {
  readonly id: string;
  readonly referenceNo: string;
  readonly documentType: string;
  readonly person: string;
  readonly status: CertificateStatus;
  readonly estimatedDays: number;
  readonly fileId: string | null;
  readonly createdAt: Date;
}

interface MemberRow {
  id: string;
  reference_no: string;
  is_child: boolean;
  document_type: Uint8Array | null;
  details: Uint8Array | null;
  child_details: Uint8Array | null;
  status: CertificateStatus;
  estimated_days: number;
  file_id: string | null;
  created_at: Date;
  key_id: string | null;
  parent_key_id: string | null;
  wrapped: Uint8Array | null;
}

/**
 * The requester's own requests, newest first, at most 200. The author reads every request in full,
 * a child's included (ADR 0042 point 3): the child's key is opened here only for the contact whose
 * `contact_id` the query matched.
 */
export async function listMemberRequestsIn(
  tx: AppTransaction,
  deps: Pick<MemberDeps, "sealer">,
  contactId: string,
): Promise<MemberRequest[]> {
  const rows = await tx<MemberRow[]>`
    select r.id::text as id, r.reference_no, r.is_child, r.document_type, r.details, r.child_details,
      r.status, r.estimated_days, r.file_id::text as file_id, r.created_at,
      k.id::text as key_id, k.parent_key_id::text as parent_key_id, k.wrapped
    from app.certificate_requests r
    left join app.certificate_request_keys k
      on k.org_id = r.org_id and k.community_id = r.community_id and k.request_id = r.id
    where r.org_id = current_setting('app.org_id')::uuid
      and r.community_id = current_setting('app.community_id')::uuid
      and r.contact_id = ${contactId}::uuid
    order by r.created_at desc, r.id desc
    limit ${HISTORY_LIMIT}
  `;
  if (rows.length === 0) {
    return [];
  }
  const session = await deps.sealer.openExisting(tx);
  if (session === null) {
    throw new RecordsError("unavailable");
  }
  const out: MemberRequest[] = [];
  for (const row of rows) {
    let documentType: string;
    let person: string;
    if (row.is_child) {
      if (
        row.child_details === null ||
        row.key_id === null ||
        row.parent_key_id === null ||
        row.wrapped === null
      ) {
        throw new RecordsError("unavailable");
      }
      const opened = await openChildDetails(
        session,
        row.id,
        { keyId: row.key_id, parentKeyId: row.parent_key_id, wrapped: new Uint8Array(row.wrapped) },
        row.child_details,
      );
      documentType = opened.documentType;
      person = opened.person;
    } else {
      if (row.document_type === null || row.details === null) {
        throw new RecordsError("unavailable");
      }
      documentType = await session.open({
        label: SEAL_LABELS.documentType,
        rowId: row.id,
        bytes: new Uint8Array(row.document_type),
      });
      const details = JSON.parse(
        await session.open({
          label: SEAL_LABELS.details,
          rowId: row.id,
          bytes: new Uint8Array(row.details),
        }),
      ) as { person?: unknown };
      person = typeof details.person === "string" ? details.person : "";
    }
    out.push({
      id: row.id,
      referenceNo: row.reference_no,
      documentType,
      person,
      status: row.status,
      estimatedDays: row.estimated_days,
      fileId: row.file_id,
      createdAt: new Date(row.created_at),
    });
  }
  return out;
}

/** The status and file of one of the requester's own requests, locked for the change that follows. */
export async function readMemberRequestForUpdateIn(
  tx: AppTransaction,
  contactId: string,
  requestId: string,
): Promise<{ status: CertificateStatus; fileId: string | null } | null> {
  const rows = await tx<{ status: CertificateStatus; file_id: string | null }[]>`
    select status, file_id::text as file_id
    from app.certificate_requests
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and contact_id = ${contactId}::uuid
      and id = ${requestId}::uuid
    for update
  `;
  const row = rows[0];
  return row === undefined ? null : { status: row.status, fileId: row.file_id };
}

export type CancelOutcome = "cancelled" | "not_found" | "not_cancellable";

/**
 * Cancels one of the requester's own requests: locks it, refuses a status past PROCESSING, marks its
 * PDF discarded, deletes the row (its key goes with it), writes one ids-only audit row. The caller
 * runs `sweepStale` after commit.
 */
export async function cancelRequestIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard">,
  scope: RecordsScope,
  input: { readonly contactId: string; readonly userId: string; readonly requestId: string },
): Promise<CancelOutcome> {
  const row = await readMemberRequestForUpdateIn(tx, input.contactId, input.requestId);
  if (row === null) {
    return "not_found";
  }
  if (!CANCELLABLE_STATUSES.includes(row.status)) {
    return "not_cancellable";
  }
  if (row.fileId !== null) {
    await files.discard(tx, scope, row.fileId);
  }
  await tx`
    delete from app.certificate_requests
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and contact_id = ${input.contactId}::uuid
      and id = ${input.requestId}::uuid
  `;
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.userId,
    action: AUDIT.cancelled,
    purpose: AUDIT.cancelled,
    targetIds: [input.requestId, input.contactId],
  });
  return "cancelled";
}
