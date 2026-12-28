import { newId, type AppTransaction } from "@community-hub/db";

import type { EmailKind } from "../domain/values.js";

// Putting an email into the queue. One row a term and kind, ever: a second insert does nothing.

export async function queueEmail(
  tx: AppTransaction,
  input: {
    readonly membershipId: string;
    readonly termId: string;
    readonly kind: EmailKind;
    readonly now: Date;
  },
): Promise<void> {
  await tx`
    insert into app.membership_emails
      (org_id, community_id, id, membership_id, term_id, kind, status, next_attempt_at, created_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${newId()}::uuid, ${input.membershipId}::uuid, ${input.termId}::uuid, ${input.kind},
      'waiting', ${input.now}, ${input.now})
    on conflict (org_id, term_id, kind) do nothing
  `;
}
