import {
  DeletedItemsError,
  listDeletedItems,
  stillRestorable,
  withDeletedItemsTransaction,
  type AppTransaction,
  type DeletedItemsPage,
  type DeletedItemsQuery,
} from "@community-hub/db";
import type { Sql } from "postgres";

import { FormsError } from "../domain/error.js";
import type { FormDeleteHooks } from "./forms.js";
import type { FormScope } from "./scope.js";

// Delete, the Deleted list, Restore and Delete now of forms (ADR 0056). Each runs in the transaction
// that sees deleted rows, so each statement says which rows it means. A system form is none of them.

export interface FormRemoval {
  /** The enquiries that went with the form: hidden by a delete, gone after Delete now. */
  readonly submissionsDeleted: number;
  /** True when `onLocked` said no. */
  readonly refused: boolean;
  /** The files marked discarded; the caller purges them after the commit. */
  readonly fileIds: readonly string[];
}

export interface FormRestoreHooks {
  onLocked?: FormDeleteHooks["onLocked"];
  onRefused?: FormDeleteHooks["onRefused"];
  onCommitting?(tx: AppTransaction, info: { formId: string }): Promise<void>;
}

export interface DeletedFormsAccess {
  /** Whether the caller may read enquiries. Without it a form with enquiries is not listed. */
  canViewEnquiries(tx: AppTransaction): Promise<boolean>;
}

const REFUSED: FormRemoval = { submissionsDeleted: 0, refused: true, fileIds: [] };

/**
 * Serialises what changes how many live forms a community has, and so also which of them holds an
 * address: create, duplicate, install and restore.
 */
export async function lockFormSlots(tx: AppTransaction): Promise<void> {
  await tx`
    select pg_advisory_xact_lock(hashtextextended('forms:' || current_setting('app.community_id'), 0))
  `;
}

async function countEnquiries(
  tx: AppTransaction,
  scope: FormScope,
  formId: string,
): Promise<number> {
  const rows = await tx<{ n: number }[]>`
    select count(*)::int as n from app.form_submissions
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and form_id = ${formId}::uuid
  `;
  return rows[0]?.n ?? 0;
}

/** Asks the caller's rule, with the form row locked, so the count cannot change under it. */
async function allowed(
  tx: AppTransaction,
  submissionCount: number,
  hooks: FormRestoreHooks | undefined,
): Promise<boolean> {
  if (hooks?.onLocked === undefined || (await hooks.onLocked(tx, { submissionCount }))) {
    return true;
  }
  await hooks.onRefused?.(tx);
  return false;
}

/** The slug of a row of the Deleted list, locked, or `not_restorable`. */
async function lockDeleted(tx: AppTransaction, scope: FormScope, formId: string): Promise<string> {
  const rows = await tx<{ slug: string }[]>`
    select slug from app.forms
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${formId}::uuid
      and system_key is null
      and ${stillRestorable(tx)}
    for update
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new DeletedItemsError("not_restorable");
  }
  return row.slug;
}

/**
 * Hides a form, with its versions, recipients and enquiries, for 30 days. What does not wait goes
 * now (D2): every attachment of a child's enquiry, and every upload no enquiry holds, which could be
 * a child's. Their rows become released ones, so the release takes them if the purge fails. The
 * form keeps its status, which Restore reads.
 */
export async function softDeleteForm(
  sql: Sql,
  scope: FormScope,
  input: { formId: string; actorUserId: string },
  hooks?: FormDeleteHooks,
): Promise<FormRemoval> {
  const { formId, actorUserId } = input;
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const live = await tx`
      select 1 from app.forms
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${formId}::uuid
        and system_key is null
        and deleted_at is null
      for update
    `;
    if (live.length === 0) {
      throw new FormsError("not_found");
    }
    const submissionsDeleted = await countEnquiries(tx, scope, formId);
    if (!(await allowed(tx, submissionsDeleted, hooks))) {
      return REFUSED;
    }
    const going = await tx<{ file_id: string }[]>`
      select l.file_id::text as file_id from app.form_submission_files l
      where l.org_id = ${scope.orgId}::uuid
        and l.community_id = ${scope.communityId}::uuid
        and l.form_id = ${formId}::uuid
        and (
          l.submission_id is null
          or l.submission_id in (
            select s.id from app.form_submissions s
            where s.org_id = ${scope.orgId}::uuid
              and s.community_id = ${scope.communityId}::uuid
              and s.form_id = ${formId}::uuid
              and s.is_minor
          )
        )
      order by l.file_id
      for update
    `;
    const fileIds = going.map((row) => row.file_id);
    await hooks?.onDeleting?.(tx, fileIds);
    await tx`
      update app.form_submission_files
      set submission_id = null, claimed_at = coalesce(claimed_at, now())
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and form_id = ${formId}::uuid
        and file_id = any(${fileIds}::uuid[])
    `;
    await tx`
      update app.forms
      set deleted_at = now(), deleted_by = ${actorUserId}::uuid
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${formId}::uuid
    `;
    await hooks?.onCommitting?.(tx, { formId, submissionsDeleted });
    return { submissionsDeleted, refused: false, fileIds };
  });
}

export async function listDeletedForms(
  sql: Sql,
  scope: FormScope,
  query: DeletedItemsQuery,
  access: DeletedFormsAccess,
): Promise<DeletedItemsPage> {
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const withEnquiries = await access.canViewEnquiries(tx);
    return listDeletedItems(
      tx,
      "app.forms",
      scope,
      query,
      // Left out in the query, so a page is still full and says nothing about what it left out.
      tx`and forms.system_key is null ${
        withEnquiries
          ? tx``
          : tx`and not exists (
              select 1 from app.form_submissions s
              where s.org_id = forms.org_id and s.community_id = forms.community_id
                and s.form_id = forms.id
            )`
      }`,
    );
  });
}

function isSlugTaken(error: unknown): boolean {
  const e = error as { code?: unknown; constraint_name?: unknown } | null;
  return e?.code === "23505" && e.constraint_name === "forms_slug_unique";
}

/**
 * Brings a form back with what it had, less a child's attachments: a draft as the draft it was, every
 * other one inactive. Refused in this order: `not_restorable`, `slug_taken`, `limit_reached`.
 */
export async function restoreForm(
  sql: Sql,
  scope: FormScope,
  input: { formId: string; maxForms: number; now: Date },
  hooks?: FormRestoreHooks,
): Promise<{ refused: boolean }> {
  const { formId } = input;
  try {
    return await withDeletedItemsTransaction(sql, scope, async (tx) => {
      await lockFormSlots(tx);
      const slug = await lockDeleted(tx, scope, formId);
      if (!(await allowed(tx, await countEnquiries(tx, scope, formId), hooks))) {
        return { refused: true };
      }
      const holder = await tx`
        select 1 from app.forms
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and slug = ${slug}
          and deleted_at is null
      `;
      if (holder.length > 0) {
        throw new DeletedItemsError("slug_taken");
      }
      const [count] = await tx<{ n: number }[]>`
        select count(*)::int as n from app.forms
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and system_key is null
          and deleted_at is null
      `;
      if ((count?.n ?? 0) >= input.maxForms) {
        throw new DeletedItemsError("limit_reached");
      }
      await tx`
        update app.forms
        set deleted_at = null, deleted_by = null, status = case when status = 'draft' then 'draft' else 'inactive' end,
            updated_at = ${input.now}, row_version = row_version + 1
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${formId}::uuid
      `;
      await hooks?.onCommitting?.(tx, { formId });
      return { refused: false };
    });
  } catch (error) {
    // A form given this address after the check above.
    if (isSlugTaken(error)) {
      throw new DeletedItemsError("slug_taken");
    }
    throw error;
  }
}

/**
 * Removes a form of the Deleted list for good, with its versions, recipients and enquiries (and so
 * every child's key), and discards every file it still holds.
 */
export async function deleteFormNow(
  sql: Sql,
  scope: FormScope,
  formId: string,
  hooks?: FormDeleteHooks,
): Promise<FormRemoval> {
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    await lockDeleted(tx, scope, formId);
    if (!(await allowed(tx, await countEnquiries(tx, scope, formId), hooks))) {
      return REFUSED;
    }
    // Every file a link row names, collected before any row goes (the link rows are cascaded). The
    // rows are locked, so a concurrent release (skip locked) cannot remove a files row between this
    // select and the discard.
    const linked = await tx<{ file_id: string }[]>`
      select file_id::text as file_id from app.form_submission_files
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and form_id = ${formId}::uuid
      order by file_id
      for update
    `;
    const fileIds = linked.map((row) => row.file_id);
    await hooks?.onDeleting?.(tx, fileIds);
    const removed = await tx`
      delete from app.form_submissions
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and form_id = ${formId}::uuid
      returning id
    `;
    await tx`
      delete from app.form_recipients
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and form_id = ${formId}::uuid
    `;
    await tx`
      delete from app.form_versions
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and form_id = ${formId}::uuid
    `;
    await tx`
      delete from app.forms
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${formId}::uuid
    `;
    await hooks?.onCommitting?.(tx, { formId, submissionsDeleted: removed.length });
    return { submissionsDeleted: removed.length, refused: false, fileIds };
  });
}
