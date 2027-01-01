import { appendAuditEvent, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";

import { AUDIT } from "./audit.js";
import type { RecordsScope } from "./ports.js";

// One batch, as the purge functions of the people module take it (spec 2026-12-31-automatic-deletion).
const MAX_LIMIT = 50;

export interface PurgedRequests {
  readonly requestIds: readonly string[];
  /** The PDFs marked discarded; the files sweep deletes their objects. */
  readonly fileIds: readonly string[];
}

/**
 * Deletes at most `limit` certificate requests that were completed, rejected or cancelled 24 months
 * ago or more, in the caller's transaction: their PDFs are discarded, their keys go with them
 * (cascade), and one audit row names the ids. Rows another transaction holds are skipped.
 */
export async function purgeOldRequests(
  tx: AppTransaction,
  files: Pick<FilesService, "discard">,
  scope: RecordsScope,
  limit: number,
): Promise<PurgedRequests> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError("limit must be between 1 and 50");
  }
  const due = await tx<{ id: string; file_id: string | null }[]>`
    select id::text as id, file_id::text as file_id from app.certificate_requests
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and status in ('COMPLETED', 'CANCELLED', 'REJECTED')
      and updated_at <= now() - interval '24 months'
    order by updated_at, id
    limit ${limit}
    for update skip locked
  `;
  const requestIds = due.map((row) => row.id);
  const fileIds = due.flatMap((row) => (row.file_id === null ? [] : [row.file_id]));
  if (requestIds.length === 0) {
    return { requestIds, fileIds };
  }
  for (const fileId of fileIds) {
    await files.discard(tx, scope, fileId);
  }
  await tx`
    delete from app.certificate_requests
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = any(${requestIds}::uuid[])
  `;
  await appendAuditEvent(tx, {
    actorKind: "system",
    actorId: null,
    action: AUDIT.purged,
    purpose: AUDIT.purged,
    targetIds: requestIds,
  });
  return { requestIds, fileIds };
}
