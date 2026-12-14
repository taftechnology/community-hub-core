import type { AppTransaction } from "@community-hub/db";
import { recordSuccess } from "@community-hub/usage";

/** One successful event create, update or duplicate, counted per community and day. Counts only. */
export function recordEventUsage(tx: AppTransaction, at: Date): Promise<void> {
  return recordSuccess(tx, "engagement.events", at);
}
