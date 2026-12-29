import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

/** One audit row of a change, ids only. A null actor is the system: a payment's event. */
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
