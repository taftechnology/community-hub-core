import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import { GIVING_TIME_ZONE, todayInZone } from "../domain/campaign.js";
import {
  ANONYMOUS_LABEL,
  BULK_DELETE_MAX,
  DONATION_PAGE_SIZE,
  EXPORT_MAX_ROWS,
  buildCsv,
  centsToDollars,
  donationStatus,
  receiptDisplayStatus,
  type DonationFrequencyFilter,
  type DonationStatus,
  type ReceiptDisplayStatus,
} from "../domain/donation.js";
import { GivingError } from "../domain/error.js";
import {
  DONOR_EMAIL_LABEL,
  DONOR_EMAIL_PURPOSE,
  DONOR_NAME_LABEL,
  type DonorSealer,
  type LedgerScope,
} from "./ledger.js";
import type { SendOutcome } from "./receipts.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_MAX = 100_000;
const REFUND_MAX_CENTS = 10_000_000;

/**
 * The provider's own codes that mean "no, and nothing was done": the refund row is marked failed.
 * A timeout, a 5xx, a request still running and a rate limit are not in the list: the refund may
 * have been made, so the row stays pending and the retry sends the same key.
 */
const DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  "amount_too_large",
  "already_refunded",
  "not_found",
  "account_not_ready",
  "invalid_text",
  "invalid_url",
  "key_mode_mismatch",
  "fee_not_supported",
]);

/** What the donations repository needs from the payment provider. The payments port satisfies it. */
export interface DonationProvider {
  refund(
    accountRef: string,
    providerRef: string,
    refundId: string,
    amountMinor?: number,
  ): Promise<{ readonly refundId: string }>;
  cancelRecurring(accountRef: string, providerRef: string, recurringId: string): Promise<void>;
}

export interface DonationsDeps {
  readonly sql: Sql;
  readonly now: () => Date;
  readonly sealer: DonorSealer;
  readonly provider: DonationProvider;
  /** Sends a receipt again. The receipts repository satisfies it. */
  readonly receipts?: {
    resend(scope: LedgerScope, paymentId: string): Promise<SendOutcome>;
  };
}

export interface DonationFilters {
  readonly status?: DonationStatus;
  readonly campaignId?: string;
  readonly frequency?: DonationFrequencyFilter;
  /** Card is the only method until offline gifts ship, so this narrows nothing. */
  readonly method?: "card";
  /** `YYYY-MM-DD`, Sydney. */
  readonly from?: string;
  readonly to?: string;
  /** An exact donor email. */
  readonly email?: string;
  readonly page?: number;
}

export interface DonationRow {
  readonly id: string;
  readonly donor: string | null;
  readonly anonymous: boolean;
  readonly campaignId: string;
  readonly campaignTitle: string;
  readonly campaignDeleted: boolean;
  readonly frequency: "once" | "week" | "month" | "year";
  readonly amountCents: number;
  readonly refundedCents: number;
  readonly status: DonationStatus;
  readonly createdAt: Date;
  readonly receiptStatus: ReceiptDisplayStatus;
  readonly receiptNumber: string | null;
}

export interface DonationList {
  readonly donations: DonationRow[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
}

export interface RefundRecord {
  readonly id: string;
  readonly amountCents: number;
  readonly status: "pending" | "done" | "failed";
  readonly createdAt: Date;
}

export interface RecurringDetail {
  readonly id: string;
  readonly interval: "week" | "month" | "year";
  readonly amountCents: number;
  readonly status: "pending" | "active" | "past_due" | "cancelled";
  readonly nextPaymentAt: Date | null;
  readonly cancelledAt: Date | null;
  readonly payments: {
    readonly donationId: string;
    readonly amountCents: number;
    readonly status: DonationStatus;
    readonly createdAt: Date;
  }[];
}

export interface DonationDetail extends DonationRow {
  readonly donorName: string | null;
  readonly donorEmail: string | null;
  readonly reference: string;
  readonly splits: { name: string; cents: number }[];
  readonly receiptSentAt: Date | null;
  readonly refunds: RefundRecord[];
  readonly refundableCents: number;
  readonly pendingRefund: RefundRecord | null;
  readonly recurring: RecurringDetail | null;
}

export interface RefundInput {
  readonly donationId: string;
  readonly amountCents: number;
  readonly requestedBy: string;
}

export interface RefundOutcome {
  readonly refundId: string;
  readonly amountCents: number;
  readonly refundedCents: number;
  readonly status: "refunded" | "partly_refunded";
}

/** `onCommitting` runs in the same transaction as the change; a throw rolls the change back. */
export interface RefundHooks {
  readonly onCommitting?: (
    tx: AppTransaction,
    done: { donationId: string; paymentId: string; refundId: string },
  ) => Promise<void>;
}

export interface CancelHooks {
  readonly onCommitting?: (tx: AppTransaction, recurringId: string) => Promise<void>;
}

export interface DeleteHooks {
  readonly onCommitting?: (tx: AppTransaction, deletedIds: readonly string[]) => Promise<void>;
}

export interface ExportHooks {
  /** Runs in the read's transaction with the number of rows exported. */
  readonly onExporting?: (tx: AppTransaction, rows: number) => Promise<void>;
}

interface ListDbRow {
  id: string;
  campaign_id: string;
  frequency: DonationRow["frequency"];
  anonymous: boolean;
  donor_name: Uint8Array | null;
  campaign_title: string | null;
  campaign_deleted: boolean | null;
  amount_cents: number;
  refunded_cents: number;
  status: string;
  created_at: Date;
  receipt_status: string | null;
  receipt_number: string | null;
}

const FREQUENCY_WORDS: Record<DonationRow["frequency"], string> = {
  once: "One-off",
  week: "Weekly",
  month: "Monthly",
  year: "Yearly",
};

const STATUS_WORDS: Record<DonationStatus, string> = {
  pending: "Pending",
  paid: "Paid",
  failed: "Failed",
  refunded: "Refunded",
  partly_refunded: "Partly refunded",
  disputed: "Disputed",
  review: "Needs review",
  expired: "Expired",
};

const RECEIPT_WORDS: Record<ReceiptDisplayStatus, string> = {
  sent: "Sent",
  not_sent: "Not sent",
  failed: "Failed",
};

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function assertScope(scope: LedgerScope): void {
  if (!isUuid(scope.orgId) || !isUuid(scope.communityId)) {
    throw new GivingError("invalid_input");
  }
}

function assertId(id: unknown): asserts id is string {
  if (!isUuid(id)) {
    throw new GivingError("invalid_input");
  }
}

function parsePage(page: number | undefined): number {
  if (page === undefined) {
    return 1;
  }
  if (!Number.isInteger(page) || page < 1 || page > PAGE_MAX) {
    throw new GivingError("invalid_input");
  }
  return page;
}

function paymentErrorCode(error: unknown): string | null {
  if (error instanceof Error && error.name === "PaymentError") {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

export function createDonationsRepository(deps: DonationsDeps) {
  const { sql } = deps;

  /** The blind index of the searched email, or null. Never a partial match and never a name. */
  async function emailIndexOf(
    tx: AppTransaction,
    filters: DonationFilters,
  ): Promise<Uint8Array | null> {
    if (filters.email === undefined) {
      return null;
    }
    const email = filters.email.trim().toLowerCase();
    if (email.length < 3 || email.length > 254) {
      throw new GivingError("invalid_input");
    }
    return deps.sealer.index(tx, { purpose: DONOR_EMAIL_PURPOSE, value: email });
  }

  /**
   * The filters as one SQL fragment, with every value a bound parameter. It is not async: a
   * fragment is a pending query, and returning one from an async function would run it.
   */
  function whereOf(
    tx: AppTransaction,
    scope: LedgerScope,
    filters: DonationFilters,
    emailIndex: Uint8Array | null,
  ) {
    if (filters.campaignId !== undefined) {
      assertId(filters.campaignId);
    }
    for (const date of [filters.from, filters.to]) {
      if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw new GivingError("invalid_input");
      }
    }
    const status = filters.status;
    const statusSql =
      status === undefined
        ? tx`and p.status <> 'expired'`
        : status === "paid"
          ? tx`and p.status = 'paid' and p.refunded_cents = 0`
          : status === "partly_refunded"
            ? tx`and p.status = 'paid' and p.refunded_cents > 0 and p.refunded_cents < p.amount_cents`
            : status === "refunded"
              ? tx`and ((p.status = 'paid' and p.refunded_cents >= p.amount_cents) or p.status = 'dispute_lost')`
              : tx`and p.status = ${status}`;
    return tx`
      d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
      and d.deleted_at is null
      ${statusSql}
      ${filters.campaignId === undefined ? tx`` : tx`and d.campaign_id = ${filters.campaignId}::uuid`}
      ${filters.frequency === "once" ? tx`and d.frequency = 'once'` : tx``}
      ${filters.frequency === "recurring" ? tx`and d.frequency <> 'once'` : tx``}
      ${
        filters.from === undefined
          ? tx``
          : tx`and p.created_at >= (${filters.from}::date)::timestamp at time zone ${GIVING_TIME_ZONE}`
      }
      ${
        filters.to === undefined
          ? tx``
          : tx`and p.created_at < ((${filters.to}::date) + 1)::timestamp at time zone ${GIVING_TIME_ZONE}`
      }
      ${emailIndex === null ? tx`` : tx`and d.donor_email_bidx = ${emailIndex}`}
    `;
  }

  async function openName(
    tx: AppTransaction,
    id: string,
    bytes: Uint8Array | null,
  ): Promise<string | null> {
    return bytes === null
      ? null
      : deps.sealer.open(tx, { label: DONOR_NAME_LABEL, rowId: id, bytes });
  }

  async function toRow(tx: AppTransaction, row: ListDbRow): Promise<DonationRow> {
    const donor = row.anonymous ? ANONYMOUS_LABEL : await openName(tx, row.id, row.donor_name);
    return {
      id: row.id,
      donor,
      anonymous: row.anonymous,
      campaignId: row.campaign_id,
      campaignTitle: row.campaign_title ?? "",
      campaignDeleted: row.campaign_deleted ?? false,
      frequency: row.frequency,
      amountCents: row.amount_cents,
      refundedCents: row.refunded_cents,
      status: donationStatus({
        status: row.status,
        amountCents: row.amount_cents,
        refundedCents: row.refunded_cents,
      }),
      createdAt: row.created_at,
      receiptStatus: receiptDisplayStatus(row.receipt_status),
      receiptNumber: row.receipt_number,
    };
  }

  const LIST_COLUMNS = `d.id, d.campaign_id, d.frequency, d.anonymous, d.donor_name,
    c.title as campaign_title, (c.deleted_at is not null) as campaign_deleted,
    p.amount_cents, p.refunded_cents, p.status, p.created_at,
    r.status as receipt_status, r.number as receipt_number`;

  function fromClause(tx: AppTransaction) {
    return tx`
      from app.donations d
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      left join app.giving_campaigns c
        on c.org_id = d.org_id and c.community_id = d.community_id and c.id = d.campaign_id
      left join app.giving_receipts r
        on r.org_id = p.org_id and r.community_id = p.community_id and r.payment_id = p.id
    `;
  }

  async function refundRecords(
    tx: AppTransaction,
    scope: LedgerScope,
    paymentId: string,
  ): Promise<RefundRecord[]> {
    const rows = await tx<
      { id: string; amount_cents: number; status: RefundRecord["status"]; created_at: Date }[]
    >`
      select id, amount_cents, status, created_at from app.payment_refunds
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and payment_id = ${paymentId}::uuid
      order by created_at, id
    `;
    return rows.map((r) => ({
      id: r.id,
      amountCents: r.amount_cents,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  /** What is already refunded in core's ledger: the larger of Stripe's total and the done rows. */
  function refundedSoFar(refundedCents: number, refunds: readonly RefundRecord[]): number {
    const done = refunds.filter((r) => r.status === "done").reduce((n, r) => n + r.amountCents, 0);
    return Math.max(refundedCents, done);
  }

  async function exportLines(
    tx: AppTransaction,
    scope: LedgerScope,
    where: ReturnType<typeof whereOf>,
  ): Promise<string[][]> {
    const rows = await tx<(ListDbRow & { donor_email: Uint8Array | null; reference: string })[]>`
      select ${tx.unsafe(LIST_COLUMNS)}, d.donor_email, p.reference
      ${fromClause(tx)}
      where ${where}
      order by p.created_at desc, d.id
    `;
    const lines: string[][] = [];
    for (const row of rows) {
      const shaped = await toRow(tx, row);
      const email =
        row.donor_email === null
          ? null
          : await deps.sealer.open(tx, {
              label: DONOR_EMAIL_LABEL,
              rowId: row.id,
              bytes: row.donor_email,
            });
      lines.push([
        shaped.donor ?? "",
        email ?? "",
        shaped.campaignTitle,
        FREQUENCY_WORDS[shaped.frequency],
        "Card",
        centsToDollars(shaped.amountCents),
        centsToDollars(shaped.refundedCents),
        todayInZone(shaped.createdAt, GIVING_TIME_ZONE),
        STATUS_WORDS[shaped.status],
        RECEIPT_WORDS[shaped.receiptStatus],
        row.reference,
      ]);
    }
    return lines;
  }

  async function lockedPayment(tx: AppTransaction, scope: LedgerScope, donationId: string) {
    const rows = await tx<
      {
        payment_id: string;
        status: string;
        amount_cents: number;
        refunded_cents: number;
        payment_intent_id: string | null;
        provider_account_id: string;
      }[]
    >`
      select p.id as payment_id, p.status, p.amount_cents, p.refunded_cents,
             p.payment_intent_id, p.provider_account_id
      from app.donations d
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
        and d.id = ${donationId}::uuid and d.deleted_at is null
      for update of p
    `;
    return rows[0];
  }

  return {
    async list(scope: LedgerScope, filters: DonationFilters = {}): Promise<DonationList> {
      assertScope(scope);
      const page = parsePage(filters.page);
      return withAppTransaction(sql, scope, async (tx) => {
        const where = whereOf(tx, scope, filters, await emailIndexOf(tx, filters));
        const counted = await tx<{ n: string }[]>`
          select count(*)::text as n ${fromClause(tx)} where ${where}
        `;
        const rows = await tx<ListDbRow[]>`
          select ${tx.unsafe(LIST_COLUMNS)}
          ${fromClause(tx)}
          where ${where}
          order by p.created_at desc, d.id
          limit ${DONATION_PAGE_SIZE} offset ${(page - 1) * DONATION_PAGE_SIZE}
        `;
        const donations: DonationRow[] = [];
        for (const row of rows) {
          donations.push(await toRow(tx, row));
        }
        return {
          donations,
          page,
          pageSize: DONATION_PAGE_SIZE,
          total: Number(counted[0]?.n ?? "0"),
        };
      });
    },

    async get(scope: LedgerScope, id: string): Promise<DonationDetail> {
      assertScope(scope);
      assertId(id);
      return withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<
          (ListDbRow & {
            donor_email: Uint8Array | null;
            reference: string;
            payment_id: string;
            splits: { name: string; cents: number }[] | null;
            recurring_id: string | null;
            receipt_sent_at: Date | null;
          })[]
        >`
          select ${tx.unsafe(LIST_COLUMNS)}, d.donor_email, p.reference, p.id as payment_id,
                 d.splits, d.recurring_id, r.sent_at as receipt_sent_at
          ${fromClause(tx)}
          where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
            and d.id = ${id}::uuid and d.deleted_at is null
        `;
        const row = rows[0];
        if (row === undefined) {
          throw new GivingError("not_found");
        }
        const shaped = await toRow(tx, row);
        // The view shows a person with giving.view the name, even for an anonymous gift.
        const donorName = await openName(tx, row.id, row.donor_name);
        const donorEmail =
          row.donor_email === null
            ? null
            : await deps.sealer.open(tx, {
                label: DONOR_EMAIL_LABEL,
                rowId: row.id,
                bytes: row.donor_email,
              });
        const refunds = await refundRecords(tx, scope, row.payment_id);
        const pending = refunds.find((r) => r.status === "pending") ?? null;
        const refundable =
          row.status === "paid"
            ? Math.max(0, row.amount_cents - refundedSoFar(row.refunded_cents, refunds))
            : 0;
        let recurring: RecurringDetail | null = null;
        if (row.recurring_id !== null) {
          const plan = await tx<
            {
              id: string;
              interval: RecurringDetail["interval"];
              amount_cents: number;
              status: RecurringDetail["status"];
              next_payment_at: Date | null;
              cancelled_at: Date | null;
            }[]
          >`
            select id, interval, amount_cents, status, next_payment_at, cancelled_at
            from app.giving_recurring
            where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
              and id = ${row.recurring_id}::uuid
          `;
          const payments = await tx<
            {
              id: string;
              amount_cents: number;
              refunded_cents: number;
              status: string;
              created_at: Date;
            }[]
          >`
            select d.id, p.amount_cents, p.refunded_cents, p.status, p.created_at
            from app.donations d
            join app.payments p
              on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
            where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
              and d.recurring_id = ${row.recurring_id}::uuid and d.deleted_at is null
            order by p.created_at desc, d.id
          `;
          const head = plan[0];
          if (head !== undefined) {
            recurring = {
              id: head.id,
              interval: head.interval,
              amountCents: head.amount_cents,
              status: head.status,
              nextPaymentAt: head.next_payment_at,
              cancelledAt: head.cancelled_at,
              payments: payments.map((p) => ({
                donationId: p.id,
                amountCents: p.amount_cents,
                status: donationStatus({
                  status: p.status,
                  amountCents: p.amount_cents,
                  refundedCents: p.refunded_cents,
                }),
                createdAt: p.created_at,
              })),
            };
          }
        }
        return {
          ...shaped,
          donorName,
          donorEmail,
          reference: row.reference,
          splits: row.splits ?? [],
          receiptSentAt: row.receipt_sent_at,
          refunds,
          refundableCents: refundable,
          pendingRefund: pending,
          recurring,
        };
      });
    },

    /**
     * Refunds some or all of a gift. Three steps, so no database transaction is open while the
     * provider is called:
     *
     * 1. Under a lock on the payment row, check the amount against core's own ledger (the paid
     *    amount less every refund done or pending) and write a pending refund row. A pending row
     *    for the same amount is a retry and is reused; one for another amount refuses the request.
     * 2. Call the provider with the refund row's id as the idempotency source.
     * 3. Mark the row done, raise the payment's refunded total and write the audit event, in one
     *    transaction. A definite refusal marks the row failed. A timeout leaves it pending.
     */
    async refund(
      scope: LedgerScope,
      input: RefundInput,
      hooks: RefundHooks = {},
    ): Promise<RefundOutcome> {
      assertScope(scope);
      assertId(input.donationId);
      assertId(input.requestedBy);
      if (
        !Number.isInteger(input.amountCents) ||
        input.amountCents < 1 ||
        input.amountCents > REFUND_MAX_CENTS
      ) {
        throw new GivingError("invalid_input");
      }

      const opened = await withAppTransaction(sql, scope, async (tx) => {
        const payment = await lockedPayment(tx, scope, input.donationId);
        if (payment === undefined) {
          throw new GivingError("not_found");
        }
        if (payment.status !== "paid" || payment.payment_intent_id === null) {
          throw new GivingError("not_refundable");
        }
        const refunds = await refundRecords(tx, scope, payment.payment_id);
        const pending = refunds.find((r) => r.status === "pending");
        let refundId: string;
        if (pending !== undefined) {
          // A retry of the same refund reuses its row and key. Another amount waits.
          if (pending.amountCents !== input.amountCents) {
            throw new GivingError("refund_pending");
          }
          refundId = pending.id;
        } else {
          const available = payment.amount_cents - refundedSoFar(payment.refunded_cents, refunds);
          if (available <= 0) {
            throw new GivingError("already_refunded");
          }
          if (input.amountCents > available) {
            throw new GivingError("amount_too_large");
          }
          refundId = newId();
          await tx`
            insert into app.payment_refunds (
              org_id, community_id, id, payment_id, amount_cents, status, requested_by, created_at
            ) values (
              ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${refundId}::uuid,
              ${payment.payment_id}::uuid, ${input.amountCents}, 'pending',
              ${input.requestedBy}::uuid, ${deps.now()}
            )
          `;
        }
        return {
          refundId,
          paymentId: payment.payment_id,
          paymentIntentId: payment.payment_intent_id,
          accountId: payment.provider_account_id,
        };
      });

      let made: { readonly refundId: string };
      try {
        made = await deps.provider.refund(
          opened.accountId,
          opened.paymentIntentId,
          opened.refundId,
          input.amountCents,
        );
      } catch (error) {
        const code = paymentErrorCode(error);
        if (code !== null && DEFINITE_REFUSALS.has(code)) {
          await withAppTransaction(
            sql,
            scope,
            (tx) => tx`
              update app.payment_refunds set status = 'failed'
              where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
                and id = ${opened.refundId}::uuid and status = 'pending'
            `,
          );
          if (code === "amount_too_large" || code === "already_refunded") {
            throw new GivingError(code);
          }
        }
        // A timeout or a 5xx leaves the row pending for the retry.
        throw error;
      }

      return withAppTransaction(sql, scope, async (tx) => {
        const payment = await tx<{ amount_cents: number; refunded_cents: number }[]>`
          select amount_cents, refunded_cents from app.payments
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${opened.paymentId}::uuid
          for update
        `;
        const head = payment[0];
        if (head === undefined) {
          throw new GivingError("not_found");
        }
        await tx`
          update app.payment_refunds
          set status = 'done', provider_refund_id = ${made.refundId}
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${opened.refundId}::uuid and status = 'pending'
        `;
        const refunds = await refundRecords(tx, scope, opened.paymentId);
        const total = Math.min(head.amount_cents, refundedSoFar(head.refunded_cents, refunds));
        await tx`
          update app.payments set refunded_cents = ${total}
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${opened.paymentId}::uuid
        `;
        await hooks.onCommitting?.(tx, {
          donationId: input.donationId,
          paymentId: opened.paymentId,
          refundId: opened.refundId,
        });
        return {
          refundId: opened.refundId,
          amountCents: input.amountCents,
          refundedCents: total,
          status: total >= head.amount_cents ? "refunded" : "partly_refunded",
        } as const;
      });
    },

    /** Stops future payments now. Past payments are untouched. */
    async cancelRecurring(
      scope: LedgerScope,
      recurringId: string,
      hooks: CancelHooks = {},
    ): Promise<void> {
      assertScope(scope);
      assertId(recurringId);
      const target = await withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<
          { provider_subscription_id: string | null; status: string; account_id: string | null }[]
        >`
          select r.provider_subscription_id, r.status, s.provider_account_id as account_id
          from app.giving_recurring r
          left join app.giving_settings s
            on s.org_id = r.org_id and s.community_id = r.community_id
          where r.org_id = ${scope.orgId}::uuid and r.community_id = ${scope.communityId}::uuid
            and r.id = ${recurringId}::uuid
        `;
        return rows[0];
      });
      if (target === undefined) {
        throw new GivingError("not_found");
      }
      if (target.status === "cancelled") {
        return;
      }
      if (
        target.provider_subscription_id === null ||
        target.account_id === null ||
        target.status === "pending"
      ) {
        throw new GivingError("not_cancellable");
      }
      // The provider is called with no transaction open. Its key is derived from the recurring
      // row's id, so a retry after a timeout is the same cancellation.
      await deps.provider.cancelRecurring(
        target.account_id,
        target.provider_subscription_id,
        recurringId,
      );
      await withAppTransaction(sql, scope, async (tx) => {
        await tx`
          update app.giving_recurring
          set status = 'cancelled', cancelled_at = ${deps.now()}, next_payment_at = null
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${recurringId}::uuid and status <> 'cancelled'
        `;
        await hooks.onCommitting?.(tx, recurringId);
      });
    },

    /** Soft delete: the ledger row, its provider ids and the audit rows stay. Stripe is not touched. */
    async remove(
      scope: LedgerScope,
      ids: readonly string[],
      deletedBy: string,
      hooks: DeleteHooks = {},
      options: { includePaid?: boolean } = {},
    ): Promise<{ deleted: number }> {
      assertScope(scope);
      assertId(deletedBy);
      if (ids.length < 1 || ids.length > BULK_DELETE_MAX) {
        throw new GivingError("invalid_input");
      }
      for (const id of ids) {
        assertId(id);
      }
      return withAppTransaction(sql, scope, async (tx) => {
        const gone = await tx<{ id: string }[]>`
          update app.donations as d
          set deleted_at = ${deps.now()}, deleted_by = ${deletedBy}::uuid
          where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
            and d.id = any(${ids as string[]}::uuid[]) and d.deleted_at is null
            and (
              ${options.includePaid === true}::boolean
              or exists (
                select 1 from app.payments p
                where p.org_id = d.org_id and p.community_id = d.community_id
                  and p.id = d.payment_id and p.status in ('failed', 'expired', 'review')
              )
            )
          returning d.id
        `;
        const deletedIds = gone.map((g) => g.id);
        if (deletedIds.length > 0) {
          await hooks.onCommitting?.(tx, deletedIds);
        }
        return { deleted: deletedIds.length };
      });
    },

    /**
     * Whether deleting these gifts needs a fresh second factor: true when any of them (not yet
     * deleted) is anything but a failed, expired or review payment, such as a paid or a partly
     * refunded gift. Those three never took money that stays, so giving.manage alone may delete them.
     */
    async needsFreshToDelete(scope: LedgerScope, ids: readonly string[]): Promise<boolean> {
      assertScope(scope);
      if (ids.length < 1 || ids.length > BULK_DELETE_MAX) {
        throw new GivingError("invalid_input");
      }
      for (const id of ids) {
        assertId(id);
      }
      return withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<{ n: string }[]>`
          select count(*)::text as n
          from app.donations d
          join app.payments p
            on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
          where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
            and d.id = any(${ids as string[]}::uuid[]) and d.deleted_at is null
            and p.status not in ('failed', 'expired', 'review')
        `;
        return Number(rows[0]?.n ?? "0") > 0;
      });
    },

    /** The CSV for every row matching the filters, or `export_too_large` above the cap. */
    async exportCsv(
      scope: LedgerScope,
      filters: DonationFilters = {},
      hooks: ExportHooks = {},
    ): Promise<{ csv: string; rows: number }> {
      assertScope(scope);
      return withAppTransaction(sql, scope, async (tx) => {
        const where = whereOf(tx, scope, filters, await emailIndexOf(tx, filters));
        const counted = await tx<{ n: string }[]>`
          select count(*)::text as n ${fromClause(tx)} where ${where}
        `;
        if (Number(counted[0]?.n ?? "0") > EXPORT_MAX_ROWS) {
          throw new GivingError("export_too_large");
        }
        const lines = await exportLines(tx, scope, where);
        await hooks.onExporting?.(tx, lines.length);
        return { csv: buildCsv(lines), rows: lines.length };
      });
    },

    /** Sends a receipt again, for a gift that is not deleted. */
    async resendReceipt(scope: LedgerScope, id: string): Promise<SendOutcome> {
      assertScope(scope);
      assertId(id);
      if (deps.receipts === undefined) {
        throw new Error("receipts are not configured");
      }
      const paymentId = await withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<{ payment_id: string }[]>`
          select payment_id from app.donations
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid and deleted_at is null
        `;
        return rows[0]?.payment_id;
      });
      if (paymentId === undefined) {
        throw new GivingError("not_found");
      }
      return deps.receipts.resend(scope, paymentId);
    },
  };
}

export type DonationsRepository = ReturnType<typeof createDonationsRepository>;
