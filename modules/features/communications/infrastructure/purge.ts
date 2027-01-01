import { unscoped, type QueueApp } from "./lease.js";

// The senders' own clearing up: recipient rows, sign-ups and phones past their periods. The periods
// are inside the database functions. The retention timer calls this until a call removes fewer than
// SENDER_PURGE_SIZE.

export type SenderPurge = "broadcast_recipients" | "newsletter_sign_ups" | "push";

export const SENDER_PURGE_SIZE = 10_000;

export async function purgeSenderRows(app: QueueApp, purge: SenderPurge): Promise<number> {
  const rows = await unscoped(app, (tx) => {
    switch (purge) {
      case "broadcast_recipients":
        return tx<{ removed: number }[]>`
          select app.purge_broadcast_recipients(${SENDER_PURGE_SIZE}) as removed
        `;
      case "newsletter_sign_ups":
        return tx<{ removed: number }[]>`
          select app.purge_newsletter_sign_ups(${SENDER_PURGE_SIZE}) as removed
        `;
      case "push":
        return tx<{ removed: number }[]>`select app.purge_push(${SENDER_PURGE_SIZE}) as removed`;
    }
  });
  return rows[0]?.removed ?? 0;
}
