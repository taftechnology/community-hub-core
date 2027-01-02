import { randomBytes } from "node:crypto";
import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import type { ValidatedUpload } from "../domain/answers.js";
import { FormsError } from "../domain/error.js";
import { phoneIndexDigits } from "../domain/field-types.js";
import { MAX_SUBMISSIONS_PER_FORM } from "../domain/limits.js";
import { newReference } from "../domain/reference.js";
import type { FormClock, FormSealSession } from "./ports.js";
import { isUuid, requireScope, requireUuid, type FormScope } from "./scope.js";
import { recordSubmissionUsage } from "./usage.js";

/** Authenticated-data labels of the sealed answer blobs. */
export const SEAL_LABELS = {
  answers: "forms.submission_answers",
  restricted: "forms.submission_restricted",
  child: "forms.child_answers",
} as const;

/** Blind-index purposes. They can never equal a person's index (`people.email`, `people.phone`). */
export const INDEX_PURPOSES = {
  email: "forms.submission_email",
  phone: "forms.submission_phone",
} as const;

const REFERENCE_ATTEMPTS = 8;

/** The statement timeout of step 11's transaction, in milliseconds (spec: 5 seconds). */
export const STEP11_STATEMENT_TIMEOUT_MS = "5000";

/**
 * The first statement of step 11's own code. Bound and transaction-local: `set_config(..., true)`.
 * Never `SET LOCAL` and never `set_config(..., false)` (tooling/checks/sql-session-ban).
 */
export const STEP11_TIMEOUT_SQL = `select set_config('statement_timeout', '${STEP11_STATEMENT_TIMEOUT_MS}', true)`;

/**
 * The single-use claim of one file token (spec, step 11): one conditional update, never a read then a
 * write. Zero rows means the token is no longer this submission's to take, and the whole transaction
 * rolls back. `now` is a bound parameter (`deps.now()`), never SQL `now()`.
 * Parameters: $1 submission id, $2 now, $3 token, $4 form, $5 version, $6 field key.
 */
export const CLAIM_SQL = `
  update app.form_submission_files
  set submission_id = $1::uuid, claimed_at = $2
  where org_id = current_setting('app.org_id')::uuid
    and community_id = current_setting('app.community_id')::uuid
    and form_id = $4::uuid
    and version_id = $5::uuid
    and field_key = $6::uuid
    and id = $3::uuid
    and submission_id is null
    and claimed_at is null
    and expires_at > $2
  returning file_id::text as file_id`;

/** Claims one token for a submission in the caller's transaction. Returns its file id, or null. */
export async function claimTokenIn(
  tx: AppTransaction,
  input: {
    readonly submissionId: string;
    readonly now: Date;
    readonly token: string;
    readonly formId: string;
    readonly versionId: string;
    readonly fieldKey: string;
  },
): Promise<string | null> {
  const rows = await tx.unsafe<{ file_id: string }[]>(CLAIM_SQL, [
    requireUuid(input.submissionId),
    input.now,
    requireUuid(input.token),
    requireUuid(input.formId),
    requireUuid(input.versionId),
    requireUuid(input.fieldKey),
  ]);
  return rows[0]?.file_id ?? null;
}

export interface InsertSubmissionInput {
  readonly formId: string;
  readonly versionId: string;
  /** The client's token: a second submit with it returns the first reference and writes nothing. */
  readonly token: string;
  readonly isChild: boolean;
  /** An adult's confidential answers by field key. */
  readonly confidential: Record<string, unknown>;
  /** An adult's restricted answers by field key. Sealed only when it has a key. */
  readonly restricted: Record<string, unknown>;
  /** Every answer of a child's submission. Null for an adult. */
  readonly childAnswers: Record<string, unknown> | null;
  /**
   * The visible file answers, carried to the writer. Not written yet: the link rows and the sealed
   * file entries come with the files steps (Tasks 15 and 17). Tokens never enter a sealed answer.
   */
  readonly uploads?: readonly ValidatedUpload[];
  /** The mapped email and phone, for the two search indexes. Adults only; ignored for a child. */
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  /**
   * Skips the per-form cap. Only the system-form path passes it, and the insert refuses it for any
   * other form. The community's daily ceiling bounds a system form instead.
   */
  readonly exemptFromCap?: boolean | undefined;
}

export interface InsertSubmissionResult {
  readonly id: string;
  readonly reference: string;
  /** True when the token had been used: nothing was written. */
  readonly replay: boolean;
}

export interface SubmissionKeyRecord {
  readonly keyId: string;
  readonly parentKeyId: string;
  readonly wrapped: Uint8Array;
}

function isUnique(error: unknown, constraint: string): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const e = error as { code?: unknown; constraint_name?: unknown };
  return e.code === "23505" && e.constraint_name === constraint;
}

/**
 * Updates `person_id` of an adult's unlinked submission to a person of the same organisation and
 * community who is an adult. The checks are in this statement's own `where` clause, not only in row
 * level security. True when a row was linked.
 */
export async function linkContactIn(
  tx: AppTransaction,
  submissionId: string,
  personId: string,
): Promise<boolean> {
  const rows = await tx<{ id: string }[]>`
    update app.form_submissions s
    set person_id = ${personId}::uuid
    where s.org_id = current_setting('app.org_id')::uuid
      and s.community_id = current_setting('app.community_id')::uuid
      and s.id = ${submissionId}::uuid
      and s.is_minor = false
      and s.person_id is null
      and exists (
        select 1 from app.persons p
        where p.org_id = s.org_id
          and p.community_id = s.community_id
          and p.id = ${personId}::uuid
          and p.is_minor = false
      )
    returning s.id::text as id
  `;
  return rows.length === 1;
}

/**
 * The titles of the forms these submissions were made with, by submission id. An adult's submissions
 * of this organisation and community only, named in the statement's own `where`: a child's, another
 * community's, a deleted one and a malformed id have no entry.
 */
export async function readSubmissionFormTitlesIn(
  tx: AppTransaction,
  scope: FormScope,
  submissionIds: readonly string[],
): Promise<Map<string, string>> {
  requireScope(scope);
  const titles = new Map<string, string>();
  const ids = [...new Set(submissionIds.filter(isUuid).map((id) => id.toLowerCase()))];
  if (ids.length === 0) {
    return titles;
  }
  const rows = await tx<{ id: string; title: string }[]>`
    select s.id::text as id, f.title
    from app.form_submissions s
    join app.forms f
      on f.org_id = s.org_id and f.community_id = s.community_id and f.id = s.form_id
    where s.org_id = ${scope.orgId}::uuid
      and s.community_id = ${scope.communityId}::uuid
      and s.is_minor = false
      and s.id = any(${ids}::uuid[])
  `;
  for (const row of rows) {
    titles.set(row.id, row.title);
  }
  return titles;
}

/** A child's wrapped key, for the one View route. Read in the caller's transaction. */
export async function readSubmissionKeyIn(
  tx: AppTransaction,
  submissionId: string,
): Promise<SubmissionKeyRecord | null> {
  const rows = await tx<{ id: string; parent_key_id: string; wrapped: Uint8Array }[]>`
    select k.id::text as id, k.parent_key_id::text as parent_key_id, k.wrapped
    from app.form_submission_keys k
    where k.org_id = current_setting('app.org_id')::uuid
      and k.community_id = current_setting('app.community_id')::uuid
      and k.submission_id = ${submissionId}::uuid
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { keyId: row.id, parentKeyId: row.parent_key_id, wrapped: new Uint8Array(row.wrapped) };
}

export interface SubmissionDeleteHooks {
  /**
   * Runs in the delete's transaction after the claimed file ids of the submission are collected and
   * before the row is deleted (spec, Deleting). The route marks those files discarded here.
   */
  readonly onDeleting?: (tx: AppTransaction, fileIds: readonly string[]) => Promise<void>;
  /** Runs in the delete's own transaction when a row was deleted, so the audit row commits with it. */
  readonly onCommitting?: (tx: AppTransaction) => Promise<void>;
}

/** What a submission delete answers: whether a row was deleted, and the claimed file ids it collected. */
export interface SubmissionDeleteResult {
  readonly deleted: boolean;
  readonly fileIds: readonly string[];
}

/** The first submission of a client token: its id and the reference it was given. */
export interface ReplayRecord {
  readonly id: string;
  readonly reference: string;
}

export interface SubmissionsRepository {
  /**
   * Seals and inserts one submission in the transaction the caller opened for the public submit, then
   * records the usage fact. `session` is the community key already opened once for that transaction.
   */
  insertIn(
    tx: AppTransaction,
    session: FormSealSession,
    input: InsertSubmissionInput,
  ): Promise<InsertSubmissionResult>;
  /** Links a contact to an adult's submission (see `linkContactIn`). */
  linkContact(scope: FormScope, submissionId: string, personId: string): Promise<boolean>;
  /**
   * Deletes the submission; its key row goes with it (cascade). Its claimed files are collected first
   * and handed to `onDeleting`; the caller releases them after the commit.
   */
  deleteSubmission(
    scope: FormScope,
    submissionId: string,
    hooks?: SubmissionDeleteHooks,
  ): Promise<SubmissionDeleteResult>;
  readSubmissionKey(scope: FormScope, submissionId: string): Promise<SubmissionKeyRecord | null>;
  /**
   * The submission already made with this client token in this form, or null. Read before any file
   * work, so a replay is answered first (step 10a (i)).
   */
  findReplay(scope: FormScope, formId: string, token: string): Promise<ReplayRecord | null>;
}

export function createSubmissionsRepository(deps: {
  readonly sql: Sql;
  readonly clock: FormClock;
  readonly random?: (length: number) => Uint8Array;
  readonly maxPerForm?: number;
}): SubmissionsRepository {
  const random = deps.random ?? ((length: number) => randomBytes(length));
  const maxPerForm = deps.maxPerForm ?? MAX_SUBMISSIONS_PER_FORM;
  const bytes = (value: Uint8Array | null): Buffer | null =>
    value === null ? null : Buffer.from(value);

  return {
    async insertIn(tx, session, input) {
      const formId = requireUuid(input.formId);
      const versionId = requireUuid(input.versionId);
      const token = requireUuid(input.token);
      const now = deps.clock.now();

      // A delete of the form locks its row. A submit that raced one waits here and finds no form,
      // where the insert below would be refused by the row rule.
      const held = await tx`
        select 1 from app.forms
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${formId}::uuid
        for share
      `;
      if (held.length === 0) {
        throw new FormsError("not_found");
      }

      if (input.exemptFromCap === true) {
        // Only a system form is exempt: the daily ceiling bounds it instead. Checked in SQL, so a
        // caller cannot lift the cap of an ordinary form by passing the option.
        const system = await tx<{ id: string }[]>`
          select id::text as id from app.forms
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and id = ${formId}::uuid
            and system_key is not null
        `;
        if (system[0] === undefined) {
          throw new FormsError("invalid_input");
        }
      } else {
        const counted = await tx<{ n: string }[]>`
          select count(*)::text as n from app.form_submissions
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid
        `;
        if (Number(counted[0]?.n ?? "0") >= maxPerForm) {
          throw new FormsError("unavailable");
        }
      }

      const id = newId();
      let answers: Uint8Array | null = null;
      let restricted: Uint8Array | null = null;
      let childAnswers: Uint8Array | null = null;
      let emailBidx: Uint8Array | null = null;
      let phoneBidx: Uint8Array | null = null;
      let childKey: {
        keyId: string;
        parentKeyId: string;
        wrapped: Uint8Array;
      } | null = null;

      if (input.isChild) {
        if (input.childAnswers === null) {
          throw new FormsError("invalid_input");
        }
        const sealed = await session.sealUnderNewSubmissionKey({
          submissionId: id,
          label: SEAL_LABELS.child,
          value: JSON.stringify(input.childAnswers),
        });
        childAnswers = sealed.ciphertext;
        childKey = {
          keyId: sealed.keyId,
          parentKeyId: sealed.parentKeyId,
          wrapped: sealed.wrapped,
        };
      } else {
        answers = await session.seal({
          rowId: id,
          label: SEAL_LABELS.answers,
          value: JSON.stringify(input.confidential),
        });
        if (Object.keys(input.restricted).length > 0) {
          restricted = await session.seal({
            rowId: id,
            label: SEAL_LABELS.restricted,
            value: JSON.stringify(input.restricted),
          });
        }
        if (input.email !== undefined && input.email.trim() !== "") {
          emailBidx = await session.blind({
            purpose: INDEX_PURPOSES.email,
            value: input.email.trim().toLowerCase(),
          });
        }
        const digits = input.phone === undefined ? null : phoneIndexDigits(input.phone);
        if (digits !== null) {
          phoneBidx = await session.blind({ purpose: INDEX_PURPOSES.phone, value: digits });
        }
      }

      // A reference collision is retried in a savepoint: a unique violation aborts the transaction.
      for (let attempt = 1; attempt <= REFERENCE_ATTEMPTS; attempt += 1) {
        const reference = newReference(now, random);
        try {
          const inserted = await tx.savepoint("form_submission", async (sp) => {
            return sp<{ id: string }[]>`
              insert into app.form_submissions (
                org_id, community_id, id, form_id, version_id, reference, token, is_minor,
                submitted_at, answers, answers_restricted, child_answers,
                submitter_email_bidx, submitter_phone_bidx
              ) values (
                current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
                ${id}::uuid, ${formId}::uuid, ${versionId}::uuid, ${reference}, ${token}::uuid,
                ${input.isChild}, ${now}, ${bytes(answers)}, ${bytes(restricted)},
                ${bytes(childAnswers)}, ${bytes(emailBidx)}, ${bytes(phoneBidx)}
              )
              on conflict (org_id, form_id, token) do nothing
              returning id::text as id
            `;
          });
          if (inserted[0] === undefined) {
            const first = await tx<{ id: string; reference: string }[]>`
              select id::text as id, reference from app.form_submissions
              where org_id = current_setting('app.org_id')::uuid
                and community_id = current_setting('app.community_id')::uuid
                and form_id = ${formId}::uuid and token = ${token}::uuid
            `;
            const row = first[0];
            if (row === undefined) {
              throw new FormsError("unavailable");
            }
            return { id: row.id, reference: row.reference, replay: true };
          }
          if (childKey !== null) {
            await tx`
              insert into app.form_submission_keys (
                org_id, community_id, id, submission_id, wrapped, key_version, parent_key_id
              ) values (
                current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
                ${childKey.keyId}::uuid, ${id}::uuid, ${Buffer.from(childKey.wrapped)}, '1',
                ${childKey.parentKeyId}::uuid
              )
            `;
          }
          await recordSubmissionUsage(tx, now);
          return { id, reference, replay: false };
        } catch (error) {
          if (!isUnique(error, "form_submissions_reference_unique")) {
            throw error;
          }
        }
      }
      throw new FormsError("unavailable");
    },

    async linkContact(scope, submissionId, personId) {
      requireScope(scope);
      requireUuid(submissionId);
      requireUuid(personId);
      return withAppTransaction(deps.sql, scope, (tx) => linkContactIn(tx, submissionId, personId));
    },

    async deleteSubmission(scope, submissionId, hooks = {}) {
      requireScope(scope);
      requireUuid(submissionId);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        // A delete of the whole form locks its row. Holding it here makes the two take turns, where
        // each would otherwise hold a file row the other one wants.
        await tx`
          select 1 from app.forms
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and id = (
              select form_id from app.form_submissions
              where org_id = current_setting('app.org_id')::uuid
                and community_id = current_setting('app.community_id')::uuid
                and id = ${submissionId}::uuid
            )
          for share
        `;
        // Collected before the delete: the delete sets the link rows' submission to null.
        const linked = await tx<{ file_id: string }[]>`
          select file_id::text as file_id from app.form_submission_files
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and submission_id = ${submissionId}::uuid
          order by file_id
        `;
        const fileIds = linked.map((row) => row.file_id);
        await hooks.onDeleting?.(tx, fileIds);
        const rows = await tx<{ id: string }[]>`
          delete from app.form_submissions
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and id = ${submissionId}::uuid
          returning id::text as id
        `;
        const deleted = rows.length === 1;
        if (deleted) {
          await hooks.onCommitting?.(tx);
        }
        return { deleted, fileIds };
      });
    },

    async readSubmissionKey(scope, submissionId) {
      requireScope(scope);
      requireUuid(submissionId);
      return withAppTransaction(deps.sql, scope, (tx) => readSubmissionKeyIn(tx, submissionId));
    },
    async findReplay(scope, formId, token) {
      requireScope(scope);
      requireUuid(formId);
      requireUuid(token);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const rows = await tx<{ id: string; reference: string }[]>`
          select id::text as id, reference from app.form_submissions
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid and token = ${token}::uuid
        `;
        const row = rows[0];
        return row === undefined ? null : { id: row.id, reference: row.reference };
      });
    },
  };
}
