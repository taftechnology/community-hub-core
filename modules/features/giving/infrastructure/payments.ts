import { randomBytes } from "node:crypto";

import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import {
  GIFT_MAX_CENTS,
  GIFT_MIN_CENTS,
  GIVING_TIME_ZONE,
  todayInZone,
} from "../domain/campaign.js";
import {
  checkCheckout,
  CheckoutRefusal,
  type CheckoutFrequency,
  type CheckoutSplitInput,
} from "../domain/checkout.js";
import { GivingError } from "../domain/error.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_RE = /^[A-Za-z0-9_]{1,200}$/;

export interface PaymentScope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface OpenCheckoutInput {
  /** A campaign id or slug. */
  readonly campaign: string;
  readonly amountCents: number;
  readonly frequency: CheckoutFrequency;
  readonly splits: readonly CheckoutSplitInput[] | undefined;
  readonly anonymous: boolean;
  /** True once an operator has recorded that Stripe's own donor emails are off for this parish. */
  readonly stripeEmailsOff: boolean;
}

/** What checking a gift needs: everything the checkout takes but the anonymous flag. */
export type CheckGiftInput = Omit<OpenCheckoutInput, "anonymous">;

export interface GiftCheck {
  readonly campaignTitle: string;
  /** The campaign's own splits, in its order. */
  readonly splitNames: readonly string[];
}

export interface PendingGift {
  readonly paymentId: string;
  readonly reference: string;
  readonly campaignTitle: string;
  readonly providerAccountId: string;
}

/** What the thank-you page may show: nothing about the donor. */
export interface GiftStatus {
  readonly status: "pending" | "paid" | "failed";
  readonly amountCents: number;
  readonly campaignTitle: string | null;
  readonly frequency: CheckoutFrequency;
}

export interface PaymentsRepository {
  /**
   * Runs the campaign and amount checks of the spec's "Checkout" and, if they pass, writes one
   * pending payment and its donation (donor unknown until the webhook) in one transaction.
   * Throws a `CheckoutRefusal` for a failed check.
   */
  openCheckout(scope: PaymentScope, input: OpenCheckoutInput): Promise<PendingGift>;
  /** The checks `openCheckout` runs, without writing. Throws the same `CheckoutRefusal`. */
  checkGift(scope: PaymentScope, input: CheckGiftInput): Promise<GiftCheck>;
  /** True when this community can take a gift now. */
  paymentsReady(scope: PaymentScope, stripeEmailsOff: boolean): Promise<boolean>;
  /** Stores Stripe's session id on a pending payment. */
  attachSession(scope: PaymentScope, paymentId: string, sessionId: string): Promise<void>;
  /** The provider refused: the pending payment is failed so nothing waits on it. */
  markFailed(scope: PaymentScope, paymentId: string): Promise<void>;
  /** The gift behind a checkout session, in this community only, or null. */
  readBySession(scope: PaymentScope, sessionId: string): Promise<GiftStatus | null>;
}

export interface PaymentsRepositoryDeps {
  readonly sql: Sql;
  readonly now?: () => Date;
  readonly newReference?: () => string;
}

function assertScope(scope: PaymentScope): void {
  if (!UUID_RE.test(scope.orgId) || !UUID_RE.test(scope.communityId)) {
    throw new GivingError("invalid_input");
  }
}

function defaultReference(): string {
  // 24 URL-safe characters: the ledger reference and the idempotency source for GivingJar.
  return `gv_${randomBytes(18).toString("base64url")}`;
}

type CampaignRow = {
  id: string;
  title: string;
  status: "active" | "inactive";
  goal_cents: number | null;
  start_date: string | null;
  end_date: string | null;
  allow_recurring: boolean;
  splits: { name: string }[];
};

function toStatus(stored: string): GiftStatus["status"] {
  switch (stored) {
    case "pending":
      return "pending";
    case "failed":
    case "expired":
      return "failed";
    default:
      // paid, and the held states (review, disputed, dispute_lost): the donor did pay.
      return "paid";
  }
}

/** The connected account to charge, or null when this community cannot take a gift. */
async function readyAccount(
  tx: AppTransaction,
  scope: PaymentScope,
  stripeEmailsOff: boolean,
): Promise<string | null> {
  const settings = await tx<{ provider_account_id: string | null; account_status: string }[]>`
    select provider_account_id, account_status from app.giving_settings
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  const row = settings[0];
  return row?.account_status === "ready" && stripeEmailsOff ? row.provider_account_id : null;
}

/** The one place a gift is checked, for the checkout and for `checkGift`. It writes nothing. */
async function checkOpenGift(
  tx: AppTransaction,
  scope: PaymentScope,
  input: CheckGiftInput,
  at: Date,
): Promise<{
  campaign: CampaignRow;
  account: string;
  splitNames: string[];
  splits: CheckoutSplitInput[] | null;
}> {
  const byId = UUID_RE.test(input.campaign);
  const found = await tx<CampaignRow[]>`
    select id, title, status, goal_cents, start_date::text as start_date,
           end_date::text as end_date, allow_recurring, splits
    from app.giving_campaigns
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and deleted_at is null
      and ${byId ? tx`id = ${input.campaign}::uuid` : tx`slug = ${input.campaign}`}
  `;
  const campaign = found[0];
  if (campaign === undefined) {
    throw new CheckoutRefusal("campaign_not_found");
  }
  const account = await readyAccount(tx, scope, input.stripeEmailsOff);
  const splitNames = campaign.splits.map((s) => s.name);
  const splits = checkCheckout(
    {
      status: campaign.status,
      goalCents: campaign.goal_cents,
      startDate: campaign.start_date,
      endDate: campaign.end_date,
      allowRecurring: campaign.allow_recurring,
      splitNames,
    },
    account !== null,
    { amountCents: input.amountCents, frequency: input.frequency, splits: input.splits },
    todayInZone(at, GIVING_TIME_ZONE),
  );
  if (account === null) {
    throw new CheckoutRefusal("payments_not_ready");
  }
  return { campaign, account, splitNames, splits };
}

/** `checkGift` inside a transaction the caller has already scoped to the community. */
export async function checkGiftIn(
  tx: AppTransaction,
  scope: PaymentScope,
  input: CheckGiftInput,
  now: Date,
): Promise<GiftCheck> {
  assertScope(scope);
  const { campaign, splitNames } = await checkOpenGift(tx, scope, input, now);
  return { campaignTitle: campaign.title, splitNames };
}

/** `paymentsReady` inside a transaction the caller has already scoped to the community. */
export async function paymentsReadyIn(
  tx: AppTransaction,
  scope: PaymentScope,
  stripeEmailsOff: boolean,
): Promise<boolean> {
  assertScope(scope);
  return (await readyAccount(tx, scope, stripeEmailsOff)) !== null;
}

export interface OpenMembershipPaymentInput {
  /** The membership module's request id, kept as the payment's `purpose_id`. */
  readonly requestId: string;
  readonly amountCents: number;
  /** As for a gift. */
  readonly stripeEmailsOff: boolean;
}

export interface OpenOrderPaymentInput {
  /** The commerce module's order id, kept as the payment's `purpose_id`. */
  readonly orderId: string;
  readonly amountCents: number;
  /** As for a gift. */
  readonly stripeEmailsOff: boolean;
}

export interface PendingPurposePayment {
  readonly paymentId: string;
  readonly reference: string;
  readonly providerAccountId: string;
}

export type PendingMembershipPayment = PendingPurposePayment;
export type PendingOrderPayment = PendingPurposePayment;

/** A payment another module owns. The purpose is fixed by the function, never by a request. */
async function openPurposePaymentIn(
  tx: AppTransaction,
  scope: PaymentScope,
  purpose: "membership" | "order",
  input: {
    readonly purposeId: string;
    readonly amountCents: number;
    readonly stripeEmailsOff: boolean;
  },
  now: Date,
): Promise<PendingPurposePayment> {
  assertScope(scope);
  if (!UUID_RE.test(input.purposeId)) {
    throw new GivingError("invalid_input");
  }
  if (
    !Number.isInteger(input.amountCents) ||
    input.amountCents < GIFT_MIN_CENTS ||
    input.amountCents > GIFT_MAX_CENTS
  ) {
    throw new CheckoutRefusal("amount_out_of_range");
  }
  const account = await readyAccount(tx, scope, input.stripeEmailsOff);
  if (account === null) {
    throw new CheckoutRefusal("payments_not_ready");
  }
  const paymentId = newId();
  const reference = defaultReference();
  await tx`
    insert into app.payments (
      org_id, community_id, id, reference, purpose, purpose_id, amount_cents, currency,
      provider, provider_account_id, status, created_at
    ) values (
      ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${paymentId}::uuid, ${reference},
      ${purpose}, ${input.purposeId}::uuid, ${input.amountCents}, 'aud', 'givingjar',
      ${account}, 'pending', ${now}
    )
  `;
  return { paymentId, reference, providerAccountId: account };
}

/**
 * Writes one pending membership payment inside a transaction the caller has already scoped to the
 * community. `attachSession` and `markFailed` work on it as on a gift's.
 */
export function openMembershipPaymentIn(
  tx: AppTransaction,
  scope: PaymentScope,
  input: OpenMembershipPaymentInput,
  now: Date,
): Promise<PendingMembershipPayment> {
  const { requestId: purposeId, ...rest } = input;
  return openPurposePaymentIn(tx, scope, "membership", { purposeId, ...rest }, now);
}

/** The same for an order, before the buyer is sent to the payment page. */
export function openOrderPaymentIn(
  tx: AppTransaction,
  scope: PaymentScope,
  input: OpenOrderPaymentInput,
  now: Date,
): Promise<PendingOrderPayment> {
  const { orderId: purposeId, ...rest } = input;
  return openPurposePaymentIn(tx, scope, "order", { purposeId, ...rest }, now);
}

export interface MembershipPaymentStatus {
  readonly status: GiftStatus["status"];
  readonly amountCents: number;
  /** The membership module's request. */
  readonly requestId: string;
}

export interface OrderPaymentStatus {
  readonly status: GiftStatus["status"];
  readonly amountCents: number;
  readonly orderId: string;
}

async function readPurposePaymentBySessionIn(
  tx: AppTransaction,
  scope: PaymentScope,
  purpose: "membership" | "order",
  sessionId: string,
): Promise<{ status: GiftStatus["status"]; amountCents: number; purposeId: string } | null> {
  assertScope(scope);
  if (!SESSION_RE.test(sessionId)) {
    return null;
  }
  const [row] = await tx<{ status: string; amount_cents: number; purpose_id: string }[]>`
    select status, amount_cents, purpose_id::text as purpose_id from app.payments
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and checkout_session_id = ${sessionId} and purpose = ${purpose}
  `;
  return row === undefined
    ? null
    : { status: toStatus(row.status), amountCents: row.amount_cents, purposeId: row.purpose_id };
}

/**
 * The membership payment of one checkout session in this community, for the return page. A gift's
 * session answers null.
 */
export async function readMembershipPaymentBySessionIn(
  tx: AppTransaction,
  scope: PaymentScope,
  sessionId: string,
): Promise<MembershipPaymentStatus | null> {
  const found = await readPurposePaymentBySessionIn(tx, scope, "membership", sessionId);
  return found === null
    ? null
    : { status: found.status, amountCents: found.amountCents, requestId: found.purposeId };
}

/** The same for an order. */
export async function readOrderPaymentBySessionIn(
  tx: AppTransaction,
  scope: PaymentScope,
  sessionId: string,
): Promise<OrderPaymentStatus | null> {
  const found = await readPurposePaymentBySessionIn(tx, scope, "order", sessionId);
  return found === null
    ? null
    : { status: found.status, amountCents: found.amountCents, orderId: found.purposeId };
}

/**
 * Of these payments, the ones that took no money: pending, failed or expired. It locks them until
 * the transaction ends, so none is paid meanwhile, and leaves out one that an event holds now.
 */
export async function lockUnpaidPaymentsIn(
  tx: AppTransaction,
  scope: PaymentScope,
  paymentIds: readonly string[],
): Promise<string[]> {
  assertScope(scope);
  if (!paymentIds.every((id) => UUID_RE.test(id))) {
    throw new GivingError("invalid_input");
  }
  const rows = await tx<{ id: string }[]>`
    select id::text as id from app.payments
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = any(${[...paymentIds]}::uuid[])
      and status in ('pending', 'failed', 'expired')
    for update skip locked
  `;
  return rows.map((row) => row.id);
}

/**
 * Of these order payments, the ones whose money went back: wholly refunded, or lost in a dispute.
 * A refund that is done counts before the provider's event says so.
 */
export async function reversedOrderPaymentsIn(
  tx: AppTransaction,
  scope: PaymentScope,
  paymentIds: readonly string[],
): Promise<Set<string>> {
  assertScope(scope);
  if (!paymentIds.every((id) => UUID_RE.test(id))) {
    throw new GivingError("invalid_input");
  }
  if (paymentIds.length === 0) {
    return new Set();
  }
  const rows = await tx<{ id: string }[]>`
    select p.id::text as id from app.payments p
    where p.org_id = ${scope.orgId}::uuid and p.community_id = ${scope.communityId}::uuid
      and p.purpose = 'order' and p.id = any(${[...paymentIds]}::uuid[])
      and (
        p.status = 'dispute_lost'
        or greatest(p.refunded_cents, coalesce((
          select sum(r.amount_cents) from app.payment_refunds r
          where r.org_id = p.org_id and r.community_id = p.community_id
            and r.payment_id = p.id and r.status = 'done'
        ), 0)) >= p.amount_cents
      )
  `;
  return new Set(rows.map((row) => row.id));
}

export function createPaymentsRepository(deps: PaymentsRepositoryDeps): PaymentsRepository {
  const now = deps.now ?? (() => new Date());
  const newReference = deps.newReference ?? defaultReference;
  return {
    async openCheckout(scope, input) {
      assertScope(scope);
      const at = now();
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const { campaign, account, splits } = await checkOpenGift(tx, scope, input, at);
        const paymentId = newId();
        const donationId = newId();
        const reference = newReference();
        await tx`
          insert into app.payments (
            org_id, community_id, id, reference, purpose, purpose_id, amount_cents, currency,
            provider, provider_account_id, status, created_at
          ) values (
            ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${paymentId}::uuid, ${reference},
            'donation', ${donationId}::uuid, ${input.amountCents}, 'aud', 'givingjar', ${account},
            'pending', ${at}
          )
        `;
        await tx`
          insert into app.donations (
            org_id, community_id, id, campaign_id, payment_id, frequency, splits, anonymous
          ) values (
            ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${donationId}::uuid,
            ${campaign.id}::uuid, ${paymentId}::uuid, ${input.frequency},
            ${splits === null ? null : JSON.stringify(splits)}::text::jsonb, ${input.anonymous}
          )
        `;
        return {
          paymentId,
          reference,
          campaignTitle: campaign.title,
          providerAccountId: account,
        };
      });
    },

    async checkGift(scope, input) {
      assertScope(scope);
      const at = now();
      return withAppTransaction(deps.sql, scope, (tx) => checkGiftIn(tx, scope, input, at));
    },

    async paymentsReady(scope, stripeEmailsOff) {
      assertScope(scope);
      return withAppTransaction(deps.sql, scope, (tx) =>
        paymentsReadyIn(tx, scope, stripeEmailsOff),
      );
    },

    async attachSession(scope, paymentId, sessionId) {
      assertScope(scope);
      if (!UUID_RE.test(paymentId) || !SESSION_RE.test(sessionId)) {
        throw new GivingError("invalid_input");
      }
      await withAppTransaction(deps.sql, scope, async (tx) => {
        const rows = await tx`
          update app.payments set checkout_session_id = ${sessionId}
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${paymentId}::uuid and status = 'pending' and checkout_session_id is null
          returning id
        `;
        if (rows.length !== 1) {
          throw new GivingError("not_found");
        }
      });
    },

    async markFailed(scope, paymentId) {
      assertScope(scope);
      if (!UUID_RE.test(paymentId)) {
        throw new GivingError("invalid_input");
      }
      await withAppTransaction(deps.sql, scope, async (tx) => {
        await tx`
          update app.payments set status = 'failed'
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${paymentId}::uuid and status = 'pending' and checkout_session_id is null
        `;
      });
    },

    async readBySession(scope, sessionId) {
      assertScope(scope);
      if (!SESSION_RE.test(sessionId)) {
        return null;
      }
      const rows = await withAppTransaction(
        deps.sql,
        scope,
        (tx) => tx<
          {
            status: string;
            amount_cents: number;
            title: string | null;
            frequency: CheckoutFrequency;
          }[]
        >`
          select p.status, p.amount_cents, c.title, d.frequency
          from app.payments p
          join app.donations d
            on d.org_id = p.org_id and d.community_id = p.community_id and d.payment_id = p.id
          left join app.giving_campaigns c
            on c.org_id = d.org_id and c.community_id = d.community_id and c.id = d.campaign_id
          where p.org_id = ${scope.orgId}::uuid and p.community_id = ${scope.communityId}::uuid
            and p.checkout_session_id = ${sessionId}
        `,
      );
      const row = rows[0];
      if (row === undefined) {
        return null;
      }
      return {
        status: toStatus(row.status),
        amountCents: row.amount_cents,
        campaignTitle: row.title,
        frequency: row.frequency,
      };
    },
  };
}
