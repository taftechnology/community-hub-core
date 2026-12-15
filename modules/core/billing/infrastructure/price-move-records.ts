// The price_moves rows (spec "Price moves"). Platform table: no org_id.

import type { Sql, TransactionSql } from "postgres";

import type { PriceMoveState } from "../domain/special-pricing.js";

export interface PriceMoveRecord {
  readonly id: string;
  readonly organisationId: string;
  readonly runId: string | null;
  readonly planKey: string;
  readonly fromStripePriceId: string;
  readonly toStripePriceId: string;
  readonly fromAmountMinor: number;
  readonly toAmountMinor: number;
  readonly quantity: number;
  readonly state: PriceMoveState;
  readonly sendClaimedAt: Date | null;
  readonly failureCode: string | null;
  readonly noticeSentAt: Date | null;
  readonly noticeRecipients: number | null;
  readonly startsOn: string | null;
  readonly stripeScheduleId: string | null;
  readonly createdBy: string;
  readonly createdAt: Date;
}

type Row = {
  id: string;
  organisation_id: string;
  run_id: string | null;
  plan_key: string;
  from_stripe_price_id: string;
  to_stripe_price_id: string;
  from_amount_minor: number;
  to_amount_minor: number;
  quantity: number;
  state: string;
  send_claimed_at: Date | null;
  failure_code: string | null;
  notice_sent_at: Date | null;
  notice_recipients: number | null;
  starts_on: string | null;
  stripe_schedule_id: string | null;
  created_by: string;
  created_at: Date;
};

export const PRICE_MOVE_COLUMNS = `
  id, organisation_id, run_id, plan_key, from_stripe_price_id, to_stripe_price_id,
  from_amount_minor, to_amount_minor, quantity, state, send_claimed_at, failure_code,
  notice_sent_at, notice_recipients, starts_on::text as starts_on, stripe_schedule_id,
  created_by, created_at
`;

export function toPriceMove(row: Row): PriceMoveRecord {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    runId: row.run_id,
    planKey: row.plan_key,
    fromStripePriceId: row.from_stripe_price_id,
    toStripePriceId: row.to_stripe_price_id,
    fromAmountMinor: row.from_amount_minor,
    toAmountMinor: row.to_amount_minor,
    quantity: row.quantity,
    state: row.state as PriceMoveState,
    sendClaimedAt: row.send_claimed_at,
    failureCode: row.failure_code,
    noticeSentAt: row.notice_sent_at,
    noticeRecipients: row.notice_recipients,
    startsOn: row.starts_on,
    stripeScheduleId: row.stripe_schedule_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/** The organisation's open price move, or its newest one when none is open. */
export async function readPriceMove(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<PriceMoveRecord | null> {
  const rows = await sql.unsafe<Row[]>(
    `select ${PRICE_MOVE_COLUMNS} from platform.price_moves where organisation_id = $1::uuid
     order by (state in ('queued','noticing','noticed','scheduled')) desc, created_at desc, id desc
     limit 1`,
    [organisationId],
  );
  return rows[0] === undefined ? null : toPriceMove(rows[0]);
}

export async function readPriceMoveById(
  sql: Sql | TransactionSql,
  id: string,
): Promise<PriceMoveRecord | null> {
  const rows = await sql.unsafe<Row[]>(
    `select ${PRICE_MOVE_COLUMNS} from platform.price_moves where id = $1::uuid`,
    [id],
  );
  return rows[0] === undefined ? null : toPriceMove(rows[0]);
}

/** The organisation's open move, when there is one. */
export async function readOpenPriceMove(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<PriceMoveRecord | null> {
  const rows = await sql.unsafe<Row[]>(
    `select ${PRICE_MOVE_COLUMNS} from platform.price_moves
     where organisation_id = $1::uuid and state in ('queued','noticing','noticed','scheduled')
     limit 1`,
    [organisationId],
  );
  return rows[0] === undefined ? null : toPriceMove(rows[0]);
}
