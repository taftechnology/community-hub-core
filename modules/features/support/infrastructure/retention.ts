import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

const PURGED = "support.request.purged";

/**
 * Deletes at most `limit` (1 to 50) support requests closed 24 months ago or more, with their
 * messages, in the caller's transaction, and writes one audit row with their ids. The app role has
 * no DELETE on the two tables: app.purge_closed_support_requests does it.
 */
export async function purgeClosedRequests(tx: AppTransaction, limit: number): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    select app.purge_closed_support_requests(${limit})::text as id
  `;
  const ids = rows.map((row) => row.id);
  if (ids.length > 0) {
    await appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action: PURGED,
      purpose: PURGED,
      targetIds: ids,
    });
  }
  return ids;
}
