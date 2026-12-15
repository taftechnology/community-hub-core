import type { AppTransaction } from "@community-hub/db";
import { recordSuccess } from "@community-hub/usage";

/** One accepted public submission, counted per community and day. Counts only. */
export function recordSubmissionUsage(tx: AppTransaction, at: Date): Promise<void> {
  return recordSuccess(tx, "forms.submissions", at);
}

/** One form created or duplicated, counted per community and day. Counts only. */
export function recordFormUsage(tx: AppTransaction, at: Date): Promise<void> {
  return recordSuccess(tx, "forms.forms", at);
}
