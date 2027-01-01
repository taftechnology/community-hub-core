import type { AppTransaction } from "@community-hub/db";

import { todayInZone } from "../domain/campaign.js";
import type { CheckoutFrequency } from "../domain/checkout.js";
import { donorGiftView, type DonorGiftStatus } from "../domain/donor-history.js";
import { GivingError } from "../domain/error.js";
import type { LedgerScope } from "./ledger.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INDEX_BYTES = 32;

export interface DonorHistoryInput {
  /** The blind index of the donor's normalised address, purpose `giving.donor_email`. */
  readonly emailBidx: Uint8Array;
  /** The donor's own contact, or null. A gift linked to any other contact is left out. */
  readonly personId: string | null;
  /** The parish's time zone, which decides the calendar years of the totals. */
  readonly timeZone: string;
  readonly now: Date;
  /** The most gifts listed. The totals are over every match. */
  readonly limit: number;
}

export interface DonorGift {
  /** The donation's id. */
  readonly id: string;
  /** Null when the campaign is deleted. */
  readonly campaignTitle: string | null;
  readonly frequency: CheckoutFrequency;
  readonly status: DonorGiftStatus;
  readonly amountCents: number;
  /** When it was paid, or when it was started if no payment time is stored. */
  readonly donatedAt: Date;
}

export interface DonorHistory {
  /** Newest first. */
  readonly gifts: DonorGift[];
  /** Completed gifts only, net of refunds. */
  readonly currentYearCents: number;
  readonly lastYearCents: number;
}

/**
 * The gifts one donor's address has made to one community: those paid at some point and not
 * deleted, matched by equality on the blind index, and linked to no other contact (ADR 0055). An
 * unlinked gift of an erased donor is nobody's by its address. The donor's name and email are never selected.
 */
export async function readDonorHistoryIn(
  tx: AppTransaction,
  scope: LedgerScope,
  input: DonorHistoryInput,
): Promise<DonorHistory> {
  if (
    !UUID_RE.test(scope.orgId) ||
    !UUID_RE.test(scope.communityId) ||
    input.emailBidx.length !== INDEX_BYTES ||
    (input.personId !== null && !UUID_RE.test(input.personId)) ||
    !Number.isInteger(input.limit) ||
    input.limit < 1
  ) {
    throw new GivingError("invalid_input");
  }
  const matches = tx`
    from app.donations d
    join app.payments p
      on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
    left join app.giving_campaigns c
      on c.org_id = d.org_id and c.community_id = d.community_id and c.id = d.campaign_id
      and c.deleted_at is null
    where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
      and d.donor_email_bidx = ${input.emailBidx} and d.deleted_at is null
      and ((d.person_id is null and not d.donor_erased) or d.person_id = ${input.personId}::uuid)
      and p.status in ('paid', 'review', 'disputed', 'dispute_lost')
  `;
  const rows = await tx<
    {
      id: string;
      title: string | null;
      frequency: CheckoutFrequency;
      status: string;
      amount_cents: number;
      refunded_cents: number;
      donated_at: Date;
    }[]
  >`
    select d.id, c.title, d.frequency, p.status, p.amount_cents, p.refunded_cents,
           coalesce(p.settled_at, p.created_at) as donated_at
    ${matches}
    order by donated_at desc, d.id desc
    limit ${input.limit}
  `;
  const year = Number(todayInZone(input.now, input.timeZone).slice(0, 4));
  // 'paid' is what the app calls completed; a fully refunded one adds nothing.
  const totals = await tx<{ current: string; last: string }[]>`
    select
      coalesce(sum(p.amount_cents - p.refunded_cents) filter (
        where extract(year from coalesce(p.settled_at, p.created_at) at time zone ${input.timeZone})
          = ${year}
      ), 0)::text as current,
      coalesce(sum(p.amount_cents - p.refunded_cents) filter (
        where extract(year from coalesce(p.settled_at, p.created_at) at time zone ${input.timeZone})
          = ${year - 1}
      ), 0)::text as last
    ${matches}
      and p.status = 'paid'
  `;
  return {
    gifts: rows.map((row) => ({
      id: row.id,
      campaignTitle: row.title,
      frequency: row.frequency,
      ...donorGiftView({
        status: row.status,
        amountCents: row.amount_cents,
        refundedCents: row.refunded_cents,
      }),
      donatedAt: row.donated_at,
    })),
    currentYearCents: Number(totals[0]?.current ?? 0),
    lastYearCents: Number(totals[0]?.last ?? 0),
  };
}
