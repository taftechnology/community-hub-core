import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

const LIFE_EVENT_PURGED = "people.life_event.purged";

export async function purgeDeletedLifeEvents(tx: AppTransaction, limit: number): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    select app.purge_deleted_life_events(${limit}) as id
  `;
  const ids = rows.map((r) => r.id);
  if (ids.length > 0) {
    await appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action: LIFE_EVENT_PURGED,
      purpose: LIFE_EVENT_PURGED,
      targetIds: ids,
    });
  }
  return ids;
}
