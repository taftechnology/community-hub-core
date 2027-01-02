// A contact's giving and the yearly statement (specs 2026-12-31-gifts-by-hand and
// 2027-01-02-statements-for-all-donors).
import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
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
import {
  countedCents,
  countedGift,
  countYearDonors,
  listYearDonors,
  receivedDay,
  STATEMENT_SENDING_TIMEOUT_MS,
  type DonorState,
  type YearDonorCounts,
  type YearDonorPage,
} from "./year-donors.js";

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

/**
 * `refused` and `throttled` were not taken by the mail service. `unsure` may have been: a timeout
 * or any answer that isn't clear.
 */
export type StatementMailResult = "sent" | "refused" | "throttled" | "unsure";

export interface StatementMail {
  send(message: { to: string; subject: string; text: string }): Promise<StatementMailResult>;
}

export type StatementOutcome = "sent" | "failed" | "unsure";

/** A statement claimed and about to be sent. It holds an address: never log it. */
export interface StatementClaim {
  readonly id: string;
  readonly ids: StatementIds;
  readonly message: { readonly to: string; readonly subject: string; readonly text: string };
}

/**
 * The lock a claim is made under, so that one donor can't be claimed twice. Held to the end of the
 * transaction. The single send and a run both take it.
 */
export async function lockStatementsIn(tx: AppTransaction): Promise<void> {
  await tx`select pg_advisory_xact_lock(
    hashtextextended('giving.statements:' || current_setting('app.community_id'), 0))`;
}

export interface StatementsDeps {
  readonly sql: Sql;
  readonly now: () => Date;
  readonly sealer: DonorSealer;
  readonly contacts: GiftContacts;
  readonly mail: StatementMail;
  /** A contact's address, by the rule of every email to contacts, or null. */
  readonly mailable: (tx: AppTransaction, personId: string) => Promise<string | null>;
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
  /** Whether a statement counts it. */
  counted: boolean;
  /** What it adds to a statement's total. */
  cents: number;
}

interface Built {
  readonly statement: Statement;
  readonly giftIds: readonly string[];
  /** The index of an address without a contact; null for a contact. */
  readonly emailIndex: Buffer | null;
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
      select d.id::text as id, to_char(${receivedDay(tx)}, 'YYYY-MM-DD') as received_on,
             ${countedGift(tx)} as counted, ${countedCents(tx)} as cents,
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

  async function contactOf(tx: AppTransaction, personId: string, lock?: "share") {
    const visible = await visiblePersonIds(tx, [personId], {
      childView: "presence",
      ...(lock === undefined ? {} : { lock }),
    });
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
    lock?: "share",
  ): Promise<Built> {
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
      const contact = await contactOf(tx, personId, lock);
      donorName = oneLine(contact.name);
      email = await deps.mailable(tx, personId);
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
    const counted = rows.filter((row) => row.counted);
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
    const totalCents = within.reduce((sum, row) => sum + row.cents, 0);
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
      statement: {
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
      },
      giftIds: within.map((row) => row.id),
      emailIndex: personId === null ? emailIndex : null,
    };
  }

  function checkYear(scope: LedgerScope, year: number): void {
    checkIds(scope.orgId, scope.communityId);
    if (!Number.isInteger(year) || year < 2000 || year > 9999) {
      throw new GivingError("invalid_input");
    }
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
            .filter((row) => row.counted && financialYearOf(row.received_on) === year)
            .reduce((sum, row) => sum + row.cents, 0);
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
        const { statement } = await build(tx, scope, selector, financialYear, options);
        await options.onRead?.(tx, idsOf(selector, statement));
        return statement;
      });
    },

    async countYearDonors(scope: LedgerScope, financialYear: number): Promise<YearDonorCounts> {
      checkYear(scope, financialYear);
      return withAppTransaction(deps.sql, scope, (tx) =>
        countYearDonors(tx, scope, financialYear, deps.now()),
      );
    },

    async listYearDonors(
      scope: LedgerScope,
      financialYear: number,
      options: {
        state?: DonorState;
        after?: string;
        onRead?: (tx: AppTransaction) => Promise<void>;
      } = {},
    ): Promise<YearDonorPage> {
      checkYear(scope, financialYear);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const page = await listYearDonors(tx, scope, financialYear, {
          now: deps.now(),
          sealer: deps.sealer,
          state: options.state,
          after: options.after,
        });
        await options.onRead?.(tx);
        return page;
      });
    },

    /**
     * Emails one donor's statement to the contact's address, or to the gift's: claimed, sent with
     * no transaction open, then settled. A donor who waits or is being sent is refused. One that
     * was sent can be sent again, as staff asked.
     */
    async sendStatement(
      scope: LedgerScope,
      selector: StatementSelector,
      financialYear: number,
      options: StatementOptions & {
        actorUserId: string;
        onSent?: (tx: AppTransaction, ids: StatementIds) => Promise<void>;
      },
    ): Promise<StatementOutcome> {
      check(scope, selector, financialYear);
      const claim = await withAppTransaction(deps.sql, scope, (tx) =>
        claimStatement(tx, scope, selector, financialYear, options),
      );
      const result = await deliverStatement(claim);
      return settleStatement(scope, claim, result, options);
    },

    deliverStatement,
    settleStatement,
  };

  /**
   * Builds one donor's statement, reads the address and writes the row as `sending`, in the
   * caller's transaction and under the community's lock, so that what is emailed is one donor's at
   * one moment. The caller commits before delivering. This claims a donor who has no waiting row;
   * a run, which has one, takes the same lock and builder.
   */
  async function claimStatement(
    tx: AppTransaction,
    scope: LedgerScope,
    selector: StatementSelector,
    financialYear: number,
    options: StatementOptions,
  ): Promise<StatementClaim> {
    await lockStatementsIn(tx);
    const built = await build(tx, scope, selector, financialYear, options, "share");
    const { statement, giftIds, emailIndex } = built;
    const ids = idsOf(selector, statement);
    const personId = ids.personId;
    const donationId = personId === null ? ids.donationId : null;
    const stale = new Date(deps.now().getTime() - STATEMENT_SENDING_TIMEOUT_MS);

    // This donor's rows of the year: by contact, or by the address of the gift a row names.
    const theirs = () => tx`
      s.org_id = ${scope.orgId}::uuid and s.community_id = ${scope.communityId}::uuid
      and s.financial_year = ${financialYear}
      and (s.person_id = ${personId}::uuid or exists (
        select 1 from app.donations own
        where own.org_id = s.org_id and own.community_id = s.community_id
          and own.id = s.donation_id and own.donor_email_bidx = ${emailIndex}::bytea
      ))
    `;
    // A claim nobody settled no longer holds the donor: it may have been sent.
    await tx`
      update app.giving_statements s set status = 'unsure'
      where ${theirs()} and s.status = 'sending' and s.status_at <= ${stale}
    `;
    const [queued] = await tx`
      select 1 from app.giving_statements s
      where ${theirs()} and s.status in ('waiting', 'sending')
      limit 1
    `;
    if (queued !== undefined) {
      throw new GivingError("statement_queued");
    }
    if (statement.lines.length === 0) {
      throw new GivingError("no_gifts");
    }
    if (statement.email === null) {
      throw new GivingError("no_email");
    }

    const [before] = await tx<{ again: boolean }[]>`
      select exists (
        select 1 from app.giving_statements s
        where ${theirs()} and s.status in ('sent', 'unsure')
      ) or exists (
        select 1
        from app.giving_statement_gifts g
        join app.giving_statements s
          on s.org_id = g.org_id and s.community_id = g.community_id and s.id = g.statement_id
        where g.org_id = ${scope.orgId}::uuid and g.community_id = ${scope.communityId}::uuid
          and s.financial_year = ${financialYear} and s.status = 'sent'
          and g.donation_id = any(${giftIds as string[]}::uuid[])
      ) as again
    `;
    const id = newId();
    // The total and the gifts are kept from the claim, so that one nothing settled can still be
    // marked as sent. Only a sent statement's count for anything.
    await tx`
      insert into app.giving_statements
        (org_id, community_id, id, financial_year, person_id, donation_id, status, status_at,
         again, total_cents)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${financialYear},
        ${personId}::uuid, ${donationId}::uuid, 'sending', ${deps.now()}, ${before?.again === true},
        ${statement.totalCents})
    `;
    await tx`
      insert into app.giving_statement_gifts (org_id, community_id, statement_id, donation_id)
      select ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, gift
      from unnest(${giftIds as string[]}::uuid[]) as gift
    `;
    return {
      id,
      ids,
      message: { to: statement.email, subject: statement.subject, text: statement.text },
    };
  }

  /** The send alone, outside any transaction. An adapter that throws gave no clear answer. */
  async function deliverStatement(claim: StatementClaim): Promise<StatementMailResult> {
    try {
      return await deps.mail.send(claim.message);
    } catch {
      return "unsure";
    }
  }

  /**
   * Writes what became of a claim, with the audit row and the activity line of one that was sent.
   * The row may be gone, because erasing a contact removes it. `throttled` was not taken, which for
   * a single send is `failed`; a run puts its row back to wait instead of coming here.
   */
  async function settleStatement(
    scope: LedgerScope,
    claim: StatementClaim,
    result: StatementMailResult,
    options: {
      actorUserId: string;
      onSent?: (tx: AppTransaction, ids: StatementIds) => Promise<void>;
    },
  ): Promise<StatementOutcome> {
    const outcome: StatementOutcome =
      result === "sent" ? "sent" : result === "unsure" ? "unsure" : "failed";
    const { personId, financialYear } = claim.ids;
    return withAppTransaction(deps.sql, scope, async (tx) => {
      // The contact first, in the order an erasure takes the two rows.
      const visible =
        personId !== null &&
        (await visiblePersonIds(tx, [personId], { childView: "presence", lock: "share" })).length >
          0;
      await tx`
        update app.giving_statements
        set status = ${outcome}, status_at = ${deps.now()},
            total_cents = case when ${outcome === "failed"} then null else total_cents end
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${claim.id}::uuid and status in ('sending', 'unsure')
      `;
      if (outcome === "failed") {
        await tx`
          delete from app.giving_statement_gifts
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and statement_id = ${claim.id}::uuid
        `;
      }
      if (outcome === "sent") {
        await options.onSent?.(tx, claim.ids);
        if (personId !== null && visible) {
          await recordPersonActivity(tx, {
            personId,
            kind: "giving_statement_sent",
            actorUserId: options.actorUserId,
            now: deps.now(),
            detail: { financialYear },
          });
        }
      }
      return outcome;
    });
  }
}

export type StatementsRepository = ReturnType<typeof createStatementsRepository>;
