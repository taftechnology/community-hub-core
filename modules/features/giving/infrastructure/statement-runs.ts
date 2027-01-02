// A run: one press of "Email statements" (spec 2027-01-02-statements-for-all-donors). Starting,
// stopping and ending it. Claiming and sending its rows is in statements.ts, beside the builder.
// Every function here takes the community's statement lock.
import { newId, type AppTransaction } from "@community-hub/db";

import { todayInZone, GIVING_TIME_ZONE } from "../domain/campaign.js";
import { GivingError } from "../domain/error.js";
import { financialYearDays } from "../domain/statement.js";
import type { LedgerScope } from "./ledger.js";
import { STATEMENT_SENDING_TIMEOUT_MS, yearCtes } from "./year-donors.js";

/** A run that hasn't finished by then ends, and who is left is to email again. */
export const STATEMENT_RUN_MAX_MS = 14 * 24 * 60 * 60_000;

/** `open`: still going. `none`: no run was going. */
export type StatementRunState = "none" | "open" | "finished" | "too_old";

export interface OpenStatementRun {
  readonly id: string;
  readonly financialYear: number;
  readonly startedBy: string;
  readonly startedAt: Date;
}

/**
 * The lock a claim is made under, so that one donor can't be claimed twice. Held to the end of the
 * transaction. The single send and a run both take it.
 */
export async function lockStatementsIn(tx: AppTransaction): Promise<void> {
  await tx`select pg_advisory_xact_lock(
    hashtextextended('giving.statements:' || current_setting('app.community_id'), 0))`;
}

export async function openRunIn(
  tx: AppTransaction,
  scope: LedgerScope,
): Promise<OpenStatementRun | null> {
  const [row] = await tx<
    { id: string; financial_year: number; started_by: string; started_ms: number }[]
  >`
    select id::text as id, financial_year, started_by::text as started_by,
           (extract(epoch from started_at) * 1000)::float8 as started_ms
    from app.giving_statement_runs
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and ended_at is null
  `;
  return row === undefined
    ? null
    : {
        id: row.id,
        financialYear: row.financial_year,
        startedBy: row.started_by,
        startedAt: new Date(row.started_ms),
      };
}

export function runIsTooOld(run: OpenStatementRun, now: Date): boolean {
  return now.getTime() - run.startedAt.getTime() >= STATEMENT_RUN_MAX_MS;
}

/** Queues the year's donors in one statement, from the query the list is read with. */
export async function startRunIn(
  tx: AppTransaction,
  scope: LedgerScope,
  financialYear: number,
  input: { now: Date; includeChanged: boolean; actorUserId: string },
): Promise<{ runId: string; queued: number }> {
  await lockStatementsIn(tx);
  const { now } = input;
  if (financialYearDays(financialYear).to >= todayInZone(now, GIVING_TIME_ZONE)) {
    throw new GivingError("year_not_ended");
  }
  const [settings] = await tx<{ legal_name: string | null }[]>`
    select legal_name from app.giving_settings
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  if (!settings?.legal_name) {
    throw new GivingError("legal_name_required");
  }
  if ((await openRunIn(tx, scope)) !== null) {
    throw new GivingError("run_going");
  }
  // A send nobody settled no longer counts as going, and would hold its contact's one place.
  await expireSendingIn(tx, scope, now);
  const runId = newId();
  await tx`
    insert into app.giving_statement_runs
      (org_id, community_id, id, financial_year, started_by, started_at)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${runId}::uuid, ${financialYear},
      ${input.actorUserId}::uuid, ${now.toISOString()}::text::timestamptz)
  `;
  const queued = await tx`
    with ${yearCtes(tx, scope, financialYear, now)}
    insert into app.giving_statements
      (org_id, community_id, id, run_id, financial_year, person_id, donation_id, status, status_at,
       again)
    select ${scope.orgId}::uuid, ${scope.communityId}::uuid, gen_random_uuid(), ${runId}::uuid,
           ${financialYear}::int, l.person_id, l.anchor, 'waiting', ${now.toISOString()}::text::timestamptz,
           l.state = 'changed'
    from listed l
    where l.state = 'to_email'
       or (${input.includeChanged}::boolean and l.state = 'changed' and l.has_address)
  `;
  if (queued.count === 0) {
    // Thrown, so that the run goes with the transaction.
    throw new GivingError("nobody_to_email");
  }
  return { runId, queued: queued.count };
}

/** Marks what has been `sending` too long as maybe sent. */
async function expireSendingIn(tx: AppTransaction, scope: LedgerScope, now: Date): Promise<void> {
  const stale = new Date(now.getTime() - STATEMENT_SENDING_TIMEOUT_MS).toISOString();
  await tx`
    update app.giving_statements set status = 'unsure'
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and status = 'sending' and status_at <= ${stale}::text::timestamptz
  `;
}

async function endIn(
  tx: AppTransaction,
  scope: LedgerScope,
  run: OpenStatementRun,
  input: { now: Date; reason: "finished" | "stopped" | "too_old"; stoppedBy?: string },
): Promise<void> {
  await tx`
    delete from app.giving_statements
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and run_id = ${run.id}::uuid and status = 'waiting'
  `;
  await tx`
    update app.giving_statement_runs
    set ended_at = ${input.now.toISOString()}::text::timestamptz, end_reason = ${input.reason},
        stopped_by = ${input.stoppedBy ?? null}::uuid
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${run.id}::uuid
  `;
}

/** Removes what waits and ends the run. One that is being sent finishes and is recorded. */
export async function stopRunIn(
  tx: AppTransaction,
  scope: LedgerScope,
  input: { now: Date; actorUserId: string },
): Promise<{ runId: string } | null> {
  await lockStatementsIn(tx);
  const run = await openRunIn(tx, scope);
  if (run === null) {
    return null;
  }
  await endIn(tx, scope, run, {
    now: input.now,
    reason: "stopped",
    stoppedBy: input.actorUserId,
  });
  return { runId: run.id };
}

/**
 * Ends the run that has nothing left, or that is 14 days old, whatever the community's state. It
 * sends nothing.
 */
export async function endRunIn(
  tx: AppTransaction,
  scope: LedgerScope,
  now: Date,
): Promise<StatementRunState> {
  await lockStatementsIn(tx);
  await expireSendingIn(tx, scope, now);
  const run = await openRunIn(tx, scope);
  if (run === null) {
    return "none";
  }
  const [left] = await tx`
    select 1 from app.giving_statements
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and run_id = ${run.id}::uuid and status in ('waiting', 'sending')
    limit 1
  `;
  const reason = left === undefined ? "finished" : runIsTooOld(run, now) ? "too_old" : null;
  if (reason === null) {
    return "open";
  }
  await endIn(tx, scope, run, { now, reason });
  return reason;
}
