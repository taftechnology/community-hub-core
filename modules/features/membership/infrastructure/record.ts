import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

/** One audit row, ids only. A change nobody on the staff made is the system's. */
export async function audit(
  tx: AppTransaction,
  actorUserId: string | null,
  action: string,
  targetIds: string[],
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: actorUserId === null ? "system" : "user",
    actorId: actorUserId,
    action,
    purpose: action,
    targetIds,
  });
}
