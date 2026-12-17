import type { Sql } from "postgres";

import { withAppTransaction } from "@community-hub/db";

import {
  ANONYMOUS_LABEL,
  receiptDisplayStatus,
  type ReceiptDisplayStatus,
} from "../domain/donation.js";
import { GivingError } from "../domain/error.js";
import { DONOR_NAME_LABEL, type DonorSealer, type LedgerScope } from "./ledger.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The Finance page names at most this many top donors, so it decrypts at most this many names. */
export const TOP_DONORS_MAX = 10;
const CAMPAIGNS_MAX = 20;
const RECENT_RECEIPTS_MAX = 25;

/** A time zone name the runtime knows, checked before the database is asked to read it. */
function isZoneName(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string") {
    return false;
  }
  try {
    Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions();
    return true;
  } catch {
    return false;
  }
}

export interface FinanceDeps {
  readonly sql: Sql;
  readonly sealer: DonorSealer;
}

export interface FinanceRead {
  readonly totals: {
    readonly grossCents: number;
    readonly refundedCents: number;
    readonly netCents: number;
    readonly gifts: number;
    readonly donors: number;
  };
  readonly byType: {
    readonly once: { readonly netCents: number; readonly gifts: number };
    readonly recurring: { readonly netCents: number; readonly gifts: number };
  };
  readonly campaigns: {
    readonly id: string;
    readonly title: string;
    readonly goalCents: number | null;
    readonly raisedCents: number;
    readonly gifts: number;
  }[];
  readonly topDonors: {
    readonly donor: string | null;
    readonly netCents: number;
    readonly gifts: number;
  }[];
  readonly receipts: {
    readonly sent: number;
    readonly notSent: number;
    readonly failed: number;
    readonly recent: {
      readonly donationId: string;
      readonly number: string;
      readonly status: ReceiptDisplayStatus;
      readonly amountCents: number;
      readonly createdAt: Date;
    }[];
  };
}

/** This week's and last week's net gifts, in cents. Nothing else: no donor, gift or campaign. */
export interface FinanceWeek {
  readonly thisWeekCents: number;
  readonly lastWeekCents: number;
}

/**
 * The Finance figures, computed from the ledger on read. A gift counts when its payment is paid
 * and the donation is not deleted, net of refunds. "Top donors" groups by the email's blind index
 * (a derived column), never by name, and opens a name for at most ten rows: the latest gift of
 * each of the ten, and none for a donor with an anonymous gift.
 */
export function createFinanceRepository(deps: FinanceDeps) {
  return {
    /**
     * The Dashboard's two week totals, from one statement that reads at most two weeks of
     * payments. A gift belongs to the week of its payment's created_at, net of refunds, as the
     * Donations list dates it. This week runs from Monday 00:00 in the given zone to now. Last week
     * runs from the Monday before to the same clock time one week earlier, computed on that zone's
     * local time so a daylight-saving change does not move it by an hour.
     */
    async week(scope: LedgerScope, now: Date, timeZone: string): Promise<FinanceWeek> {
      if (!UUID_RE.test(scope.orgId) || !UUID_RE.test(scope.communityId) || !isZoneName(timeZone)) {
        throw new GivingError("invalid_input");
      }
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const rows = await tx<{ this_week: string; last_week: string }[]>`
          with b as (
            select
              date_trunc('week', now_at at time zone zone) at time zone zone as this_start,
              (date_trunc('week', now_at at time zone zone) - interval '7 days') at time zone zone as last_start,
              ((now_at at time zone zone) - interval '7 days') at time zone zone as last_end,
              now_at
            from (select ${now.toISOString()}::timestamptz as now_at, ${timeZone}::text as zone) n
          )
          select
            coalesce(sum(p.amount_cents - p.refunded_cents)
              filter (where p.created_at >= b.this_start and p.created_at < b.now_at), 0)::text as this_week,
            coalesce(sum(p.amount_cents - p.refunded_cents)
              filter (where p.created_at >= b.last_start and p.created_at < b.last_end), 0)::text as last_week
          from b
          cross join app.donations d
          join app.payments p
            on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
          where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
            and d.deleted_at is null and p.status = 'paid'
            and p.created_at >= b.last_start and p.created_at < b.now_at
        `;
        return {
          thisWeekCents: Number(rows[0]?.this_week ?? "0"),
          lastWeekCents: Number(rows[0]?.last_week ?? "0"),
        };
      });
    },

    async read(scope: LedgerScope): Promise<FinanceRead> {
      if (!UUID_RE.test(scope.orgId) || !UUID_RE.test(scope.communityId)) {
        throw new GivingError("invalid_input");
      }
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const totals = await tx<
          {
            gross: string;
            refunded: string;
            gifts: string;
            donors: string;
            once_net: string;
            once_gifts: string;
            rec_net: string;
            rec_gifts: string;
          }[]
        >`
          select coalesce(sum(p.amount_cents), 0)::text as gross,
                 coalesce(sum(p.refunded_cents), 0)::text as refunded,
                 count(*)::text as gifts,
                 count(distinct d.donor_email_bidx)::text as donors,
                 coalesce(sum(p.amount_cents - p.refunded_cents) filter (where d.frequency = 'once'), 0)::text as once_net,
                 (count(*) filter (where d.frequency = 'once'))::text as once_gifts,
                 coalesce(sum(p.amount_cents - p.refunded_cents) filter (where d.frequency <> 'once'), 0)::text as rec_net,
                 (count(*) filter (where d.frequency <> 'once'))::text as rec_gifts
          from app.donations d
          join app.payments p
            on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
          where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
            and d.deleted_at is null and p.status = 'paid'
        `;
        const t = totals[0];
        const gross = Number(t?.gross ?? "0");
        const refunded = Number(t?.refunded ?? "0");

        const campaigns = await tx<
          { id: string; title: string; goal_cents: number | null; raised: string; gifts: string }[]
        >`
          select c.id, c.title, c.goal_cents,
                 coalesce(sum(p.amount_cents - p.refunded_cents), 0)::text as raised,
                 count(p.id)::text as gifts
          from app.giving_campaigns c
          left join app.donations d
            on d.org_id = c.org_id and d.community_id = c.community_id and d.campaign_id = c.id
               and d.deleted_at is null
          left join app.payments p
            on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
               and p.status = 'paid'
          where c.org_id = ${scope.orgId}::uuid and c.community_id = ${scope.communityId}::uuid
            and c.deleted_at is null
          group by c.org_id, c.id
          order by coalesce(sum(p.amount_cents - p.refunded_cents), 0) desc, c.title, c.id
          limit ${CAMPAIGNS_MAX}
        `;

        const groups = await tx<
          { net: string; gifts: string; anonymous: boolean; latest_id: string }[]
        >`
          select sum(p.amount_cents - p.refunded_cents)::text as net,
                 count(*)::text as gifts,
                 bool_or(d.anonymous) as anonymous,
                 (array_agg(d.id order by p.created_at desc, d.id))[1]::text as latest_id
          from app.donations d
          join app.payments p
            on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
          where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
            and d.deleted_at is null and p.status = 'paid' and d.donor_email_bidx is not null
          group by d.donor_email_bidx
          having sum(p.amount_cents - p.refunded_cents) > 0
          order by sum(p.amount_cents - p.refunded_cents) desc, min(d.id::text)
          limit ${TOP_DONORS_MAX}
        `;
        const named = groups.filter((g) => !g.anonymous).map((g) => g.latest_id);
        const names = new Map<string, string | null>();
        if (named.length > 0) {
          const rows = await tx<{ id: string; donor_name: Uint8Array | null }[]>`
            select id, donor_name from app.donations
            where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
              and id = any(${named}::uuid[])
          `;
          for (const row of rows) {
            names.set(
              row.id,
              row.donor_name === null
                ? null
                : await deps.sealer.open(tx, {
                    label: DONOR_NAME_LABEL,
                    rowId: row.id,
                    bytes: row.donor_name,
                  }),
            );
          }
        }

        const counts = await tx<{ status: string; n: string }[]>`
          select r.status, count(*)::text as n
          from app.giving_receipts r
          join app.donations d
            on d.org_id = r.org_id and d.community_id = r.community_id and d.payment_id = r.payment_id
          where r.org_id = ${scope.orgId}::uuid and r.community_id = ${scope.communityId}::uuid
            and d.deleted_at is null
          group by r.status
        `;
        const count = (status: ReceiptDisplayStatus): number =>
          counts
            .filter((c) => receiptDisplayStatus(c.status) === status)
            .reduce((n, c) => n + Number(c.n), 0);
        const recent = await tx<
          {
            donation_id: string;
            number: string;
            status: string;
            amount_cents: number;
            created_at: Date;
          }[]
        >`
          select d.id as donation_id, r.number, r.status, p.amount_cents, p.created_at
          from app.giving_receipts r
          join app.payments p
            on p.org_id = r.org_id and p.community_id = r.community_id and p.id = r.payment_id
          join app.donations d
            on d.org_id = p.org_id and d.community_id = p.community_id and d.payment_id = p.id
          where r.org_id = ${scope.orgId}::uuid and r.community_id = ${scope.communityId}::uuid
            and d.deleted_at is null
          order by p.created_at desc, r.number desc
          limit ${RECENT_RECEIPTS_MAX}
        `;

        return {
          totals: {
            grossCents: gross,
            refundedCents: refunded,
            netCents: gross - refunded,
            gifts: Number(t?.gifts ?? "0"),
            donors: Number(t?.donors ?? "0"),
          },
          byType: {
            once: { netCents: Number(t?.once_net ?? "0"), gifts: Number(t?.once_gifts ?? "0") },
            recurring: { netCents: Number(t?.rec_net ?? "0"), gifts: Number(t?.rec_gifts ?? "0") },
          },
          campaigns: campaigns.map((c) => ({
            id: c.id,
            title: c.title,
            goalCents: c.goal_cents,
            raisedCents: Number(c.raised),
            gifts: Number(c.gifts),
          })),
          topDonors: groups.map((g) => ({
            donor: g.anonymous ? ANONYMOUS_LABEL : (names.get(g.latest_id) ?? null),
            netCents: Number(g.net),
            gifts: Number(g.gifts),
          })),
          receipts: {
            sent: count("sent"),
            notSent: count("not_sent"),
            failed: count("failed"),
            recent: recent.map((r) => ({
              donationId: r.donation_id,
              number: r.number,
              status: receiptDisplayStatus(r.status),
              amountCents: r.amount_cents,
              createdAt: r.created_at,
            })),
          },
        };
      });
    },
  };
}

export type FinanceRepository = ReturnType<typeof createFinanceRepository>;
