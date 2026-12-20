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
// Nothing here throws for a refusal: a refusal is returned, so the route answers from inside its
// transaction callback and a denial row commits. An error that left the callback would roll it back.

const DENIED = "forms.permission.denied";
const FIELD_VIEWED = "forms.child_field.viewed";
const PURPOSE = "forms.child_view.field";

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
 * The one place that appends this View's audit rows: one ids-only row per View, and a denial row
 * per refusal. Ids are the submission and the field key; never a value.
 */
export async function finishChildView(
  tx: AppTransaction,
  input: ChildViewInput,
  outcome: "viewed" | "denied",
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: outcome === "viewed" ? FIELD_VIEWED : DENIED,
    purpose: PURPOSE,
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
): Promise<void> {
  await finishChildView(tx, input, "denied");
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

export async function openChildField(
  tx: AppTransaction,
  deps: { readonly access: ChildViewAccess; readonly sealer: FormSealer },
  input: ChildViewInput,
): Promise<ChildViewResult> {
  // The role again: the check was used up between the two calls, and the grant may be gone.
  if (await refuseUnlessAllowed(tx, deps.access, input)) {
    return { ok: false, refusal: "forbidden" };
  }
  const rows = await tx<{ child_answers: Uint8Array | null }[]>`
    select s.child_answers
    from app.form_submissions s
    where s.org_id = current_setting('app.org_id')::uuid
      and s.community_id = current_setting('app.community_id')::uuid
      and s.id = ${input.submissionId}::uuid
      and s.is_minor = true
  `;
  const sealed = rows[0]?.child_answers ?? null;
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
  const value = Object.hasOwn(answers, input.fieldKey) ? answers[input.fieldKey] : null;
  // One row per View, after the value was read. If this append fails the transaction rolls back and
  // no value leaves.
  await finishChildView(tx, input, "viewed");
  return { ok: true, value };
}
