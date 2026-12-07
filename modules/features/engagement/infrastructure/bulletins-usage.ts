import type { AppTransaction } from "@community-hub/db";
import { recordSuccess } from "@community-hub/usage";

/** One successful bulletin save or duplicate, counted per community and day. No personal data. */
export function recordBulletinUsage(tx: AppTransaction, at: Date): Promise<void> {
  return recordSuccess(tx, "engagement.bulletins", at);
}
