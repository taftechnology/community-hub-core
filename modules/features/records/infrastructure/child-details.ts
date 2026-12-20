import type { AppTransaction } from "@community-hub/db";

import { SEAL_LABELS } from "./labels.js";
import type { RecordsSealSession } from "./ports.js";

// The one file that seals and opens a request's own key (ADR 0042 point 2). Its callers are pinned
// by a test: the member reads (`member.ts`, a request's author reading their own request), the
// create path, and the Community Admin's View (`child-view.ts`). The staff list and the sheet read
// never import it, so no staff route can open a child's details by accident.

export interface ChildDetails {
  readonly documentType: string;
  readonly person: string;
  readonly purpose: string | null;
}

export interface RequestKeyRecord {
  readonly keyId: string;
  readonly parentKeyId: string;
  readonly wrapped: Uint8Array;
}

/** Reads one request's wrapped key in the caller's transaction. */
export async function readRequestKeyIn(
  tx: AppTransaction,
  requestId: string,
): Promise<RequestKeyRecord | null> {
  const rows = await tx<{ id: string; parent_key_id: string; wrapped: Uint8Array }[]>`
    select k.id::text as id, k.parent_key_id::text as parent_key_id, k.wrapped
    from app.certificate_request_keys k
    where k.org_id = current_setting('app.org_id')::uuid
      and k.community_id = current_setting('app.community_id')::uuid
      and k.request_id = ${requestId}::uuid
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { keyId: row.id, parentKeyId: row.parent_key_id, wrapped: new Uint8Array(row.wrapped) };
}

export async function sealChildDetails(
  session: RecordsSealSession,
  requestId: string,
  details: ChildDetails,
) {
  return session.sealUnderNewSubmissionKey({
    submissionId: requestId,
    label: SEAL_LABELS.child,
    value: JSON.stringify({
      documentType: details.documentType,
      person: details.person,
      purpose: details.purpose,
    }),
  });
}

/** Opens a child's `child_details` with the request's own key. */
export async function openChildDetails(
  session: RecordsSealSession,
  requestId: string,
  key: RequestKeyRecord,
  sealed: Uint8Array,
): Promise<ChildDetails> {
  const text = await session.openUnderSubmissionKey({
    submissionId: requestId,
    keyId: key.keyId,
    parentKeyId: key.parentKeyId,
    wrapped: key.wrapped,
    label: SEAL_LABELS.child,
    bytes: new Uint8Array(sealed),
  });
  const parsed = JSON.parse(text) as Partial<Record<keyof ChildDetails, unknown>>;
  return {
    documentType: typeof parsed.documentType === "string" ? parsed.documentType : "",
    person: typeof parsed.person === "string" ? parsed.person : "",
    purpose: typeof parsed.purpose === "string" ? parsed.purpose : null,
  };
}
