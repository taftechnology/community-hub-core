// A financial year's donors and what has become of each one's statement (spec
// 2027-01-02-statements-for-all-donors). The rule of which gifts a statement counts is here too, so
// that the list and the single statement can't come to differ.
import type { AppTransaction } from "@community-hub/db";

import { GIVING_TIME_ZONE, todayInZone } from "../domain/campaign.js";
import { GivingError } from "../domain/error.js";
import { oneLine } from "../domain/manual-gift.js";
import { financialYearDays, financialYearOf } from "../domain/statement.js";
import { DONOR_NAME_LABEL, type DonorSealer, type LedgerScope } from "./ledger.js";
import type { StatementSelector } from "./statements.js";

export const STATEMENT_DONOR_PAGE = 50;

/** A statement still `sending` after this long was never settled: it may have been sent. */
export const STATEMENT_SENDING_TIMEOUT_MS = 15 * 60_000;

export const DONOR_STATES = [
  "to_email",
  "to_print",
  "waiting",
  "sent",
  "changed",
  "not_sent",
  "unsure",
] as const;

export type DonorState = (typeof DONOR_STATES)[number];

export interface YearDonor {
  /** The contact's id, or for an address the id of its latest counted gift. */
  readonly key: string;
  /** What the single statement is asked for with. */
  readonly donor: StatementSelector;
  readonly name: string | null;
  readonly gifts: number;
  readonly totalCents: number;
  readonly state: DonorState;
  /** `YYYY-MM-DD`, the day the last statement was sent. */
  readonly sentOn: string | null;
}

export interface YearDonorPage {
  readonly donors: readonly YearDonor[];
  /** The `after` of the next page, or null at the end. */
  readonly next: string | null;
}

export interface YearDonorCounts {
  readonly states: Readonly<Record<DonorState, number>>;
  /** Gifts of a name only, of nothing, or of an erased donor. */
  readonly nobodyGifts: number;
  /** Deleted contacts who would be donors if restored. */
  readonly deletedContacts: number;
  /** Addresses with gifts linked to a contact and gifts that aren't. */
  readonly mixedAddresses: number;
  /** Of those changed since, the ones with an address: what a run can email. */
  readonly changedToEmail: number;
}

// The rule of a statement's gifts, over app.donations `d` and app.payments `p`.

/** The day a gift was received, in Giving's zone. */
export const receivedDay = (tx: AppTransaction) =>
  tx`(coalesce(p.settled_at, p.created_at) at time zone ${GIVING_TIME_ZONE}::text)::date`;

/** Deleted, disputed, in-review and unpaid gifts are left out without a word. */
export const countedGift = (tx: AppTransaction) => tx`(d.deleted_at is null and p.status = 'paid')`;

export const countedCents = (tx: AppTransaction) => tx`(p.amount_cents - p.refunded_cents)`;

/** A counted gift received in one financial year. */
export function giftOfYear(tx: AppTransaction, financialYear: number) {
  const days = financialYearDays(financialYear);
  return tx`(${countedGift(tx)}
    and ${receivedDay(tx)} between ${days.from}::text::date and ${days.to}::text::date)`;
}

/** Not linked to a contact, and with no address or of an erased donor. */
export const nobodysGift = (tx: AppTransaction) => tx`(d.person_id is null
  and (d.donor_erased or d.donor_email_bidx is null or d.donor_email is null))`;

/**
 * Whether statement `s` was sent or may have been: sent, uncertain, or `sending` too long to be
 * settled. Its gifts go to nobody else unless staff ask. A refused one never counts.
 */
export function mayHaveGone(tx: AppTransaction, now: Date) {
  const stale = new Date(now.getTime() - STATEMENT_SENDING_TIMEOUT_MS).toISOString();
  return tx`(s.status in ('sent', 'unsure')
    or (s.status = 'sending' and s.status_at <= ${stale}::text::timestamptz))`;
}

/**
 * The CTEs `gifts` (the year's counted gifts), `statements` (the year's, with whose each is) and
 * `listed` (one row a donor, with its state). `who` is a contact's id or an address's index.
 */
export function yearCtes(tx: AppTransaction, scope: LedgerScope, financialYear: number, now: Date) {
  // Text, so that it is read the same by a client whose date serialiser was replaced.
  const stale = new Date(now.getTime() - STATEMENT_SENDING_TIMEOUT_MS).toISOString();
  return tx`
    gifts as materialized (
      select d.id, d.person_id, d.donor_email_bidx as idx, d.donor_erased,
             d.donor_email is not null as has_email, ${nobodysGift(tx)} as nobody,
             coalesce(p.settled_at, p.created_at) as at, ${countedCents(tx)} as cents,
             case when d.person_id is not null then d.person_id::text
                  when not d.donor_erased then encode(d.donor_email_bidx, 'hex') end as who
      from app.donations d
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
        and ${giftOfYear(tx, financialYear)}
    ),
    contacts as (
      -- The clear columns of readMailableAddress's rule; a test holds the two together.
      select g.who, g.person_id, null::uuid as anchor, count(*)::int as gifts,
             sum(g.cents) as total, max(g.at) as latest,
             c.deleted_at is not null as deleted,
             (c.status = 'active' and c.email is not null) as has_address
      from gifts g
      join app.persons c
        on c.org_id = ${scope.orgId}::uuid and c.community_id = ${scope.communityId}::uuid
        and c.id = g.person_id and c.is_minor = false
      group by g.who, g.person_id, c.deleted_at, c.status, (c.email is not null)
    ),
    addresses as (
      select g.who, null::uuid as person_id,
             (array_agg(g.id order by g.at desc, g.id desc))[1] as anchor, count(*)::int as gifts,
             sum(g.cents) as total, max(g.at) as latest, false as deleted, true as has_address
      from gifts g
      where g.person_id is null and g.who is not null and g.has_email
      group by g.who
    ),
    donors as (
      select * from contacts union all select * from addresses
    ),
    statements as (
      -- An address's are found through the gift they are recorded by, whatever became of it.
      select s.id, coalesce(s.person_id::text, encode(own.donor_email_bidx, 'hex')) as who,
             s.status, s.status_at, s.total_cents
      from app.giving_statements s
      left join app.donations own
        on own.org_id = s.org_id and own.community_id = s.community_id and own.id = s.donation_id
      where s.org_id = ${scope.orgId}::uuid and s.community_id = ${scope.communityId}::uuid
        and s.financial_year = ${financialYear}
    ),
    history as (
      select who,
             bool_or(status = 'waiting' or (status = 'sending' and status_at > ${stale}::text::timestamptz)) as waiting,
             max(status_at) filter (
               where status = 'unsure' or (status = 'sending' and status_at <= ${stale}::text::timestamptz)
             ) as unsure_at,
             max(status_at) filter (where status = 'sent') as sent_at,
             (array_agg(total_cents order by status_at desc, id desc)
               filter (where status = 'sent'))[1] as sent_total,
             bool_or(status = 'failed') as failed
      from statements
      group by who
    ),
    stated as (
      select sg.donation_id, array_agg(s.who) as whos
      from statements s
      join app.giving_statement_gifts sg
        on sg.org_id = ${scope.orgId}::uuid and sg.community_id = ${scope.communityId}::uuid
        and sg.statement_id = s.id
      where ${mayHaveGone(tx, now)}
      group by sg.donation_id
    ),
    elsewhere as (
      -- Donors with a gift that is on a statement that may have gone, and on none of their own.
      select distinct g.who
      from gifts g
      join stated t on t.donation_id = g.id
      where not coalesce(g.who = any(t.whos), false)
    ),
    listed as (
      select coalesce(d.person_id, d.anchor) as key, d.person_id, d.anchor, d.gifts, d.total,
             d.latest, d.has_address, h.sent_at,
             case
               when h.waiting then 'waiting'
               when h.unsure_at is not null and (h.sent_at is null or h.unsure_at > h.sent_at)
                 then 'unsure'
               when h.sent_at is not null then
                 case when h.sent_total <> d.total or e.who is not null then 'changed'
                      else 'sent' end
               when e.who is not null then 'changed'
               when h.failed and d.has_address then 'not_sent'
               when d.has_address then 'to_email'
               else 'to_print'
             end as state
      from donors d
      left join history h on h.who = d.who
      left join elsewhere e on e.who = d.who
      where d.total > 0 and not d.deleted
    )`;
}

export async function countYearDonors(
  tx: AppTransaction,
  scope: LedgerScope,
  financialYear: number,
  now: Date,
): Promise<YearDonorCounts> {
  const rows = await tx<{ what: string; n: number }[]>`
    with ${yearCtes(tx, scope, financialYear, now)}
    select state as what, count(*)::int as n from listed group by state
    union all
    select 'changed_email', count(*)::int from listed where state = 'changed' and has_address
    union all
    select 'nobody', count(*)::int from gifts where nobody
    union all
    select 'deleted', count(*)::int from contacts where deleted and total > 0
    union all
    select 'mixed', count(*)::int from (
      select idx from gifts
      where idx is not null and not donor_erased
      group by idx
      having bool_or(person_id is null) and bool_or(person_id is not null)
    ) m
  `;
  const counted = new Map(rows.map((row) => [row.what, row.n]));
  const of = (what: string) => counted.get(what) ?? 0;
  return {
    states: Object.fromEntries(DONOR_STATES.map((state) => [state, of(state)])) as Record<
      DonorState,
      number
    >,
    nobodyGifts: of("nobody"),
    deletedContacts: of("deleted"),
    mixedAddresses: of("mixed"),
    changedToEmail: of("changed_email"),
  };
}

/** Refuses a year that hasn't ended in Sydney: its statements would be incomplete. */
export function requireEndedYear(financialYear: number, now: Date): void {
  if (financialYearDays(financialYear).to >= todayInZone(now, GIVING_TIME_ZONE)) {
    throw new GivingError("year_not_ended");
  }
}

/** The years that have ended and have a counted gift, newest first. */
export async function listStatementYears(
  tx: AppTransaction,
  scope: LedgerScope,
  now: Date,
): Promise<number[]> {
  const running = financialYearOf(todayInZone(now, GIVING_TIME_ZONE));
  const rows = await tx<{ year: number }[]>`
    select distinct (extract(year from day) + (extract(month from day) >= 7)::int)::int as year
    from (
      select ${receivedDay(tx)} as day
      from app.donations d
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
        and ${countedGift(tx)}
    ) g
    where day <= ${financialYearDays(running - 1).to}::text::date
    order by year desc
  `;
  return rows.map((row) => row.year);
}

export interface YearStatementRun {
  readonly financialYear: number;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly endReason: "finished" | "stopped" | "too_old" | null;
  /** From the run's rows. A donor who left the run has none. */
  readonly waiting: number;
  readonly sent: number;
  readonly failed: number;
  readonly unsure: number;
}

/** The run that is going, or the one that went last, of any year. */
export async function readStatementRun(
  tx: AppTransaction,
  scope: LedgerScope,
  now: Date,
): Promise<YearStatementRun | null> {
  const stale = new Date(now.getTime() - STATEMENT_SENDING_TIMEOUT_MS).toISOString();
  const [row] = await tx<
    {
      financial_year: number;
      started_ms: number;
      ended_ms: number | null;
      end_reason: YearStatementRun["endReason"];
      waiting: number;
      sent: number;
      failed: number;
      unsure: number;
    }[]
  >`
    with run as (
      select id, financial_year, started_at, ended_at, end_reason
      from app.giving_statement_runs
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      order by (ended_at is null) desc, started_at desc, id desc
      limit 1
    )
    select r.financial_year, r.end_reason,
           (extract(epoch from r.started_at) * 1000)::float8 as started_ms,
           (extract(epoch from r.ended_at) * 1000)::float8 as ended_ms,
           c.waiting, c.sent, c.failed, c.unsure
    from run r
    cross join lateral (
      select
        count(*) filter (where s.status = 'waiting'
          or (s.status = 'sending' and s.status_at > ${stale}::text::timestamptz))::int as waiting,
        count(*) filter (where s.status = 'sent')::int as sent,
        count(*) filter (where s.status = 'failed')::int as failed,
        count(*) filter (where s.status = 'unsure'
          or (s.status = 'sending' and s.status_at <= ${stale}::text::timestamptz))::int as unsure
      from app.giving_statements s
      where s.org_id = ${scope.orgId}::uuid and s.community_id = ${scope.communityId}::uuid
        and s.run_id = r.id
    ) c
  `;
  return row === undefined
    ? null
    : {
        financialYear: row.financial_year,
        startedAt: new Date(row.started_ms),
        endedAt: row.ended_ms === null ? null : new Date(row.ended_ms),
        endReason: row.end_reason,
        waiting: row.waiting,
        sent: row.sent,
        failed: row.failed,
        unsure: row.unsure,
      };
}

// The latest gift's moment in microseconds, which a JavaScript date would cut, and the key.
const CURSOR_RE = /^(\d{1,18})_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** Latest gift first, then the key. Names are opened for the page only; addresses never. */
export async function listYearDonors(
  tx: AppTransaction,
  scope: LedgerScope,
  financialYear: number,
  input: {
    now: Date;
    sealer: DonorSealer;
    state?: DonorState | undefined;
    after?: string | undefined;
  },
): Promise<YearDonorPage> {
  const cursor = input.after === undefined ? null : CURSOR_RE.exec(input.after);
  if (
    (input.after !== undefined && cursor === null) ||
    (input.state !== undefined && !DONOR_STATES.includes(input.state))
  ) {
    throw new GivingError("invalid_input");
  }
  const state = input.state ?? null;
  const afterAt = cursor?.[1] ?? null;
  const afterKey = cursor?.[2] ?? null;
  const rows = await tx<
    {
      key: string;
      person_id: string | null;
      gifts: number;
      total: number;
      at: string;
      state: DonorState;
      sent_on: string | null;
      given_name: string | null;
      family_name: string | null;
      donor_name: Uint8Array | null;
    }[]
  >`
    with ${yearCtes(tx, scope, financialYear, input.now)},
    page as (
      select * from (
        select *, (extract(epoch from latest) * 1000000)::bigint as at from listed
      ) l
      where (${state}::text is null or l.state = ${state}::text)
        and (${afterAt}::text is null
          or (l.at, l.key) < (${afterAt}::text::bigint, ${afterKey}::text::uuid))
      order by l.at desc, l.key desc
      limit ${STATEMENT_DONOR_PAGE + 1}
    )
    select page.key::text as key, page.person_id::text as person_id, page.gifts,
           page.total::float8 as total, page.at::text as at, page.state,
           to_char(page.sent_at at time zone ${GIVING_TIME_ZONE}::text, 'YYYY-MM-DD') as sent_on,
           c.given_name, c.family_name, a.donor_name
    from page
    left join app.persons c
      on c.org_id = ${scope.orgId}::uuid and c.community_id = ${scope.communityId}::uuid
      and c.id = page.person_id
    left join app.donations a
      on a.org_id = ${scope.orgId}::uuid and a.community_id = ${scope.communityId}::uuid
      and a.id = page.anchor
    order by page.at desc, page.key desc
  `;

  const donors: YearDonor[] = [];
  for (const row of rows.slice(0, STATEMENT_DONOR_PAGE)) {
    let name: string | null = null;
    if (row.person_id !== null) {
      name = oneLine(`${row.given_name ?? ""} ${row.family_name ?? ""}`.trim());
    } else if (row.donor_name !== null) {
      name = await input.sealer.open(tx, {
        label: DONOR_NAME_LABEL,
        rowId: row.key,
        bytes: row.donor_name,
      });
    }
    donors.push({
      key: row.key,
      donor: row.person_id === null ? { donationId: row.key } : { personId: row.person_id },
      name,
      gifts: row.gifts,
      totalCents: row.total,
      state: row.state,
      sentOn: row.sent_on,
    });
  }
  const last = rows[STATEMENT_DONOR_PAGE - 1];
  return {
    donors,
    next: rows.length > STATEMENT_DONOR_PAGE && last ? `${last.at}_${last.key}` : null,
  };
}
