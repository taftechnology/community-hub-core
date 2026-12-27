import type { AppTransaction } from "@community-hub/db";

// The reminder's state in the database (spec 2026-12-27-records, The reminder). A reminder is
// claimed before it is sent, so two running tasks cannot both send it. A claim counts an attempt and
// sets when it may be tried again, so a send that fails needs no further write: the record is taken
// again 15 minutes on, and given up after the fifth attempt.

export const REMINDER_ATTEMPTS = 5;
export const REMINDER_RETRY_MINUTES = 15;

export interface ReminderClaim {
  readonly id: string;
  readonly title: string;
  readonly dueDate: string;
  readonly autoRenewal: boolean;
  readonly attempts: number;
  readonly nextAt: Date;
}

/** Takes one record that is due a reminder on `today`, the community's own day, or null. */
export async function claimReminderIn(
  tx: AppTransaction,
  input: { readonly now: Date; readonly today: string },
): Promise<ReminderClaim | null> {
  const nextAt = new Date(input.now.getTime() + REMINDER_RETRY_MINUTES * 60_000);
  const rows = await tx<
    { id: string; title: string; due_date: string; auto_renewal: boolean; attempts: number }[]
  >`
    update app.records
    set reminder_attempts = reminder_attempts + 1, reminder_next_at = ${nextAt}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = (
        select id from app.records
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and closed_as is null
          and reminded_at is null
          and reminder_attempts < ${REMINDER_ATTEMPTS}
          and (reminder_next_at is null or reminder_next_at <= ${input.now})
          and remind_on <= ${input.today}::date
          and due_date >= ${input.today}::date
        order by remind_on, id
        limit 1
        for update skip locked
      )
    returning id::text as id, title, due_date::text as due_date, auto_renewal,
      reminder_attempts as attempts
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : {
        id: row.id,
        title: row.title,
        dueDate: row.due_date,
        autoRenewal: row.auto_renewal,
        attempts: row.attempts,
        nextAt,
      };
}

/**
 * Marks a claimed reminder sent. A change to the record's date, notify days or status in the
 * meantime cleared the claim, and then nothing is marked: the changed record is reminded again.
 */
export async function finishReminderIn(
  tx: AppTransaction,
  input: { readonly claim: ReminderClaim; readonly now: Date },
): Promise<void> {
  await tx`
    update app.records
    set reminded_at = ${input.now}, reminder_next_at = null
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.claim.id}::uuid
      and reminder_attempts = ${input.claim.attempts}
      and reminder_next_at = ${input.claim.nextAt}
  `;
}
