import type { AppTransaction } from "@community-hub/db";
import { visiblePersonIds } from "@community-hub/people";

import type { CheckKind, CheckResult } from "../domain/values.js";
import { CHILD_CHECK_KINDS, checkState, todayIn, type CheckEntry } from "../domain/volunteer.js";

// The reminder's state in the database (spec 2026-12-27-volunteers, The email). The due checks of a
// community are claimed together, so staff get one email for them all, and before it is sent, so two
// running tasks cannot both send it. A claim counts an attempt and sets when it may be tried again:
// a send that fails needs no further write, the check is taken again 15 minutes on, and given up
// after the fifth attempt. Each of the two emails has its own five attempts.

export const REMINDER_ATTEMPTS = 5;
export const REMINDER_RETRY_MINUTES = 15;

export type ReminderStage = "soon" | "expired";

export interface ReminderClaim {
  readonly checkId: string;
  readonly stage: ReminderStage;
  readonly attempts: number;
  readonly nextAt: Date;
}

interface CoveringRow {
  volunteer_id: string;
  person_id: string;
  id: string;
  kind: string;
  result: string;
  checked_on: string;
  expires_on: string | null;
  created_at: Date;
}

/** The clearances that have an email due on `today`, by check id, before anything is locked. */
async function dueStages(tx: AppTransaction, today: string): Promise<Map<string, ReminderStage>> {
  const rows = await tx<CoveringRow[]>`
    select c.volunteer_id::text as volunteer_id, v.person_id::text as person_id, c.id::text as id,
      c.kind, c.result, c.checked_on::text as checked_on, c.expires_on::text as expires_on,
      c.created_at
    from app.volunteer_checks c
    join app.volunteers v
      on v.org_id = c.org_id and v.community_id = c.community_id and v.id = c.volunteer_id
    where c.org_id = current_setting('app.org_id')::uuid
      and c.community_id = current_setting('app.community_id')::uuid
      and v.status = 'approved'
      and v.works_with_children
      and v.person_id is not null
      and c.kind = any(${[...CHILD_CHECK_KINDS]}::text[])
  `;
  const visible = new Set(
    await visiblePersonIds(
      tx,
      rows.map((row) => row.person_id),
      { childView: "presence" },
    ),
  );
  const byVolunteer = new Map<string, CheckEntry[]>();
  for (const row of rows) {
    if (!visible.has(row.person_id)) {
      continue;
    }
    const entries = byVolunteer.get(row.volunteer_id) ?? [];
    entries.push({
      id: row.id,
      kind: row.kind as CheckKind,
      result: row.result as CheckResult,
      checkedOn: row.checked_on,
      expiresOn: row.expires_on,
      createdAt: row.created_at,
    });
    byVolunteer.set(row.volunteer_id, entries);
  }
  const due = new Map<string, ReminderStage>();
  for (const entries of byVolunteer.values()) {
    const { status, standing } = checkState(entries, today);
    if (standing === null) {
      continue;
    }
    if (status === "expiring") {
      due.set(standing.id, "soon");
    } else if (standing.expiresOn < today) {
      due.set(standing.id, "expired");
    }
  }
  return due;
}

/** Takes every check of this community that has an email due on `today`, its own day. */
export async function claimRemindersIn(
  tx: AppTransaction,
  input: { readonly now: Date; readonly today: string; readonly timeZone: string },
): Promise<ReminderClaim[]> {
  const due = await dueStages(tx, input.today);
  if (due.size === 0) {
    return [];
  }
  // Read again under the lock: another task may have taken or sent one since.
  const rows = await tx<
    {
      id: string;
      expires_on: string;
      soon_reminded_at: Date | null;
      expired_reminded_at: Date | null;
      next_at: Date | null;
      attempts: number;
    }[]
  >`
    select id::text as id, expires_on::text as expires_on, soon_reminded_at, expired_reminded_at,
      reminder_next_at as next_at, reminder_attempts as attempts
    from app.volunteer_checks
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = any(${[...due.keys()]}::uuid[])
    order by id
    for update skip locked
  `;
  const nextAt = new Date(input.now.getTime() + REMINDER_RETRY_MINUTES * 60_000);
  const claims: ReminderClaim[] = [];
  for (const row of rows) {
    const stage = due.get(row.id)!;
    if ((stage === "soon" ? row.soon_reminded_at : row.expired_reminded_at) !== null) {
      continue;
    }
    // The attempts in the row are the "soon" email's if the last one was made before the check ran
    // out. The "expired" email then starts from none.
    const leftFromSoon =
      stage === "expired" &&
      row.next_at !== null &&
      todayIn(new Date(row.next_at.getTime() - REMINDER_RETRY_MINUTES * 60_000), input.timeZone) <=
        row.expires_on;
    const made = leftFromSoon ? 0 : row.attempts;
    if (
      made >= REMINDER_ATTEMPTS ||
      (!leftFromSoon && row.next_at !== null && row.next_at > input.now)
    ) {
      continue;
    }
    await tx`
      update app.volunteer_checks
      set reminder_attempts = ${made + 1}, reminder_next_at = ${nextAt}
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${row.id}::uuid
    `;
    claims.push({ checkId: row.id, stage, attempts: made + 1, nextAt });
  }
  return claims;
}

/**
 * Marks the claimed emails sent. A claim that was taken again in the meantime is left alone: the
 * later one marks it.
 */
export async function finishRemindersIn(
  tx: AppTransaction,
  input: { readonly claims: readonly ReminderClaim[]; readonly now: Date },
): Promise<void> {
  for (const claim of input.claims) {
    await tx`
      update app.volunteer_checks
      set soon_reminded_at = case when ${claim.stage} = 'soon' then ${input.now} else soon_reminded_at end,
        expired_reminded_at =
          case when ${claim.stage} = 'expired' then ${input.now} else expired_reminded_at end,
        reminder_attempts = 0, reminder_next_at = null
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${claim.checkId}::uuid
        and reminder_attempts = ${claim.attempts}
        and reminder_next_at = ${claim.nextAt}
    `;
  }
}
