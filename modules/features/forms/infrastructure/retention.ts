import { appendAuditEvent, withDeletedItemsTransaction } from "@community-hub/db";
import type { Sql } from "postgres";

import type { FormFilesPort } from "./ports.js";
import { requireScope, type FormScope } from "./scope.js";

const PURGED = "forms.submission.purged";
// One batch, as the purge functions of the people module take it (spec 2026-12-31-automatic-deletion).
const MAX_LIMIT = 50;

export interface PurgedSubmissions {
  readonly submissionIds: readonly string[];
  /** The attachments marked discarded; the files sweep deletes their objects. */
  readonly fileIds: readonly string[];
}

/**
 * Deletes at most `limit` enquiries that arrived 24 months ago or more, read or not, in one
 * transaction: their attachments are discarded, a child's key goes with its row, and one audit row
 * names the ids. Those of a form in the Deleted list go too (ADR 0056), so the transaction is one
 * that sees deleted rows. Rows another transaction holds are skipped.
 */
export async function purgeOldSubmissions(
  sql: Sql,
  files: Pick<FormFilesPort, "discard">,
  scope: FormScope,
  limit: number,
): Promise<PurgedSubmissions> {
  requireScope(scope);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError("limit must be between 1 and 50");
  }
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const due = await tx<{ id: string }[]>`
      select id::text as id from app.form_submissions
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and submitted_at <= now() - interval '24 months'
      order by submitted_at, id
      limit ${limit}
      for update skip locked
    `;
    const submissionIds = due.map((row) => row.id);
    if (submissionIds.length === 0) {
      return { submissionIds, fileIds: [] };
    }
    // Collected before the delete: the delete sets the link rows' submission to null.
    const linked = await tx<{ file_id: string }[]>`
      select file_id::text as file_id from app.form_submission_files
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and submission_id = any(${submissionIds}::uuid[])
      order by file_id
    `;
    const fileIds = linked.map((row) => row.file_id);
    for (const fileId of fileIds) {
      await files.discard(tx, scope, fileId);
    }
    await tx`
      delete from app.form_submissions
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = any(${submissionIds}::uuid[])
    `;
    await appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action: PURGED,
      purpose: PURGED,
      targetIds: submissionIds,
    });
    return { submissionIds, fileIds };
  });
}
