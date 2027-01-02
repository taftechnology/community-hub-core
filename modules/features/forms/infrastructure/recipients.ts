import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import { requireScope, requireUuid, type FormScope } from "./scope.js";

export const MAX_RECIPIENTS = 50;

/** The user ids stored for a form, in a transaction the caller opened. Ids only, never addresses. */
export async function readRecipientIdsIn(tx: AppTransaction, formId: string): Promise<string[]> {
  const rows = await tx<{ user_id: string }[]>`
    select user_id::text as user_id from app.form_recipients
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and form_id = ${formId}::uuid
    order by user_id
  `;
  return rows.map((row) => row.user_id);
}

/**
 * Replaces the form's recipients with `userIds`, in a transaction the caller opened, so the form
 * save and its recipients commit together. The caller checked each holds `enquiries.view`.
 */
export async function saveRecipientsIn(
  tx: AppTransaction,
  formId: string,
  userIds: readonly string[],
  now: Date,
): Promise<string[]> {
  requireUuid(formId);
  const ids = [...new Set(userIds.map((id) => requireUuid(id)))].sort();
  if (ids.length > MAX_RECIPIENTS) {
    throw new FormsError("form_limit");
  }
  const form = await tx<{ id: string }[]>`
    select id::text as id from app.forms
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${formId}::uuid
      and system_key is null
    for share
  `;
  if (form[0] === undefined) {
    throw new FormsError("not_found");
  }
  await tx`
    delete from app.form_recipients
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and form_id = ${formId}::uuid
  `;
  for (const userId of ids) {
    await tx`
      insert into app.form_recipients (org_id, community_id, id, form_id, user_id, created_at)
      values (
        current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
        ${newId()}::uuid, ${formId}::uuid, ${userId}::uuid, ${now}
      )
    `;
  }
  return ids;
}

export interface RecipientsRepository {
  read(scope: FormScope, formId: string): Promise<string[]>;
  /** Replaces the form's recipients with `userIds`. The caller checked each holds `enquiries.view`. */
  save(scope: FormScope, formId: string, userIds: readonly string[], now: Date): Promise<string[]>;
}

export function createRecipientsRepository(deps: { readonly sql: Sql }): RecipientsRepository {
  return {
    async read(scope, formId) {
      requireScope(scope);
      requireUuid(formId);
      return withAppTransaction(deps.sql, scope, (tx) => readRecipientIdsIn(tx, formId));
    },
    async save(scope, formId, userIds, now) {
      requireScope(scope);
      requireUuid(formId);
      return withAppTransaction(deps.sql, scope, (tx) =>
        saveRecipientsIn(tx, formId, userIds, now),
      );
    },
  };
}
