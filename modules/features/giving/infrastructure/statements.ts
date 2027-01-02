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
  endRunIn,
  lockStatementsIn,
  openRunIn,
  runIsTooOld,
  startRunIn,
  stopRunIn,
  type StatementRunState,
} from "./statement-runs.js";
import {
  countedCents,
  countedGift,
  countYearDonors,
  DONOR_STATES,
  listStatementYears,
  listYearDonors,
  mayHaveGone,
  readStatementRun,
  receivedDay,
  requireEndedYear,
  STATEMENT_SENDING_TIMEOUT_MS,
  type DonorState,
  type YearDonorCounts,
  type YearDonorPage,
  type YearStatementRun,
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

export { lockStatementsIn };

/** What the screen of a year's statements reads, all at one moment. */
export interface StatementScreen extends YearDonorPage {
  /** The year listed, or null when no year can be chosen. */
  readonly financialYear: number | null;
  readonly years: readonly number[];
  /** Without a legal name in Giving settings nothing can be made or sent. */
  readonly legalNameMissing: boolean;
  readonly counts: YearDonorCounts;
  readonly run: YearStatementRun | null;
}

export interface PrintedStatement {
  readonly key: string;
  readonly subject: string;
  readonly text: string;
}

/** What staff decide for one donor whose statement didn't clearly go. */
export type StatementAction = "try_again" | "send_again" | "mark_sent";

/**
 * A run's next row. `left`: its donor left the run. `later`: a gift of theirs is on a send that is
 * going. `wait`: the community can't make a statement now. `none`: nothing waits.
 */
export type QueuedClaim =
  | {
      readonly kind: "claimed";
      readonly claim: StatementClaim;
      readonly runId: string;
      readonly startedBy: string;
    }
  | { readonly kind: "left" | "later" | "wait" | "none" };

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

/** A donor as the rows of statements know them: a contact, or an address's index. */
interface DonorKey {
  readonly personId: string | null;
  readonly emailIndex: Buffer | null;
}

/** This donor's rows of the year: by contact, or by the address of the gift a row names. */
function theirRows(tx: AppTransaction, scope: LedgerScope, year: number, donor: DonorKey) {
  return tx`
    s.org_id = ${scope.orgId}::uuid and s.community_id = ${scope.communityId}::uuid
    and s.financial_year = ${year}
    and ${
      donor.personId !== null
        ? tx`s.person_id = ${donor.personId}::uuid`
        : tx`s.donation_id in (
            select own.id from app.donations own
            where own.org_id = ${scope.orgId}::uuid and own.community_id = ${scope.communityId}::uuid
              and own.donor_email_bidx = ${donor.emailIndex}::bytea
          )`
    }
  `;
}

/** A claim nobody settled no longer holds the donor: it may have been sent. */
async function expireTheirsIn(
  tx: AppTransaction,
  scope: LedgerScope,
  year: number,
  donor: DonorKey,
  now: Date,
): Promise<void> {
  const stale = new Date(now.getTime() - STATEMENT_SENDING_TIMEOUT_MS);
  await tx`
    update app.giving_statements s set status = 'unsure'
    where ${theirRows(tx, scope, year, donor)} and s.status = 'sending' and s.status_at <= ${stale}
  `;
}

/** Whether a gift is on a row of the year that `counts` picks and that is none of the donor's own. */
async function onAnothersIn(
  tx: AppTransaction,
  scope: LedgerScope,
  year: number,
  donor: DonorKey,
  giftIds: readonly string[],
  counts: ReturnType<typeof mayHaveGone>,
): Promise<boolean> {
  const [row] = await tx<{ found: boolean }[]>`
    with mine as (
      select s.id from app.giving_statements s where ${theirRows(tx, scope, year, donor)}
    )
    select exists (
      select 1
      from app.giving_statement_gifts g
      join app.giving_statements s
        on s.org_id = g.org_id and s.community_id = g.community_id and s.id = g.statement_id
      where g.org_id = ${scope.orgId}::uuid and g.community_id = ${scope.communityId}::uuid
        and g.donation_id = any(${giftIds as string[]}::uuid[])
        and s.financial_year = ${year} and ${counts}
      group by g.donation_id
      having bool_and(s.id not in (select id from mine))
    ) as found
  `;
  return row?.found === true;
}

/** The total and the gifts are kept from the claim. Only a sent statement's count for anything. */
async function writeGiftsIn(
  tx: AppTransaction,
  scope: LedgerScope,
  statementId: string,
  giftIds: readonly string[],
): Promise<void> {
  await tx`
    insert into app.giving_statement_gifts (org_id, community_id, statement_id, donation_id)
    select ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${statementId}::uuid, gift
    from unnest(${giftIds as string[]}::uuid[]) as gift
  `;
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
     * The years, one year's counts and a page of its donors, and the run, in one transaction.
     * Without a year it is the newest that can be chosen.
     */
    async readStatementScreen(
      scope: LedgerScope,
      options: {
        financialYear?: number | undefined;
        state?: DonorState | undefined;
        after?: string | undefined;
        /** No page of donors, so no name is opened and `onRead` isn't told. */
        progressOnly?: boolean | undefined;
        onRead?: (tx: AppTransaction, page: YearDonorPage) => Promise<void>;
      } = {},
    ): Promise<StatementScreen> {
      checkIds(scope.orgId, scope.communityId);
      if (options.financialYear !== undefined) {
        checkYear(scope, options.financialYear);
        requireEndedYear(options.financialYear, deps.now());
      }
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const now = deps.now();
        const years = await listStatementYears(tx, scope, now);
        const financialYear = options.financialYear ?? years[0] ?? null;
        const [settings] = await tx<{ legal_name: string | null }[]>`
          select legal_name from app.giving_settings
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        `;
        let page: YearDonorPage = { donors: [], next: null };
        let counts: YearDonorCounts = {
          states: Object.fromEntries(DONOR_STATES.map((state) => [state, 0])) as Record<
            DonorState,
            number
          >,
          nobodyGifts: 0,
          deletedContacts: 0,
          mixedAddresses: 0,
          changedToEmail: 0,
        };
        if (financialYear !== null) {
          counts = await countYearDonors(tx, scope, financialYear, now);
          if (!options.progressOnly) {
            page = await listYearDonors(tx, scope, financialYear, {
              now,
              sealer: deps.sealer,
              state: options.state,
              after: options.after,
            });
          }
        }
        const run = await readStatementRun(tx, scope, now);
        if (!options.progressOnly) {
          await options.onRead?.(tx, page);
        }
        return {
          ...page,
          financialYear,
          years,
          legalNameMissing: !settings?.legal_name,
          counts,
          run,
        };
      });
    },

    /**
     * The statements of one page of the donors to print, in the list's order, each made by the
     * builder of the email. One that can't be made any more is left out. Nothing changes.
     */
    async printStatements(
      scope: LedgerScope,
      financialYear: number,
      options: {
        after?: string | undefined;
        onPrinted?: (tx: AppTransaction, keys: readonly string[]) => Promise<void>;
      } = {},
    ): Promise<{ statements: PrintedStatement[]; next: string | null }> {
      checkYear(scope, financialYear);
      requireEndedYear(financialYear, deps.now());
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const page = await listYearDonors(tx, scope, financialYear, {
          now: deps.now(),
          sealer: deps.sealer,
          state: "to_print",
          after: options.after,
        });
        const statements: PrintedStatement[] = [];
        for (const donor of page.donors) {
          let built: Built;
          try {
            built = await build(tx, scope, donor.donor, financialYear, { mayReadContacts: true });
          } catch (error) {
            // Deleted or gone since the page was read.
            if (
              error instanceof GivingError &&
              ["contact_gone", "not_found", "link_first"].includes(error.code)
            ) {
              continue;
            }
            throw error;
          }
          const { lines, subject, text } = built.statement;
          if (lines.length > 0) {
            statements.push({ key: donor.key, subject, text });
          }
        }
        await options.onPrinted?.(
          tx,
          statements.map((made) => made.key),
        );
        return { statements, next: page.next };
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
    claimQueued,
    returnQueued,

    /** Queues the year's donors who can be emailed and haven't been sent one. */
    async startRun(
      scope: LedgerScope,
      financialYear: number,
      options: {
        actorUserId: string;
        includeChanged: boolean;
        onStarted?: (tx: AppTransaction, run: { runId: string; queued: number }) => Promise<void>;
      },
    ): Promise<{ runId: string; queued: number }> {
      checkYear(scope, financialYear);
      checkIds(options.actorUserId);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const run = await startRunIn(tx, scope, financialYear, {
          now: deps.now(),
          includeChanged: options.includeChanged,
          actorUserId: options.actorUserId,
        });
        await options.onStarted?.(tx, run);
        return run;
      });
    },

    /** False when no run was going. */
    async stopRun(
      scope: LedgerScope,
      options: {
        actorUserId: string;
        onStopped?: (tx: AppTransaction, run: { runId: string }) => Promise<void>;
      },
    ): Promise<boolean> {
      checkIds(scope.orgId, scope.communityId, options.actorUserId);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const run = await stopRunIn(tx, scope, {
          now: deps.now(),
          actorUserId: options.actorUserId,
        });
        if (run !== null) {
          await options.onStopped?.(tx, run);
        }
        return run !== null;
      });
    },

    async endRun(scope: LedgerScope): Promise<StatementRunState> {
      checkIds(scope.orgId, scope.communityId);
      return withAppTransaction(deps.sql, scope, (tx) => endRunIn(tx, scope, deps.now()));
    },

    /**
     * Staff decide what happens to one donor's statement. `try_again` and `send_again` send it
     * now, by the single send's path; `mark_sent` records an uncertain one as sent.
     */
    async resolveStatement(
      scope: LedgerScope,
      selector: StatementSelector,
      financialYear: number,
      action: StatementAction,
      options: StatementOptions & {
        actorUserId: string;
        onSent?: (tx: AppTransaction, ids: StatementIds) => Promise<void>;
        onMarked?: (tx: AppTransaction, ids: StatementIds) => Promise<void>;
      },
    ): Promise<StatementOutcome> {
      check(scope, selector, financialYear);
      requireEndedYear(financialYear, deps.now());
      if (action !== "mark_sent") {
        const claim = await withAppTransaction(deps.sql, scope, async (tx) => {
          await lockStatementsIn(tx);
          const donor = await donorOf(tx, scope, selector, options);
          await rowToDecideIn(tx, scope, financialYear, donor, action);
          const made = await claimStatement(tx, scope, selector, financialYear, options);
          // A gift that is on another's by now goes again only when staff ask for a new one.
          if (action === "try_again" && made.again) {
            throw new GivingError("statement_changed");
          }
          return made;
        });
        return settleStatement(scope, claim, await deliverStatement(claim), options);
      }
      return withAppTransaction(deps.sql, scope, async (tx) => {
        await lockStatementsIn(tx);
        const donor = await donorOf(tx, scope, selector, options);
        const { personId } = donor;
        // The contact first, in the order an erasure takes the two rows.
        const visible =
          personId !== null &&
          (await visiblePersonIds(tx, [personId], { childView: "presence", lock: "share" }))
            .length > 0;
        const id = await rowToDecideIn(tx, scope, financialYear, donor, action);
        await tx`
          update app.giving_statements set status = 'sent'
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
        `;
        await options.onMarked?.(tx, {
          personId,
          donationId: "donationId" in selector ? selector.donationId : null,
          financialYear,
        });
        if (personId !== null && visible) {
          await recordPersonActivity(tx, {
            personId,
            kind: "giving_statement_sent",
            actorUserId: options.actorUserId,
            now: deps.now(),
            detail: { financialYear },
          });
        }
        return "sent" as const;
      });
    },
  };

  /**
   * Builds one donor's statement, reads the address and writes the row as `sending`, in the
   * caller's transaction and under the community's lock, so that what is emailed is one donor's at
   * one moment. The caller commits before delivering. This claims a donor who has no waiting row;
   * a run, which has one, takes the same lock and builder. `again` says it was sent before, or a
   * gift was on another's.
   */
  async function claimStatement(
    tx: AppTransaction,
    scope: LedgerScope,
    selector: StatementSelector,
    financialYear: number,
    options: StatementOptions,
  ): Promise<StatementClaim & { readonly again: boolean }> {
    await lockStatementsIn(tx);
    const built = await build(tx, scope, selector, financialYear, options, "share");
    const { statement, giftIds, emailIndex } = built;
    const ids = idsOf(selector, statement);
    const personId = ids.personId;
    const donationId = personId === null ? ids.donationId : null;
    const donor: DonorKey = { personId, emailIndex };

    await expireTheirsIn(tx, scope, financialYear, donor, deps.now());
    const [queued] = await tx`
      select 1 from app.giving_statements s
      where ${theirRows(tx, scope, financialYear, donor)} and s.status in ('waiting', 'sending')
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
        where ${theirRows(tx, scope, financialYear, donor)} and s.status in ('sent', 'unsure')
      ) or exists (
        select 1
        from app.giving_statement_gifts g
        join app.giving_statements s
          on s.org_id = g.org_id and s.community_id = g.community_id and s.id = g.statement_id
        where g.org_id = ${scope.orgId}::uuid and g.community_id = ${scope.communityId}::uuid
          and s.financial_year = ${financialYear} and ${mayHaveGone(tx, deps.now())}
          and g.donation_id = any(${giftIds as string[]}::uuid[])
      ) as again
    `;
    const again = before?.again === true;
    const id = newId();
    // Kept from the claim, so that one nothing settled can still be marked as sent.
    await tx`
      insert into app.giving_statements
        (org_id, community_id, id, financial_year, person_id, donation_id, status, status_at,
         again, total_cents)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${financialYear},
        ${personId}::uuid, ${donationId}::uuid, 'sending', ${deps.now()}, ${again},
        ${statement.totalCents})
    `;
    await writeGiftsIn(tx, scope, id, giftIds);
    return {
      id,
      ids,
      again,
      message: { to: statement.email, subject: statement.subject, text: statement.text },
    };
  }

  /**
   * The gift that stands for an address now: its latest counted, unlinked gift of the year. The
   * row's own gift only gives the index, whatever became of it.
   */
  async function addressGiftNow(
    tx: AppTransaction,
    scope: LedgerScope,
    rowGiftId: string,
    financialYear: number,
  ): Promise<string | null> {
    const days = financialYearDays(financialYear);
    const [gift] = await tx<{ id: string }[]>`
      select d.id::text as id
      from app.donations own
      join app.donations d
        on d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
        and d.donor_email_bidx = own.donor_email_bidx
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      where own.org_id = ${scope.orgId}::uuid and own.community_id = ${scope.communityId}::uuid
        and own.id = ${rowGiftId}::uuid
        and d.person_id is null and not d.donor_erased and d.donor_email is not null
        and ${countedGift(tx)}
        and ${receivedDay(tx)} between ${days.from}::text::date and ${days.to}::text::date
      order by coalesce(p.settled_at, p.created_at) desc, d.id desc
      limit 1
    `;
    return gift?.id ?? null;
  }

  /** The run's next row, claimed as the single send claims, or taken out of the run. */
  async function claimQueuedIn(
    tx: AppTransaction,
    scope: LedgerScope,
    onPicked: (rowId: string) => void,
  ): Promise<QueuedClaim> {
    await lockStatementsIn(tx);
    const run = await openRunIn(tx, scope);
    if (run === null || runIsTooOld(run, deps.now())) {
      return { kind: "none" };
    }
    // Without a legal name there is no statement: the run waits for one.
    const [settings] = await tx<{ legal_name: string | null }[]>`
      select legal_name from app.giving_settings
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    if (!settings?.legal_name) {
      return { kind: "wait" };
    }
    const [row] = await tx<
      { id: string; person_id: string | null; donation_id: string | null; again: boolean }[]
    >`
      select id::text as id, person_id::text as person_id, donation_id::text as donation_id, again
      from app.giving_statements
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and run_id = ${run.id}::uuid and status = 'waiting'
      order by status_at, id
      limit 1
    `;
    if (row === undefined) {
      return { kind: "none" };
    }
    onPicked(row.id);
    const leave = async (): Promise<QueuedClaim> => {
      await tx`
        delete from app.giving_statements
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${row.id}::uuid and status = 'waiting'
      `;
      return { kind: "left" };
    };

    let selector: StatementSelector;
    if (row.person_id !== null) {
      selector = { personId: row.person_id };
    } else {
      const gift = await addressGiftNow(tx, scope, row.donation_id!, run.financialYear);
      if (gift === null) {
        return leave();
      }
      selector = { donationId: gift };
    }
    let built: Built;
    try {
      built = await build(
        tx,
        scope,
        selector,
        run.financialYear,
        { mayReadContacts: true },
        "share",
      );
    } catch (error) {
      if (error instanceof GivingError && error.code === "contact_gone") {
        return leave();
      }
      throw error;
    }
    const { statement, giftIds, emailIndex } = built;
    // Nothing to state, or no address that may be used.
    if (statement.totalCents <= 0 || statement.email === null) {
      return leave();
    }
    const donor: DonorKey = { personId: statement.personId, emailIndex };
    if (!row.again) {
      const [sent] = await tx`
        select 1 from app.giving_statements s
        where ${theirRows(tx, scope, run.financialYear, donor)} and s.status = 'sent'
        limit 1
      `;
      if (
        sent !== undefined ||
        (await onAnothersIn(
          tx,
          scope,
          run.financialYear,
          donor,
          giftIds,
          mayHaveGone(tx, deps.now()),
        ))
      ) {
        return leave();
      }
      // A send that is going may put the gift on another's: wait to see.
      const going = tx`s.status = 'sending'`;
      if (await onAnothersIn(tx, scope, run.financialYear, donor, giftIds, going)) {
        await toBackIn(tx, scope, row.id);
        return { kind: "later" };
      }
    }
    await tx`
      update app.giving_statements
      set status = 'sending', status_at = ${deps.now()}, total_cents = ${statement.totalCents}
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and id = ${row.id}::uuid and status = 'waiting'
    `;
    await writeGiftsIn(tx, scope, row.id, giftIds);
    return {
      kind: "claimed",
      runId: run.id,
      startedBy: run.startedBy,
      claim: {
        id: row.id,
        ids: idsOf(selector, statement),
        message: { to: statement.email, subject: statement.subject, text: statement.text },
      },
    };
  }

  /** Puts a waiting row behind the others. */
  async function toBackIn(tx: AppTransaction, scope: LedgerScope, rowId: string): Promise<void> {
    await tx`
      update app.giving_statements set status_at = ${deps.now()}
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and id = ${rowId}::uuid and status = 'waiting'
    `;
  }

  /**
   * Claims the next statement of the community's run. One that can't be made goes behind the
   * others, so that it doesn't hold them up, and the error is thrown.
   */
  async function claimQueued(scope: LedgerScope): Promise<QueuedClaim> {
    checkIds(scope.orgId, scope.communityId);
    let picked: string | undefined;
    try {
      return await withAppTransaction(deps.sql, scope, (tx) =>
        claimQueuedIn(tx, scope, (rowId) => {
          picked = rowId;
        }),
      );
    } catch (error) {
      const rowId = picked;
      if (rowId !== undefined) {
        await withAppTransaction(deps.sql, scope, (tx) => toBackIn(tx, scope, rowId));
      }
      throw error;
    }
  }

  /**
   * A run's claim the mail service didn't take: it waits again, without its total and gifts. When
   * the run has ended meanwhile, the row goes instead.
   */
  async function returnQueued(scope: LedgerScope, claim: StatementClaim): Promise<void> {
    await withAppTransaction(deps.sql, scope, async (tx) => {
      await lockStatementsIn(tx);
      const open = await openRunIn(tx, scope);
      const [row] = await tx<{ open: boolean }[]>`
        select coalesce(run_id = ${open?.id ?? null}::uuid, false) as open
        from app.giving_statements
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${claim.id}::uuid and status in ('sending', 'unsure')
      `;
      if (row === undefined) {
        return;
      }
      if (!row.open) {
        await tx`
          delete from app.giving_statements
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${claim.id}::uuid
        `;
        return;
      }
      await tx`
        delete from app.giving_statement_gifts
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and statement_id = ${claim.id}::uuid
      `;
      await tx`
        update app.giving_statements
        set status = 'waiting', status_at = ${deps.now()}, total_cents = null
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${claim.id}::uuid
      `;
    });
  }

  /** Who a selector's rows belong to. It reads no statement: a contact may have no gift left. */
  async function donorOf(
    tx: AppTransaction,
    scope: LedgerScope,
    selector: StatementSelector,
    options: StatementOptions,
  ): Promise<DonorKey> {
    let donor: DonorKey;
    if ("personId" in selector) {
      donor = { personId: selector.personId, emailIndex: null };
    } else {
      const [gift] = await tx<{ person_id: string | null; idx: Uint8Array | null }[]>`
        select person_id::text as person_id, donor_email_bidx as idx from app.donations
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${selector.donationId}::uuid
      `;
      if (gift === undefined) {
        throw new GivingError("not_found");
      }
      donor = {
        personId: gift.person_id,
        emailIndex: gift.person_id !== null || gift.idx === null ? null : Buffer.from(gift.idx),
      };
    }
    if (donor.personId !== null && !options.mayReadContacts) {
      throw new GivingError("contact_view_required");
    }
    return donor;
  }

  /**
   * The donor's row that the action is for, as the list's state says: `try_again` a refused one
   * with none sent or uncertain, the others an uncertain one newer than any sent.
   */
  async function rowToDecideIn(
    tx: AppTransaction,
    scope: LedgerScope,
    financialYear: number,
    donor: DonorKey,
    action: StatementAction,
  ): Promise<string> {
    await expireTheirsIn(tx, scope, financialYear, donor, deps.now());
    const [row] = await tx<{ id: string; status: string }[]>`
      select s.id::text as id, s.status from app.giving_statements s
      where ${theirRows(tx, scope, financialYear, donor)}
      order by case s.status
                 when 'waiting' then 0 when 'sending' then 0 when 'failed' then 2 else 1 end,
               s.status_at desc, (s.status = 'sent') desc, s.id desc
      limit 1
    `;
    if (row?.status === "waiting" || row?.status === "sending") {
      throw new GivingError("statement_queued");
    }
    if (row === undefined || row.status !== (action === "try_again" ? "failed" : "unsure")) {
      throw new GivingError("statement_changed");
    }
    return row.id;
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
