import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { formatReceiptNumber } from "@community-hub/kernel/receipt-number";

import type { DonationMethod } from "../domain/donation.js";
import { GivingError } from "../domain/error.js";
import {
  chooseWording,
  renderReceipt,
  type ReceiptFrequency,
  type RenderedReceipt,
} from "../domain/receipt.js";
import {
  DONOR_EMAIL_LABEL,
  DONOR_NAME_LABEL,
  type DonorSealer,
  type LedgerScope,
  type PaidPayment,
} from "./ledger.js";

/** A recurring payment whose donor details have not arrived waits this long, then is Failed. */
export const RECEIPT_DONOR_WAIT_MS = 24 * 60 * 60 * 1000;

/** The mail port. Implementations throw `ReceiptMailUnavailable` and log nothing personal. */
export interface ReceiptMail {
  send(input: { to: string; subject: string; text: string }): Promise<void>;
}

export class ReceiptMailUnavailable extends Error {
  constructor() {
    super("receipt mail unavailable");
    this.name = "ReceiptMailUnavailable";
  }
}

export interface ReceiptsDeps {
  readonly sql: Sql;
  readonly now: () => Date;
  readonly sealer: DonorSealer;
  readonly mail: ReceiptMail;
  /** The ops console's default wording, or null when none has been set. */
  readonly defaultWording: () => Promise<string | null>;
}

/** `held` was not emailed. The pending sweep leaves it alone; a resend sends it. */
export type ReceiptStatus = "pending" | "sent" | "failed" | "held";

export type SendOutcome = "sent" | "waiting" | "failed" | "skipped";

export interface ReceiptsRepository {
  /** Sends every receipt waiting for this community. Returns what happened to each, in order. */
  sendPending(scope: LedgerScope, options?: { limit?: number }): Promise<readonly SendOutcome[]>;
  /** Puts a Failed receipt back to pending and sends it. */
  resend(scope: LedgerScope, paymentId: string): Promise<SendOutcome>;
  /** The words of a gift's receipt, for a printed page. Nothing is sent. */
  print(scope: LedgerScope, donationId: string, hooks?: PrintHooks): Promise<PrintedReceipt>;
}

export interface PrintedReceipt extends RenderedReceipt {
  readonly number: string;
}

export interface PrintHooks {
  /** Runs in the read's transaction: the audit row of a printed receipt. */
  readonly onPrinting?: (
    tx: AppTransaction,
    ids: { donationId: string; paymentId: string },
  ) => Promise<void>;
}

/**
 * Called from the ledger's paid hook, inside the paid transaction. The number comes from a single
 * `UPDATE ... RETURNING` on the community's settings row, so two paid events queue on the row lock
 * and a rolled-back transaction gives its number back: numbers are gap-free and increasing.
 */
export async function writeReceipt(
  tx: AppTransaction,
  scope: LedgerScope,
  paid: PaidPayment,
  status: "pending" | "held" = "pending",
): Promise<{ id: string; number: string } | null> {
  const existing = await tx<{ id: string; number: string }[]>`
    select id, number from app.giving_receipts
    where org_id = ${scope.orgId}::uuid and payment_id = ${paid.paymentId}::uuid
  `;
  if (existing[0] !== undefined) {
    return existing[0];
  }
  const taken = await tx<{ prefix: string; n: number }[]>`
    update app.giving_settings
    set receipt_next_number = receipt_next_number + 1
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    returning receipt_prefix as prefix, receipt_next_number - 1 as n
  `;
  const row = taken[0];
  if (row === undefined) {
    // A community with payments always has a settings row; refuse rather than lose a receipt.
    throw new Error("giving settings missing");
  }
  const id = newId();
  const number = formatReceiptNumber(row.prefix, row.n);
  await tx`
    insert into app.giving_receipts (org_id, community_id, id, payment_id, number, status)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid,
            ${paid.paymentId}::uuid, ${number}, ${status})
  `;
  return { id, number };
}

interface ReceiptRow {
  id: string;
  number: string;
  status: ReceiptStatus;
  payment_id: string;
  amount_cents: number;
  reference: string;
  settled_at: Date | null;
  donation_id: string;
  frequency: ReceiptFrequency;
  donor_name: Uint8Array | null;
  donor_email: Uint8Array | null;
  campaign_title: string;
  legal_name: string | null;
  abn: string | null;
  is_dgr: boolean;
  wording: string | null;
  use_default_wording: boolean;
  method: DonationMethod;
  provider: "givingjar" | "manual";
  deleted_at: Date | null;
}

export function createReceiptsRepository(deps: ReceiptsDeps): ReceiptsRepository {
  async function loadRow(
    tx: AppTransaction,
    scope: LedgerScope,
    where: { receiptId?: string; paymentId?: string; donationId?: string },
    lock: "send" | "none" = "send",
  ): Promise<ReceiptRow | null> {
    const rows = await tx<ReceiptRow[]>`
      select r.id, r.number, r.status, r.payment_id, p.amount_cents, p.reference, p.settled_at,
             d.id as donation_id, d.frequency, d.donor_name, d.donor_email,
             c.title as campaign_title,
             s.legal_name, s.abn, s.is_dgr, s.wording, s.use_default_wording,
             d.method, p.provider, d.deleted_at
      from app.giving_receipts r
      join app.payments p
        on p.org_id = r.org_id and p.community_id = r.community_id and p.id = r.payment_id
      join app.donations d
        on d.org_id = p.org_id and d.community_id = p.community_id and d.payment_id = p.id
      join app.giving_campaigns c
        on c.org_id = d.org_id and c.community_id = d.community_id and c.id = d.campaign_id
      join app.giving_settings s
        on s.org_id = r.org_id and s.community_id = r.community_id
      where r.org_id = ${scope.orgId}::uuid and r.community_id = ${scope.communityId}::uuid
        and (${where.receiptId ?? null}::uuid is null or r.id = ${where.receiptId ?? null}::uuid)
        and (${where.paymentId ?? null}::uuid is null or r.payment_id = ${where.paymentId ?? null}::uuid)
        and (${where.donationId ?? null}::uuid is null or d.id = ${where.donationId ?? null}::uuid)
      ${lock === "send" ? tx`for update of r skip locked` : tx``}
    `;
    return rows[0] ?? null;
  }

  /** The words of one receipt: what is emailed and what is printed. */
  async function render(
    tx: AppTransaction,
    row: ReceiptRow,
    platformDefault: string | null,
  ): Promise<RenderedReceipt> {
    const name =
      row.donor_name === null
        ? null
        : await deps.sealer.open(tx, {
            label: DONOR_NAME_LABEL,
            rowId: row.donation_id,
            bytes: row.donor_name,
          });
    return renderReceipt({
      number: row.number,
      paidAt: row.settled_at ?? deps.now(),
      donorName: name,
      amountCents: row.amount_cents,
      frequency: row.frequency,
      method: row.method,
      campaignTitle: row.campaign_title,
      legalName: row.legal_name,
      abn: row.abn,
      isDgr: row.is_dgr,
      wording: chooseWording(
        { useDefaultWording: row.use_default_wording, wording: row.wording },
        platformDefault,
      ),
      reference: row.reference,
    });
  }

  /** Locks the receipt, sends it and records the result in one transaction. */
  async function sendOne(
    scope: LedgerScope,
    where: { receiptId?: string; paymentId?: string },
    options: { reopen: boolean },
  ): Promise<SendOutcome> {
    const platformDefault = await deps.defaultWording();
    return withAppTransaction(deps.sql, scope, async (tx) => {
      const row = await loadRow(tx, scope, where);
      if (row === null) {
        return "skipped";
      }
      if (row.status === "sent") {
        return "skipped";
      }
      if (row.status === "failed" && !options.reopen) {
        return "skipped";
      }
      if (row.provider === "manual") {
        // A deleted gift's receipt is cancelled.
        if (row.deleted_at !== null) {
          return "skipped";
        }
        // Without the legal name it says nothing of who received the gift: it waits, held.
        if (row.legal_name === null) {
          await tx`
            update app.giving_receipts set status = 'held'
            where org_id = ${scope.orgId}::uuid and id = ${row.id}::uuid
          `;
          return "skipped";
        }
      }
      const email =
        row.donor_email === null
          ? null
          : await deps.sealer.open(tx, {
              label: DONOR_EMAIL_LABEL,
              rowId: row.donation_id,
              bytes: row.donor_email,
            });
      const settledAt = row.settled_at ?? deps.now();
      if (email === null) {
        // No email is coming for a receipt that was held: it stays held.
        if (row.status === "held") {
          return "skipped";
        }
        // The donor's details have not arrived. Wait, then give up so the admin can resend.
        if (deps.now().getTime() - settledAt.getTime() > RECEIPT_DONOR_WAIT_MS) {
          await tx`
            update app.giving_receipts set status = 'failed'
            where org_id = ${scope.orgId}::uuid and id = ${row.id}::uuid
          `;
          return "failed";
        }
        if (row.status === "failed") {
          await tx`
            update app.giving_receipts set status = 'pending'
            where org_id = ${scope.orgId}::uuid and id = ${row.id}::uuid
          `;
        }
        return "waiting";
      }
      const rendered = await render(tx, row, platformDefault);
      try {
        await deps.mail.send({ to: email, subject: rendered.subject, text: rendered.text });
      } catch {
        await tx`
          update app.giving_receipts set status = 'failed', attempts = attempts + 1
          where org_id = ${scope.orgId}::uuid and id = ${row.id}::uuid
        `;
        return "failed";
      }
      await tx`
        update app.giving_receipts
        set status = 'sent', sent_at = ${deps.now()}, attempts = attempts + 1
        where org_id = ${scope.orgId}::uuid and id = ${row.id}::uuid
      `;
      return "sent";
    });
  }

  return {
    async sendPending(scope, options = {}) {
      const ids = await withAppTransaction(
        deps.sql,
        scope,
        (tx) => tx<{ id: string }[]>`
          select r.id from app.giving_receipts r
          where r.org_id = ${scope.orgId}::uuid and r.community_id = ${scope.communityId}::uuid
            and r.status = 'pending'
            -- A deleted gift added by hand is never sent, so it takes no place in the batch.
            and not exists (
              select 1 from app.payments p
              join app.donations d
                on d.org_id = p.org_id and d.community_id = p.community_id and d.payment_id = p.id
              where p.org_id = r.org_id and p.community_id = r.community_id
                and p.id = r.payment_id and p.provider = 'manual' and d.deleted_at is not null
            )
          order by r.number
          limit ${options.limit ?? 20}
        `,
      );
      const outcomes: SendOutcome[] = [];
      for (const { id } of ids) {
        outcomes.push(await sendOne(scope, { receiptId: id }, { reopen: false }));
      }
      return outcomes;
    },
    async resend(scope, paymentId) {
      return sendOne(scope, { paymentId }, { reopen: true });
    },
    async print(scope, donationId, hooks = {}) {
      const platformDefault = await deps.defaultWording();
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const gift = await tx`
          select 1 from app.donations
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${donationId}::uuid and deleted_at is null
        `;
        if (gift.length === 0) {
          throw new GivingError("not_found");
        }
        const row = await loadRow(tx, scope, { donationId }, "none");
        if (row === null) {
          throw new GivingError("no_receipt");
        }
        if (row.legal_name === null) {
          throw new GivingError("legal_name_required");
        }
        const rendered = await render(tx, row, platformDefault);
        await hooks.onPrinting?.(tx, { donationId, paymentId: row.payment_id });
        return { number: row.number, ...rendered };
      });
    },
  };
}
