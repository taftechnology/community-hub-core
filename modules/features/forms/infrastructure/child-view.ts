import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { answerableFields, type FormDefinition } from "../domain/field-types.js";
import type { FormSealer } from "./ports.js";
import { SEAL_LABELS, readSubmissionKeyIn } from "./submissions.js";

// A Community Admin's View of one field of one child's form submission (ADR 0017, spec "Per-field
// View"). This file is the only caller of the submission key's opener for a form, and it is reached
// only through the `forms/child-view` entry, which one route file imports (a boundary test pins
// both). The route runs the steps in this order, with the identity service's fresh-check consume
// between them, exactly as the people View does:
//
//   1. prepareChildView: the role (refused with a denial row), then whether the submission is a
//      child's and the field is one of its version's questions. Nothing is opened or used up.
//   2. consumeFreshFactor (identity).
//   3. openChildField: the role again, then the one field, then one audit row.
//
// A child's file attachment (Task 19, ADR 0035, spec D3) runs the same steps with its own purpose:
// prepareChildAttachment (role, then the file is a live, ready file of the child's field), the
// consume, then openChildAttachment (role again, the same lookup, then one audit row). The link is
// signed by the route after the audit row commits.
//
// Nothing here throws for a refusal: a refusal is returned, so the route answers from inside its
// transaction callback and a denial row commits. An error that left the callback would roll it back.

const DENIED = "forms.permission.denied";
const FIELD_VIEWED = "forms.child_field.viewed";
const ATTACHMENT_OPENED = "forms.child_attachment.opened";
const PURPOSE = "forms.child_view.field";
/** The purpose of a child's attachment open, and of its denial rows (registered in forms/public). */
export const CHILD_ATTACHMENT_PURPOSE = "forms.child_view.attachment";

export type ChildViewRefusal = "forbidden" | "not_found";

export interface ChildViewAccess {
  /** True for a Community Admin of this community who also holds `enquiries.view`. */
  allowed(tx: AppTransaction, userId: string): Promise<boolean>;
}

export interface ChildViewInput {
  readonly actorUserId: string;
  readonly submissionId: string;
  readonly fieldKey: string;
}

export type ChildViewResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly refusal: ChildViewRefusal };

/**
 * One file field of one child's submission, ready to be opened: the ids and the verified facts the
 * route needs for the link's name. Never the visitor's name (it is in the sealed answer only).
 */
export interface ChildAttachment {
  readonly reference: string;
  /** The field's place among the answerable questions, from 1: it numbers the download name. */
  readonly fieldNumber: number;
  readonly fileId: string;
  readonly contentType: string;
}

export type ChildAttachmentResult =
  | ({ readonly ok: true } & ChildAttachment)
  | { readonly ok: false; readonly refusal: ChildViewRefusal };

/**
 * The attachment lookup of one file field of one submission. The community predicate is written in
 * the statement (pin 51b reads it), and a link counts only while its submission is live: a released
 * link has no submission id, so the join finds nothing. Parameters: $1 the submission id, $2 the field key.
 */
export const CHILD_ATTACHMENT_SQL = `
  select s.reference, s.is_minor, v.definition,
         l.file_id::text as file_id, f.content_type, f.status as file_status
  from app.form_submissions s
  join app.form_versions v
    on v.org_id = s.org_id and v.community_id = s.community_id and v.id = s.version_id
  left join app.form_submission_files l
    on l.org_id = s.org_id and l.community_id = s.community_id
   and l.submission_id = s.id and l.field_key = $2::uuid
  left join app.files f
    on f.org_id = l.org_id and f.community_id = l.community_id and f.id = l.file_id
  where s.org_id = current_setting('app.org_id')::uuid
    and s.community_id = current_setting('app.community_id')::uuid
    and s.id = $1::uuid`;

/**
 * The one place that appends this View's audit rows: one ids-only row per View, and a denial row
 * per refusal. Ids are the submission and the field key; never a value.
 */
export async function finishChildView(
  tx: AppTransaction,
  input: ChildViewInput,
  outcome: "viewed" | "denied",
  purpose: string = PURPOSE,
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: outcome === "viewed" ? FIELD_VIEWED : DENIED,
    purpose,
    targetIds: outcome === "viewed" ? [input.submissionId, input.fieldKey] : [input.submissionId],
  });
}

/**
 * The denial row for a View the fresh-check consume refused (no fresh second factor, or a recovery
 * session). ADR 0017: a refused View is audited. The route calls this in its own transaction after
 * the consume and answers as before; ids only, the submission, never a field key or a value.
 */
export async function recordChildViewFactorRefusal(
  tx: AppTransaction,
  input: ChildViewInput,
  purpose: string = PURPOSE,
): Promise<void> {
  await finishChildView(tx, input, "denied", purpose);
}

async function refuseUnlessAllowed(
  tx: AppTransaction,
  access: ChildViewAccess,
  input: ChildViewInput,
  purpose: string = PURPOSE,
): Promise<boolean> {
  if (await access.allowed(tx, input.actorUserId)) {
    return false;
  }
  await finishChildView(tx, input, "denied", purpose);
  return true;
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
  const rows = await tx<{ definition: FormDefinition }[]>`
    select v.definition
    from app.form_submissions s
    join app.form_versions v
      on v.org_id = s.org_id and v.community_id = s.community_id and v.id = s.version_id
    where s.org_id = current_setting('app.org_id')::uuid
      and s.community_id = current_setting('app.community_id')::uuid
      and s.id = ${input.submissionId}::uuid
      and s.is_minor = true
  `;
  const row = rows[0];
  // The field has to be a question of the version the child answered, not of the current one.
  if (
    row === undefined ||
    !answerableFields(row.definition).some((f) => f.key === input.fieldKey)
  ) {
    // A refusal for an id that is not a child's, or a field that is not in its version, leaves one
    // ids-only denial row too: the same shape as the role refusal, with no field value.
    await finishChildView(tx, input, "denied");
    return "not_found";
  }
  return null;
}

/**
 * The lookup behind a child's attachment: the submission must be a child's, the field a file field
 * of its version, and a link must be live with a `ready` file. Anything else is null, which the
 * caller answers as the uniform 404 (a not-ready or released file is one of these).
 */
async function lookupChildAttachment(
  tx: AppTransaction,
  input: ChildViewInput,
): Promise<ChildAttachment | null> {
  const rows = await tx.unsafe<
    {
      reference: string;
      is_minor: boolean;
      definition: FormDefinition;
      file_id: string | null;
      content_type: string | null;
      file_status: string | null;
    }[]
  >(CHILD_ATTACHMENT_SQL, [input.submissionId, input.fieldKey]);
  const row = rows[0];
  if (row === undefined || !row.is_minor) {
    return null;
  }
  const fields = answerableFields(row.definition);
  const index = fields.findIndex((field) => field.key === input.fieldKey);
  const field = fields[index];
  if (field === undefined || field.type !== "file") {
    return null;
  }
  if (row.file_id === null || row.content_type === null || row.file_status !== "ready") {
    return null;
  }
  return {
    reference: row.reference,
    fieldNumber: index + 1,
    fileId: row.file_id,
    contentType: row.content_type,
  };
}

/**
 * Transaction A of a child's attachment open: the role first (a refusal writes its denial row and
 * uses nothing up), then the lookup (a 404 writes its denial row, A5). Returns the refusal, or null.
 */
export async function prepareChildAttachment(
  tx: AppTransaction,
  access: ChildViewAccess,
  input: ChildViewInput,
): Promise<ChildViewRefusal | null> {
  if (await refuseUnlessAllowed(tx, access, input, CHILD_ATTACHMENT_PURPOSE)) {
    return "forbidden";
  }
  if ((await lookupChildAttachment(tx, input)) === null) {
    await finishChildView(tx, input, "denied", CHILD_ATTACHMENT_PURPOSE);
    return "not_found";
  }
  return null;
}

/**
 * Transaction B of a child's attachment open: the role again, the same lookup, then one ids-only
 * `forms.child_attachment.opened` row. The row is written before the route signs anything; a failed
 * write throws, so no link is made.
 */
export async function openChildAttachment(
  tx: AppTransaction,
  access: ChildViewAccess,
  input: ChildViewInput,
): Promise<ChildAttachmentResult> {
  if (await refuseUnlessAllowed(tx, access, input, CHILD_ATTACHMENT_PURPOSE)) {
    return { ok: false, refusal: "forbidden" };
  }
  const found = await lookupChildAttachment(tx, input);
  if (found === null) {
    await finishChildView(tx, input, "denied", CHILD_ATTACHMENT_PURPOSE);
    return { ok: false, refusal: "not_found" };
  }
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: ATTACHMENT_OPENED,
    purpose: CHILD_ATTACHMENT_PURPOSE,
    targetIds: [input.submissionId, found.fileId],
  });
  return { ok: true, ...found };
}

/**
 * A refusal of the child's attachment open that the route decides after transaction B (the signing
 * found a file no longer ready): its own denial row, ids only.
 */
export async function recordChildAttachmentDenial(
  tx: AppTransaction,
  input: ChildViewInput,
): Promise<void> {
  await finishChildView(tx, input, "denied", CHILD_ATTACHMENT_PURPOSE);
}

/**
 * A file answer leaves as its name, type and size only (spec, "Per-field View"). The sealed entry
 * holds those three; nothing else stored with it is shown.
 */
function fileAnswerView(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const entry = value as Record<string, unknown>;
  return { name: entry["name"], type: entry["type"], size: entry["size"] };
}

export async function openChildField(
  tx: AppTransaction,
  deps: { readonly access: ChildViewAccess; readonly sealer: FormSealer },
  input: ChildViewInput,
): Promise<ChildViewResult> {
  // The role again: the check was used up between the two calls, and the grant may be gone.
  if (await refuseUnlessAllowed(tx, deps.access, input)) {
    return { ok: false, refusal: "forbidden" };
  }
  const rows = await tx<{ child_answers: Uint8Array | null; definition: FormDefinition }[]>`
    select s.child_answers, v.definition
    from app.form_submissions s
    join app.form_versions v
      on v.org_id = s.org_id and v.community_id = s.community_id and v.id = s.version_id
    where s.org_id = current_setting('app.org_id')::uuid
      and s.community_id = current_setting('app.community_id')::uuid
      and s.id = ${input.submissionId}::uuid
      and s.is_minor = true
  `;
  const sealed = rows[0]?.child_answers ?? null;
  const definition = rows[0]?.definition;
  const key = await readSubmissionKeyIn(tx, input.submissionId);
  const session = sealed === null || key === null ? null : await deps.sealer.openExisting(tx);
  if (sealed === null || key === null || session === null) {
    // Deleted, moved or never a child's since the first call: the answer of a submission never there,
    // and one ids-only denial row like every other refusal.
    await finishChildView(tx, input, "denied");
    return { ok: false, refusal: "not_found" };
  }
  const text = await session.openUnderSubmissionKey({
    submissionId: input.submissionId,
    keyId: key.keyId,
    parentKeyId: key.parentKeyId,
    wrapped: key.wrapped,
    label: SEAL_LABELS.child,
    bytes: new Uint8Array(sealed),
  });
  const answers = JSON.parse(text) as Record<string, unknown>;
  const stored = Object.hasOwn(answers, input.fieldKey) ? answers[input.fieldKey] : null;
  const isFile =
    definition !== undefined &&
    answerableFields(definition).some((f) => f.key === input.fieldKey && f.type === "file");
  const value = isFile ? fileAnswerView(stored) : stored;
  // One row per View, after the value was read. If this append fails the transaction rolls back and
  // no value leaves.
  await finishChildView(tx, input, "viewed");
  return { ok: true, value };
}
