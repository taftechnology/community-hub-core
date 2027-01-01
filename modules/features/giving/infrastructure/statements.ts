// A contact's giving and the yearly statement (spec 2026-12-31-gifts-by-hand).
import type { Sql } from "postgres";

import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import { recordPersonActivity, visiblePersonIds } from "@community-hub/people";

import { GIVING_TIME_ZONE, todayInZone } from "../domain/campaign.js";
import type { DonationMethod } from "../domain/donation.js";
import { GivingError } from "../domain/error.js";
import { oneLine } from "../domain/manual-gift.js";
import {
  financialYearDays,
  financialYearOf,
  renderStatement,
  type StatementLine,
} from "../domain/statement.js";
import type { GiftContacts } from "./add-gift.js";
import {
  DONOR_EMAIL_LABEL,
  DONOR_NAME_LABEL,
  type DonorSealer,
  type LedgerScope,
} from "./ledger.js";
import type { ReceiptMail } from "./receipts.js";

/** The most gifts a contact's panel lists. Its totals count every one. */
const PANEL_MAX = 100;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ContactGiving {
  /** The financial year it is now, named by the year it ends in. */
  readonly financialYear: number;
  readonly thisYearCents: number;
  readonly lastYearCents: number;
  readonly gifts: readonly {
    readonly id: string;
    readonly receivedOn: string;
    readonly campaignTitle: string;
    readonly method: DonationMethod;
    readonly amountCents: number;
    readonly refundedCents: number;
    readonly paymentStatus: string;
    readonly receiptNumber: string | null;
  }[];
}

/** A contact, or one gift: its contact when it is linked, else its address. */
export type StatementSelector = { readonly personId: string } | { readonly donationId: string };

export interface Statement {
  readonly financialYear: number;
  /** The years that have gifts, newest first. */
  readonly years: readonly number[];
  readonly madeOn: string;
  readonly donorName: string | null;
  /** Where it would be emailed. Never an address the request gave. */
  readonly email: string | null;
  readonly personId: string | null;
  readonly legalName: string;
  readonly abn: string | null;
  readonly lines: readonly StatementLine[];
  readonly totalCents: number;
  readonly subject: string;
  readonly text: string;
}

export interface StatementOptions {
  /** Whether the caller may see contacts. Without it a contact's statement is refused. */
  readonly mayReadContacts: boolean;
}

export interface StatementIds {
  readonly personId: string | null;
  readonly donationId: string | null;
  readonly financialYear: number;
}

export interface StatementsDeps {
  readonly sql: Sql;
  readonly now: () => Date;
  readonly sealer: DonorSealer;
  readonly contacts: GiftContacts;
  readonly mail: ReceiptMail;
}

interface GiftRow {
  id: string;
  received_on: string;
  campaign_title: string;
  method: DonationMethod;
  amount_cents: number;
  refunded_cents: number;
  payment_status: string;
  receipt_number: string | null;
  donor_name: Uint8Array | null;
}

function checkIds(...ids: string[]): void {
  if (!ids.every((id) => UUID_RE.test(id))) {
    throw new GivingError("invalid_input");
  }
}

export function createStatementsRepository(deps: StatementsDeps) {
  const zone = GIVING_TIME_ZONE;

  /**
   * One donor's gifts that aren't deleted, newest first: a contact's, or an address's unlinked.
   * An erased donor's gifts are no address's: several erased donors can share one.
   */
  function giftsOf(
    tx: AppTransaction,
    scope: LedgerScope,
    donor: { personId: string } | { emailIndex: Buffer },
  ) {
    const personId = "personId" in donor ? donor.personId : null;
    const emailIndex = "emailIndex" in donor ? donor.emailIndex : null;
    return tx<GiftRow[]>`
      select d.id::text as id,
             to_char(coalesce(p.settled_at, p.created_at) at time zone ${zone}, 'YYYY-MM-DD')
               as received_on,
             c.title as campaign_title, d.method, p.amount_cents, p.refunded_cents,
             p.status as payment_status, r.number as receipt_number, d.donor_name
      from app.donations d
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      join app.giving_campaigns c
        on c.org_id = d.org_id and c.community_id = d.community_id and c.id = d.campaign_id
      left join app.giving_receipts r
        on r.org_id = p.org_id and r.community_id = p.community_id and r.payment_id = p.id
      where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
        and d.deleted_at is null
        and case when ${personId}::uuid is not null then d.person_id = ${personId}::uuid
          else d.person_id is null and d.donor_email_bidx = ${emailIndex}::bytea and not d.donor_erased end
      order by coalesce(p.settled_at, p.created_at) desc, d.id desc
    `;
  }

  async function contactOf(tx: AppTransaction, personId: string) {
    const visible = await visiblePersonIds(tx, [personId], { childView: "presence" });
    const read = visible.length === 0 ? null : await deps.contacts.read(tx, personId);
    if (read === null) {
      throw new GivingError("contact_gone");
    }
    return read;
  }

  async function build(
    tx: AppTransaction,
    scope: LedgerScope,
    selector: StatementSelector,
    year: number | null,
    options: StatementOptions,
  ): Promise<Statement> {
    let personId = "personId" in selector ? selector.personId : null;
    let gift: {
      donor_name: Uint8Array | null;
      donor_email: Uint8Array | null;
      donor_erased: boolean;
    } | null = null;
    let emailIndex: Buffer | null = null;
    if ("donationId" in selector) {
      const [row] = await tx<
        {
          person_id: string | null;
          donor_name: Uint8Array | null;
          donor_email: Uint8Array | null;
          donor_email_bidx: Uint8Array | null;
          donor_erased: boolean;
        }[]
      >`
        select person_id::text as person_id, donor_name, donor_email, donor_email_bidx,
               donor_erased
        from app.donations
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${selector.donationId}::uuid and deleted_at is null
      `;
      if (row === undefined) {
        throw new GivingError("not_found");
      }
      personId = row.person_id;
      gift = row;
      emailIndex = row.donor_email_bidx === null ? null : Buffer.from(row.donor_email_bidx);
    }
    if (personId !== null && !options.mayReadContacts) {
      throw new GivingError("contact_view_required");
    }

    let donorName: string | null = null;
    let email: string | null = null;
    let rows: readonly GiftRow[];
    if (personId !== null) {
      const contact = await contactOf(tx, personId);
      donorName = oneLine(contact.name);
      email = contact.email;
      rows = await giftsOf(tx, scope, { personId });
    } else {
      // A name alone is not one donor, and neither is the address of an erased donor's gift: the
      // gift has to be linked to a contact first.
      if (gift === null || gift.donor_erased || gift.donor_email === null || emailIndex === null) {
        throw new GivingError("link_first");
      }
      const donationId = (selector as { donationId: string }).donationId;
      email = await deps.sealer.open(tx, {
        label: DONOR_EMAIL_LABEL,
        rowId: donationId,
        bytes: gift.donor_email,
      });
      donorName =
        gift.donor_name === null
          ? null
          : await deps.sealer.open(tx, {
              label: DONOR_NAME_LABEL,
              rowId: donationId,
              bytes: gift.donor_name,
            });
      rows = await giftsOf(tx, scope, { emailIndex });
    }

    const [settings] = await tx<
      { legal_name: string | null; abn: string | null; is_dgr: boolean }[]
    >`
      select legal_name, abn, is_dgr from app.giving_settings
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    if (settings === undefined || settings.legal_name === null) {
      throw new GivingError("legal_name_required");
    }

    const madeOn = todayInZone(deps.now(), zone);
    // Deleted, disputed, in-review and unpaid gifts are left out without a word.
    const counted = rows.filter((row) => row.payment_status === "paid");
    const years = [...new Set(counted.map((row) => financialYearOf(row.received_on)))].sort(
      (a, b) => b - a,
    );
    const financialYear = year ?? years[0] ?? financialYearOf(madeOn);
    const days = financialYearDays(financialYear);
    const within = counted
      .filter((row) => row.received_on >= days.from && row.received_on <= days.to)
      .reverse();

    const names: (string | null)[] = [];
    if (personId === null) {
      for (const row of within) {
        names.push(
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
    const differ = new Set(names.filter((name) => name !== null)).size > 1;
    const lines = within.map((row, index) => ({
      receivedOn: row.received_on,
      campaignTitle: row.campaign_title,
      method: row.method,
      receiptNumber: row.receipt_number,
      amountCents: row.amount_cents,
      refundedCents: row.refunded_cents,
      donorName: differ ? (names[index] ?? null) : null,
    }));
    const totalCents = lines.reduce((sum, l) => sum + l.amountCents - l.refundedCents, 0);
    const rendered = renderStatement({
      legalName: settings.legal_name,
      abn: settings.abn,
      isDgr: settings.is_dgr,
      donorName,
      financialYear,
      madeOn,
      lines,
      totalCents,
    });
    return {
      financialYear,
      years,
      madeOn,
      donorName,
      email,
      personId,
      legalName: settings.legal_name,
      abn: settings.abn,
      lines,
      totalCents,
      ...rendered,
    };
  }

  function check(scope: LedgerScope, selector: StatementSelector, year: number | null): void {
    checkIds(
      scope.orgId,
      scope.communityId,
      "personId" in selector ? selector.personId : selector.donationId,
    );
    if (year !== null && (!Number.isInteger(year) || year < 2000 || year > 9999)) {
      throw new GivingError("invalid_input");
    }
  }

  const idsOf = (selector: StatementSelector, statement: Statement): StatementIds => ({
    personId: statement.personId,
    donationId: "donationId" in selector ? selector.donationId : null,
    financialYear: statement.financialYear,
  });

  return {
    async readContactGiving(
      scope: LedgerScope,
      personId: string,
      hooks: { onRead?: (tx: AppTransaction) => Promise<void> } = {},
    ): Promise<ContactGiving> {
      checkIds(scope.orgId, scope.communityId, personId);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        await contactOf(tx, personId);
        const rows = await giftsOf(tx, scope, { personId });
        const financialYear = financialYearOf(todayInZone(deps.now(), zone));
        const total = (year: number) =>
          rows
            .filter(
              (row) => row.payment_status === "paid" && financialYearOf(row.received_on) === year,
            )
            .reduce((sum, row) => sum + row.amount_cents - row.refunded_cents, 0);
        await hooks.onRead?.(tx);
        return {
          financialYear,
          thisYearCents: total(financialYear),
          lastYearCents: total(financialYear - 1),
          gifts: rows.slice(0, PANEL_MAX).map((row) => ({
            id: row.id,
            receivedOn: row.received_on,
            campaignTitle: row.campaign_title,
            method: row.method,
            amountCents: row.amount_cents,
            refundedCents: row.refunded_cents,
            paymentStatus: row.payment_status,
            receiptNumber: row.receipt_number,
          })),
        };
      });
    },

    async readStatement(
      scope: LedgerScope,
      selector: StatementSelector,
      financialYear: number | null,
      options: StatementOptions & {
        onRead?: (tx: AppTransaction, ids: StatementIds) => Promise<void>;
      },
    ): Promise<Statement> {
      check(scope, selector, financialYear);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const statement = await build(tx, scope, selector, financialYear, options);
        await options.onRead?.(tx, idsOf(selector, statement));
        return statement;
      });
    },

    /**
     * Emails the statement to the contact's address, or to the gift's. A refusal by the mail
     * service is answered `failed`, and nothing is recorded.
     */
    async sendStatement(
      scope: LedgerScope,
      selector: StatementSelector,
      financialYear: number,
      options: StatementOptions & {
        actorUserId: string;
        onSent?: (tx: AppTransaction, ids: StatementIds) => Promise<void>;
      },
    ): Promise<"sent" | "failed"> {
      check(scope, selector, financialYear);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const statement = await build(tx, scope, selector, financialYear, options);
        if (statement.lines.length === 0) {
          throw new GivingError("no_gifts");
        }
        if (statement.email === null) {
          throw new GivingError("no_email");
        }
        try {
          await deps.mail.send({
            to: statement.email,
            subject: statement.subject,
            text: statement.text,
          });
        } catch {
          return "failed";
        }
        await options.onSent?.(tx, idsOf(selector, statement));
        if (statement.personId !== null) {
          await recordPersonActivity(tx, {
            personId: statement.personId,
            kind: "giving_statement_sent",
            actorUserId: options.actorUserId,
            now: deps.now(),
            detail: { financialYear },
          });
        }
        return "sent";
      });
    },
  };
}

export type StatementsRepository = ReturnType<typeof createStatementsRepository>;
