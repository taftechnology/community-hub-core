import { appendAuditEvent, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";

import { AUDIT, CHILD_FIELD_AUDIT_IDS } from "./audit.js";
import { openChildDetails, readRequestKeyIn } from "./child-details.js";
import { isUuid } from "./ids.js";
import type { RecordsScope, RecordsSealer } from "./ports.js";

// A Community Admin's View of one field of one child's certificate request, and the open of a child's
// PDF (ADR 0017, ADR 0042 point 2). This file and `member.ts` are the only callers of the request key's
// opener. It is reached only through the `records/child-view` entry, which one route file imports.
// The route runs the steps in this order, with the identity service's fresh-check consume between
// them, exactly as the forms View does:
//
//   1. prepareChildView: the role (refused with a denial row), then whether the request is a child's.
//      Nothing is opened or used up.
//   2. consume the fresh factor (identity).
//   3. openChildField: the role again, then the one field, then one audit row.
//
// Nothing here throws for a refusal: a refusal is returned, so the route answers from inside its
// transaction callback and a denial row commits.

export const CHILD_FIELDS = ["documentType", "person", "purpose"] as const;
export type ChildField = (typeof CHILD_FIELDS)[number];

export type ChildViewRefusal = "forbidden" | "not_found" | "fresh_required";

export interface ChildViewAccess {
  /** True for a Community Admin of this community. */
  allowed(tx: AppTransaction, userId: string): Promise<boolean>;
}

export interface ChildViewInput {
  readonly actorUserId: string;
  readonly requestId: string;
  readonly field: ChildField;
}

export type ChildViewResult =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly refusal: ChildViewRefusal };

/** One ids-only audit row per View or open, and a denial row per refusal. Never a value. */
export async function finishChildView(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly requestId: string;
    readonly field?: ChildField;
  },
  outcome: "viewed" | "pdf_opened" | "denied",
): Promise<void> {
  const action =
    outcome === "viewed"
      ? AUDIT.childFieldViewed
      : outcome === "pdf_opened"
        ? AUDIT.childPdfOpened
        : AUDIT.denied;
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action,
    purpose: AUDIT.childViewPurpose,
    // A malformed id names nothing; the audit row still records the refusal.
    targetIds: !isUuid(input.requestId)
      ? []
      : outcome === "viewed" && input.field !== undefined
        ? [input.requestId, CHILD_FIELD_AUDIT_IDS[input.field]]
        : [input.requestId],
  });
}

async function refuseUnlessAllowed(
  tx: AppTransaction,
  access: ChildViewAccess,
  input: ChildViewInput,
): Promise<boolean> {
  if (await access.allowed(tx, input.actorUserId)) {
    return false;
  }
  await finishChildView(tx, input, "denied");
  return true;
}

async function isChildsRequestIn(tx: AppTransaction, requestId: string): Promise<boolean> {
  if (!isUuid(requestId)) {
    return false;
  }
  const rows = await tx<{ id: string }[]>`
    select id::text as id from app.certificate_requests
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${requestId}::uuid
      and is_child = true
  `;
  return rows[0] !== undefined;
}

export async function prepareChildView(
  tx: AppTransaction,
  access: ChildViewAccess,
  input: ChildViewInput,
): Promise<ChildViewRefusal | null> {
  // The role comes before every lookup, so a caller who is not allowed gets one answer whether the
  // id is missing, an adult's or a child's.
  if (await refuseUnlessAllowed(tx, access, input)) {
    return "forbidden";
  }
  if (!(await isChildsRequestIn(tx, input.requestId))) {
    await finishChildView(tx, input, "denied");
    return "not_found";
  }
  return null;
}

export async function openChildField(
  tx: AppTransaction,
  deps: { readonly access: ChildViewAccess; readonly sealer: RecordsSealer },
  input: ChildViewInput,
): Promise<ChildViewResult> {
  // The role again: the check was used up between the two calls, and the grant may be gone.
  if (await refuseUnlessAllowed(tx, deps.access, input)) {
    return { ok: false, refusal: "forbidden" };
  }
  const rows = isUuid(input.requestId)
    ? await tx<{ child_details: Uint8Array | null }[]>`
        select child_details from app.certificate_requests
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${input.requestId}::uuid
          and is_child = true
      `
    : [];
  const sealed = rows[0]?.child_details ?? null;
  const key = sealed === null ? null : await readRequestKeyIn(tx, input.requestId);
  const session = sealed === null || key === null ? null : await deps.sealer.openExisting(tx);
  if (sealed === null || key === null || session === null) {
    // Deleted or cancelled since the first call: the answer of a request never there.
    await finishChildView(tx, input, "denied");
    return { ok: false, refusal: "not_found" };
  }
  const details = await openChildDetails(session, input.requestId, key, sealed);
  const value =
    input.field === "documentType"
      ? details.documentType
      : input.field === "person"
        ? details.person
        : details.purpose;
  // One row per View, after the value was read. If this append fails the transaction rolls back and
  // no value leaves.
  await finishChildView(tx, input, "viewed");
  return { ok: true, value };
}

export interface OpenPdfDeps {
  readonly files: Pick<FilesService, "openUrl">;
  readonly access: ChildViewAccess;
  /** Uses up the caller's fresh second factor in this transaction. False when there is none. */
  readonly consumeFreshFactor: (tx: AppTransaction) => Promise<boolean>;
}

export type OpenPdfResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly refusal: ChildViewRefusal };

/**
 * A five-minute inline link to a request's PDF. For an adult's request, one audit row. For a child's
 * request the module itself refuses unless the caller is a Community Admin (a denial row) and has a
 * fresh second factor, which it uses up here, so no route can skip either check.
 */
export async function openPdfIn(
  tx: AppTransaction,
  deps: OpenPdfDeps,
  scope: RecordsScope,
  input: { readonly actorUserId: string; readonly requestId: string },
): Promise<OpenPdfResult> {
  const found = isUuid(input.requestId)
    ? await tx<{ is_child: boolean; file_id: string | null }[]>`
        select is_child, file_id::text as file_id
        from app.certificate_requests
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${input.requestId}::uuid
      `
    : [];
  const row = found[0];
  const viewInput = { ...input, field: "documentType" } satisfies ChildViewInput;
  if (row === undefined) {
    return { ok: false, refusal: "not_found" };
  }
  if (row.is_child) {
    // The role first, so a refusal uses up no factor. Then a request with no PDF, so that
    // answer uses up none either.
    if (await refuseUnlessAllowed(tx, deps.access, viewInput)) {
      return { ok: false, refusal: "forbidden" };
    }
    if (row.file_id === null) {
      return { ok: false, refusal: "not_found" };
    }
    if (!(await deps.consumeFreshFactor(tx))) {
      return { ok: false, refusal: "fresh_required" };
    }
  }
  if (row.file_id === null) {
    return { ok: false, refusal: "not_found" };
  }
  const url = await deps.files.openUrl(scope, row.file_id, "inline");
  if (row.is_child) {
    await finishChildView(tx, input, "pdf_opened");
  } else {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: input.actorUserId,
      action: AUDIT.pdfOpened,
      purpose: AUDIT.pdfOpened,
      targetIds: [input.requestId],
    });
  }
  return { ok: true, url };
}
