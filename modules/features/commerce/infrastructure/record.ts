import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

/** One audit row of a staff change, ids only. */
export async function audit(
  tx: AppTransaction,
  actorUserId: string,
  action: string,
  targetIds: string[],
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action,
    purpose: action,
    targetIds,
  });
}
