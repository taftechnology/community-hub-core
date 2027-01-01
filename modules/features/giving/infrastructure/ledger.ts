import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { visiblePersonIds } from "@community-hub/people";

import { GIFT_MAX_CENTS, GIFT_MIN_CENTS } from "../domain/campaign.js";
import { GivingError } from "../domain/error.js";
import { mapAccountStatus, type AccountState, type Capability } from "../domain/settings.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERENCE_RE = /^[A-Za-z0-9_.~-]{8,64}$/;
const STRIPE_ID_RE = /^[A-Za-z0-9_]{1,255}$/;
const EMAIL_MAX = 254;
const NAME_MAX = 200;

export const DONOR_NAME_LABEL = "giving.donations.donor_name";
export const DONOR_EMAIL_LABEL = "giving.donations.donor_email";
export const DONOR_EMAIL_PURPOSE = "giving.donor_email";

export interface LedgerScope {
  readonly orgId: string;
  readonly communityId: string;
}

/**
 * Seals and opens a donor's name and email under the community key, and makes the community-scoped
 * blind index of the email. The composition root builds it from the people module's field helpers;
 * the ledger never sees a key.
 */
export interface DonorSealer {
  seal(
    tx: AppTransaction,
    input: { label: string; rowId: string; value: string },
  ): Promise<Uint8Array>;
  open(
    tx: AppTransaction,
    input: { label: string; rowId: string; bytes: Uint8Array },
  ): Promise<string | null>;
  index(tx: AppTransaction, input: { purpose: string; value: string }): Promise<Uint8Array>;
}

export interface LedgerPaymentRead {
  readonly status: string;
  readonly amountMinor: number;
  readonly reference: string | null;
  readonly subscriptionId: string | null;
}

/** What the ledger needs from the payment provider. The payments port satisfies it. */
export interface LedgerProvider {
  getPayment(accountRef: string, paymentIntentId: string): Promise<LedgerPaymentRead>;
  refundPlatformFee(accountRef: string, paymentIntentId: string): Promise<void>;
  getAccountStatus(accountRef: string): Promise<{
    readonly charges: Capability;
    readonly payouts: Capability;
    readonly requirementsDue: number;
  }>;
}

export interface PaidPayment {
  readonly paymentId: string;
  readonly donationId: string;
  readonly reference: string;
}

export interface LedgerHooks {
  /**
   * Runs in the event's transaction each time a payment becomes paid (a one-off gift, the first
   * payment of a recurring gift, or a later one). A throw rolls the whole event back.
   */
  readonly onPaid?: (tx: AppTransaction, scope: LedgerScope, paid: PaidPayment) => Promise<void>;
}

export type MembershipRepeatStatus = "active" | "past_due" | "cancelled" | "pending";

export interface MembershipPaid {
  readonly paymentId: string;
  /** The `purpose_id` of the payment: the request the membership module opened it for. */
  readonly requestId: string;
  /** What the provider took. It differs from what was asked only in `amountDiffers`. */
  readonly amountCents: number;
  readonly paidAt: Date;
  readonly providerAccountId: string;
  readonly subscriptionId: string | null;
}

export interface MembershipPaidAgain extends MembershipPaid {
  /** A new id the ledger made for this later payment. `firstRequestId` is the repeat's own. */
  readonly requestId: string;
  readonly firstRequestId: string;
  readonly subscriptionId: string;
}

export interface MembershipRepeat {
  readonly subscriptionId: string;
  readonly providerAccountId: string;
  /** The first payment's request id, when known. */
  readonly requestId: string | null;
  /**
   * Null when the event says nothing of the status: a repeat not yet seen is active, a known one
   * keeps its own. A cancelled repeat is never revived, whatever a late event says.
   */
  readonly status: MembershipRepeatStatus | null;
  /** Undefined when the event says nothing of it, null when there is none. */
  readonly nextPaymentAt: Date | null | undefined;
}

/**
 * What the membership module does with its payments. The ledger records the money; every call runs
 * in the event's own transaction, so a throw keeps neither the event nor the payment's change and
 * the provider sends the event again. Events arrive in any order. Each event is told once.
 */
export interface MembershipPayments {
  /** A payment became paid: a one-off, or the first of a repeat. */
  paid(tx: AppTransaction, scope: LedgerScope, paid: MembershipPaid): Promise<void>;
  /** The provider took another amount than was asked: the ledger holds the payment for review. */
  amountDiffers(tx: AppTransaction, scope: LedgerScope, paid: MembershipPaid): Promise<void>;
  /** A later payment of a repeat, on a new paid row the ledger has just written. */
  paidAgain(tx: AppTransaction, scope: LedgerScope, paid: MembershipPaidAgain): Promise<void>;
  /** A repeat started or changed. */
  repeatChanged(tx: AppTransaction, scope: LedgerScope, repeat: MembershipRepeat): Promise<void>;
  /**
   * Asked only about a subscription that Giving does not know and whose event names no payment the
   * ledger holds. Null unless it is this community's, on this account.
   */
  findRepeat(
    tx: AppTransaction,
    scope: LedgerScope,
    repeat: { readonly subscriptionId: string; readonly providerAccountId: string },
  ): Promise<{ readonly requestId: string | null } | null>;
}

export interface OrderPaymentRef {
  readonly paymentId: string;
  /** The `purpose_id` of the payment: the order the commerce module opened it for. */
  readonly orderId: string;
}

export interface OrderPaid extends OrderPaymentRef {
  /** What the provider took. */
  readonly amountCents: number;
  /** True when that is not what was asked: the ledger holds the payment for staff to check. */
  readonly held: boolean;
  readonly paidAt: Date;
}

export interface OrderMoneyChange extends OrderPaymentRef {
  readonly change: "refunded" | "dispute_opened" | "dispute_won" | "dispute_lost";
}

/**
 * What the commerce module does with its payments, on the terms of `MembershipPayments`: every call
 * runs in the event's own transaction, so a throw keeps neither the event nor the payment's change.
 * An order is paid once, so nothing here is about a repeat.
 */
export interface OrderPayments {
  /** The payment page was paid. Told once. */
  paid(tx: AppTransaction, scope: LedgerScope, paid: OrderPaid): Promise<void>;
  /** Money of a payment went back, is disputed, or came out of a dispute. */
  moneyChanged(tx: AppTransaction, scope: LedgerScope, change: OrderMoneyChange): Promise<void>;
  /** The payment page ended and nothing was taken. */
  ended(tx: AppTransaction, scope: LedgerScope, order: OrderPaymentRef): Promise<void>;
}

export interface Donor {
  readonly name: string | null;
  readonly email: string | null;
}

/** A provider event reduced to the fields the ledger reads. None of these is a Stripe status. */
export type LedgerEvent =
  | {
      readonly kind: "session_completed";
      readonly reference: string;
      readonly mode: "payment" | "subscription";
      readonly paid: boolean;
      readonly amountCents: number;
      readonly paymentIntentId: string | null;
      readonly subscriptionId: string | null;
      readonly donor: Donor;
    }
  | { readonly kind: "session_expired"; readonly reference: string }
  | { readonly kind: "payment_failed"; readonly reference: string }
  | {
      readonly kind: "payment_succeeded";
      readonly paymentIntentId: string;
      /** The PaymentIntent's own `metadata.reference`: set for a one-off gift, null for a recurring one. */
      readonly reference: string | null;
      readonly amountCents: number;
    }
  | {
      readonly kind: "invoice_failed";
      readonly reference: string;
      readonly subscriptionId: string | null;
    }
  | {
      readonly kind: "subscription_updated";
      readonly subscriptionId: string;
      readonly reference: string | null;
      readonly status: string;
      readonly nextPaymentAt: Date | null;
    }
  | {
      readonly kind: "subscription_deleted";
      readonly subscriptionId: string;
      readonly reference: string | null;
    }
  | {
      readonly kind: "charge_refunded";
      readonly paymentIntentId: string;
      readonly refundedCents: number;
      /** The charge's own id, kept as the refund id when the event lists none. */
      readonly chargeId?: string | null;
      /** The refunds the charge lists, oldest first, when the event carries them. */
      readonly refunds?: readonly { readonly id: string; readonly amountCents: number }[];
    }
  | { readonly kind: "dispute_created"; readonly paymentIntentId: string }
  | {
      readonly kind: "dispute_closed";
      readonly paymentIntentId: string;
      readonly outcome: "won" | "lost" | "other";
    }
  | { readonly kind: "account_updated" };

export interface LedgerEnvelope {
  readonly eventId: string;
  readonly type: string;
  /** The connected account the event came from. */
  readonly accountId: string;
}

/**
 * `processed`: the effect and its event row committed. `replayed`: the event id was already
 * recorded, nothing changed. `unmatched`: the community holds nothing the event is about, nothing
 * was written.
 */
export type LedgerOutcome = "processed" | "replayed" | "unmatched";

export interface LedgerRepository {
  apply(scope: LedgerScope, envelope: LedgerEnvelope, event: LedgerEvent): Promise<LedgerOutcome>;
}

export interface LedgerRepositoryDeps {
  readonly sql: Sql;
  readonly now?: () => Date;
  readonly sealer: DonorSealer;
  readonly provider: LedgerProvider;
  readonly hooks?: LedgerHooks;
  /** Without it, an event that must tell the membership module something fails. */
  readonly membership?: MembershipPayments;
  /** The same for the commerce module and its orders. */
  readonly order?: OrderPayments;
}

type PaymentRow = {
  id: string;
  status: string;
  amount_cents: number;
  payment_intent_id: string | null;
  reference: string;
  purpose: "donation" | "membership" | "order";
  purpose_id: string;
};

type DonationRow = {
  id: string;
  campaign_id: string;
  frequency: "once" | "week" | "month" | "year";
  recurring_id: string | null;
  splits: unknown;
  anonymous: boolean;
  donor_name: Uint8Array | null;
  donor_email: Uint8Array | null;
};

type Ctx = {
  tx: AppTransaction;
  scope: LedgerScope;
  accountId: string;
  now: Date;
  deps: LedgerRepositoryDeps;
};

type Plan = { paymentId: string | null; run: () => Promise<void> };

function assertScope(scope: LedgerScope): void {
  if (!UUID_RE.test(scope.orgId) || !UUID_RE.test(scope.communityId)) {
    throw new GivingError("invalid_input");
  }
}

/**
 * The address as the ledger stores and indexes it, or null when it is not one. Anything that looks
 * a donor up by `donor_email_bidx` must normalise with this first.
 */
export function normaliseDonorEmail(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > EMAIL_MAX || !email.includes("@")) {
    return null;
  }
  return email;
}

function normaliseName(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const name = value.trim();
  if (name.length === 0) {
    return null;
  }
  return [...name].slice(0, NAME_MAX).join("");
}

async function paymentByReference(ctx: Ctx, reference: string): Promise<PaymentRow | null> {
  if (!REFERENCE_RE.test(reference)) {
    return null;
  }
  // The scope is the RLS scope, so a reference another community holds finds nothing here. The
  // account check is the second line: a reference must belong to the account the event came from.
  const rows = await ctx.tx<PaymentRow[]>`
    select id, status, amount_cents, payment_intent_id, reference, purpose, purpose_id
    from app.payments
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and reference = ${reference} and provider_account_id = ${ctx.accountId}
    for update
  `;
  return rows[0] ?? null;
}

async function paymentByIntent(ctx: Ctx, intentId: string): Promise<PaymentRow | null> {
  if (!STRIPE_ID_RE.test(intentId)) {
    return null;
  }
  const rows = await ctx.tx<PaymentRow[]>`
    select id, status, amount_cents, payment_intent_id, reference, purpose, purpose_id
    from app.payments
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and payment_intent_id = ${intentId} and provider_account_id = ${ctx.accountId}
    for update
  `;
  return rows[0] ?? null;
}

/** The first payment of a membership request, on the account the event came from. */
async function paymentByRequest(ctx: Ctx, requestId: string): Promise<PaymentRow | null> {
  if (!UUID_RE.test(requestId)) {
    return null;
  }
  const rows = await ctx.tx<PaymentRow[]>`
    select id, status, amount_cents, payment_intent_id, reference, purpose, purpose_id
    from app.payments
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and purpose = 'membership' and purpose_id = ${requestId}::uuid
      and provider_account_id = ${ctx.accountId}
    order by created_at, id
    limit 1
    for update
  `;
  return rows[0] ?? null;
}

/**
 * Calls the membership module. Whatever goes wrong leaves the event unrecorded, so the provider
 * sends it again. The error carries a code only: what the module threw may name a person.
 */
async function askMembership<T>(
  ctx: Ctx,
  call: (port: MembershipPayments) => Promise<T>,
): Promise<T> {
  const port = ctx.deps.membership;
  if (port === undefined) {
    throw new GivingError("membership_unplaced");
  }
  try {
    return await call(port);
  } catch {
    throw new GivingError("membership_unplaced");
  }
}

/** Calls the commerce module, on the terms of `askMembership`. */
async function tellOrder(ctx: Ctx, call: (port: OrderPayments) => Promise<void>): Promise<void> {
  const port = ctx.deps.order;
  if (port === undefined) {
    throw new GivingError("order_unplaced");
  }
  try {
    await call(port);
  } catch {
    throw new GivingError("order_unplaced");
  }
}

/** Tells the commerce module of a change to the money of a payment, when it is an order's. */
async function tellMoneyChanged(
  ctx: Ctx,
  payment: PaymentRow,
  change: OrderMoneyChange["change"],
): Promise<void> {
  if (payment.purpose === "order") {
    await tellOrder(ctx, (port) =>
      port.moneyChanged(ctx.tx, ctx.scope, {
        paymentId: payment.id,
        orderId: payment.purpose_id,
        change,
      }),
    );
  }
}

/** An order has one payment page and one payment. Anything more under its reference is refused. */
function refuseSecondPayment(payment: PaymentRow, intentId: string | null): void {
  if (
    payment.purpose === "order" &&
    !isSettleable(payment.status) &&
    payment.payment_intent_id !== null &&
    intentId !== null &&
    payment.payment_intent_id !== intentId
  ) {
    throw new GivingError("order_unplaced");
  }
}

/** The membership's repeat for a subscription Giving does not know, or null when none holds it. */
async function findMembershipRepeat(
  ctx: Ctx,
  subscriptionId: string,
): Promise<{ readonly requestId: string | null } | null> {
  if (ctx.deps.membership === undefined || !STRIPE_ID_RE.test(subscriptionId)) {
    return null;
  }
  return askMembership(ctx, (port) =>
    port.findRepeat(ctx.tx, ctx.scope, { subscriptionId, providerAccountId: ctx.accountId }),
  );
}

async function tellRepeat(
  ctx: Ctx,
  subscriptionId: string | null,
  repeat: Pick<MembershipRepeat, "requestId" | "status" | "nextPaymentAt">,
): Promise<void> {
  if (subscriptionId === null || !STRIPE_ID_RE.test(subscriptionId)) {
    return;
  }
  await askMembership(ctx, (port) =>
    port.repeatChanged(ctx.tx, ctx.scope, {
      subscriptionId,
      providerAccountId: ctx.accountId,
      ...repeat,
    }),
  );
}

async function donationById(ctx: Ctx, donationId: string): Promise<DonationRow | null> {
  const rows = await ctx.tx<DonationRow[]>`
    select id, campaign_id, frequency, recurring_id, splits, anonymous, donor_name, donor_email
    from app.donations
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and id = ${donationId}::uuid
  `;
  return rows[0] ?? null;
}

async function setIntent(ctx: Ctx, payment: PaymentRow, intentId: string | null): Promise<void> {
  if (intentId === null || payment.payment_intent_id !== null || !STRIPE_ID_RE.test(intentId)) {
    return;
  }
  await ctx.tx`
    update app.payments set payment_intent_id = ${intentId}
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and id = ${payment.id}::uuid and payment_intent_id is null
  `;
}

/**
 * A decline does not close a Stripe Checkout session: the donor can try another card and pay. So a
 * paid event settles a payment that is pending or failed. Expired, review, paid and the refund
 * states are final here.
 */
function isSettleable(status: string): boolean {
  return status === "pending" || status === "failed";
}

/**
 * Moves a pending (or declined) payment to paid, unless the amount Stripe took differs from the amount core
 * asked for: then it is held for review and is not counted (spec "Webhook"). A held membership or
 * order payment's amount becomes what was taken. Only a gift runs the paid hook.
 */
async function settle(
  ctx: Ctx,
  payment: PaymentRow,
  intentId: string | null,
  paidAmountCents: number,
  subscriptionId: string | null = null,
): Promise<void> {
  const intent = intentId !== null && STRIPE_ID_RE.test(intentId) ? intentId : null;
  const told: MembershipPaid = {
    paymentId: payment.id,
    requestId: payment.purpose_id,
    amountCents: paidAmountCents,
    paidAt: ctx.now,
    providerAccountId: ctx.accountId,
    subscriptionId:
      subscriptionId !== null && STRIPE_ID_RE.test(subscriptionId) ? subscriptionId : null,
  };
  if (paidAmountCents !== payment.amount_cents) {
    // A membership's or an order's held payment records what was taken, so staff can finish or
    // refund it: its amount then, with `settled_at` set. An amount the column can't hold leaves the
    // asked amount and `settled_at` null, which is how the two are told apart: what was taken is
    // unknown to core, and staff use Stripe. A gift's row keeps the asked amount and no settled
    // time.
    const known =
      payment.purpose !== "donation" &&
      paidAmountCents >= GIFT_MIN_CENTS &&
      paidAmountCents <= GIFT_MAX_CENTS;
    await ctx.tx`
      update app.payments
      set status = 'review', review_reason = 'amount_mismatch',
          ${known ? ctx.tx`amount_cents = ${paidAmountCents}, settled_at = ${ctx.now},` : ctx.tx``}
          payment_intent_id = coalesce(payment_intent_id, ${intent})
      where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
        and id = ${payment.id}::uuid and status in ('pending', 'failed')
    `;
    if (payment.purpose === "membership") {
      await askMembership(ctx, (port) => port.amountDiffers(ctx.tx, ctx.scope, told));
    } else if (payment.purpose === "order") {
      await tellOrderPaid(ctx, payment, paidAmountCents, true);
    }
    return;
  }
  await ctx.tx`
    update app.payments
    set status = 'paid', settled_at = ${ctx.now},
        payment_intent_id = coalesce(payment_intent_id, ${intent})
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and id = ${payment.id}::uuid and status in ('pending', 'failed')
  `;
  switch (payment.purpose) {
    case "membership":
      await askMembership(ctx, (port) => port.paid(ctx.tx, ctx.scope, told));
      return;
    case "order":
      await tellOrderPaid(ctx, payment, paidAmountCents, false);
      return;
    case "donation":
      await ctx.deps.hooks?.onPaid?.(ctx.tx, ctx.scope, {
        paymentId: payment.id,
        donationId: payment.purpose_id,
        reference: payment.reference,
      });
  }
}

function tellOrderPaid(
  ctx: Ctx,
  payment: PaymentRow,
  amountCents: number,
  held: boolean,
): Promise<void> {
  return tellOrder(ctx, (port) =>
    port.paid(ctx.tx, ctx.scope, {
      paymentId: payment.id,
      orderId: payment.purpose_id,
      amountCents,
      held,
      paidAt: ctx.now,
    }),
  );
}

/** The recurring row of a subscription, made if neither event made it yet. */
async function ensureRecurring(
  ctx: Ctx,
  payment: PaymentRow,
  donation: DonationRow,
  subscriptionId: string | null,
): Promise<string | null> {
  const scopeWhere = ctx.tx`org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid`;
  if (subscriptionId !== null && STRIPE_ID_RE.test(subscriptionId)) {
    const found = await ctx.tx<{ id: string }[]>`
      select id from app.giving_recurring
      where ${scopeWhere} and provider_subscription_id = ${subscriptionId}
      for update
    `;
    if (found[0] !== undefined) {
      if (donation.recurring_id === null) {
        await ctx.tx`
          update app.donations set recurring_id = ${found[0].id}::uuid
          where ${scopeWhere} and id = ${donation.id}::uuid and recurring_id is null
        `;
      }
      return found[0].id;
    }
  }
  if (donation.recurring_id !== null) {
    if (subscriptionId !== null && STRIPE_ID_RE.test(subscriptionId)) {
      await ctx.tx`
        update app.giving_recurring set provider_subscription_id = ${subscriptionId}
        where ${scopeWhere} and id = ${donation.recurring_id}::uuid
          and provider_subscription_id is null
      `;
    }
    return donation.recurring_id;
  }
  if (
    subscriptionId === null ||
    !STRIPE_ID_RE.test(subscriptionId) ||
    donation.frequency === "once"
  ) {
    return null;
  }
  const id = newId();
  await ctx.tx`
    insert into app.giving_recurring (
      org_id, community_id, id, campaign_id, provider_subscription_id, interval, amount_cents,
      status
    ) values (
      ${ctx.scope.orgId}::uuid, ${ctx.scope.communityId}::uuid, ${id}::uuid,
      ${donation.campaign_id}::uuid, ${subscriptionId}, ${donation.frequency},
      ${payment.amount_cents}, 'active'
    )
  `;
  await ctx.tx`
    update app.donations set recurring_id = ${id}::uuid
    where ${scopeWhere} and id = ${donation.id}::uuid
  `;
  return id;
}

/** Stores the donor on a donation that has none yet. The first stored details stand. */
async function storeDonor(ctx: Ctx, donation: DonationRow, donor: Donor): Promise<void> {
  if (donation.donor_name !== null || donation.donor_email !== null) {
    return;
  }
  const name = normaliseName(donor.name);
  const email = normaliseDonorEmail(donor.email);
  if (name === null && email === null) {
    return;
  }
  const nameBytes =
    name === null
      ? null
      : await ctx.deps.sealer.seal(ctx.tx, {
          label: DONOR_NAME_LABEL,
          rowId: donation.id,
          value: name,
        });
  const emailBytes =
    email === null
      ? null
      : await ctx.deps.sealer.seal(ctx.tx, {
          label: DONOR_EMAIL_LABEL,
          rowId: donation.id,
          value: email,
        });
  const emailIndex =
    email === null
      ? null
      : await ctx.deps.sealer.index(ctx.tx, { purpose: DONOR_EMAIL_PURPOSE, value: email });
  await ctx.tx`
    update app.donations
    set donor_name = ${nameBytes}, donor_email = ${emailBytes}, donor_email_bidx = ${emailIndex}
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and id = ${donation.id}::uuid and donor_name is null and donor_email is null
  `;
}

/**
 * The contact a repeating gift's next payment is linked to: that of its newest linked payment,
 * while they are still a visible adult. The lock keeps them from being hidden before the payment
 * is written. Otherwise the payment is recorded unlinked: the database would refuse the link, and
 * the refusal would lose the whole event. A contact who is restored is picked up by the payment
 * after that.
 */
async function linkedContactOf(ctx: Ctx, recurringId: string | null): Promise<string | null> {
  if (recurringId === null) {
    return null;
  }
  const [linked] = await ctx.tx<{ person_id: string }[]>`
    select d.person_id::text as person_id
    from app.donations d
    join app.payments p
      on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
    where d.org_id = ${ctx.scope.orgId}::uuid and d.community_id = ${ctx.scope.communityId}::uuid
      and d.recurring_id = ${recurringId}::uuid and d.person_id is not null
      and d.deleted_at is null
    order by p.created_at desc, p.id desc
    limit 1
  `;
  if (linked === undefined) {
    return null;
  }
  const visible = await visiblePersonIds(ctx.tx, [linked.person_id], {
    childView: "presence",
    lock: "share",
  });
  return visible.length === 0 ? null : linked.person_id;
}

async function openDonor(ctx: Ctx, donation: DonationRow): Promise<Donor> {
  const name =
    donation.donor_name === null
      ? null
      : await ctx.deps.sealer.open(ctx.tx, {
          label: DONOR_NAME_LABEL,
          rowId: donation.id,
          bytes: donation.donor_name,
        });
  const email =
    donation.donor_email === null
      ? null
      : await ctx.deps.sealer.open(ctx.tx, {
          label: DONOR_EMAIL_LABEL,
          rowId: donation.id,
          bytes: donation.donor_email,
        });
  return { name, email };
}

/** The donor details, stored on every donation of the recurring gift that still has none. */
async function fillRecurringDonors(ctx: Ctx, recurringId: string, donor: Donor): Promise<void> {
  const rows = await ctx.tx<DonationRow[]>`
    select id, campaign_id, frequency, recurring_id, splits, anonymous, donor_name, donor_email
    from app.donations
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and recurring_id = ${recurringId}::uuid and donor_name is null and donor_email is null
  `;
  for (const row of rows) {
    await storeDonor(ctx, row, donor);
  }
}

const RECURRING_STATUS: Record<string, "active" | "past_due" | "cancelled" | "pending"> = {
  active: "active",
  trialing: "active",
  past_due: "past_due",
  unpaid: "past_due",
  canceled: "cancelled",
  incomplete_expired: "cancelled",
  incomplete: "pending",
};

async function recurringBySubscription(
  ctx: Ctx,
  subscriptionId: string,
): Promise<{ id: string; status: string } | null> {
  if (!STRIPE_ID_RE.test(subscriptionId)) {
    return null;
  }
  const rows = await ctx.tx<{ id: string; status: string }[]>`
    select id, status from app.giving_recurring
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and provider_subscription_id = ${subscriptionId}
    for update
  `;
  return rows[0] ?? null;
}

async function setRecurringStatus(
  ctx: Ctx,
  recurringId: string,
  status: "active" | "past_due" | "cancelled" | "pending",
  nextPaymentAt: Date | null | undefined,
): Promise<void> {
  const where = ctx.tx`org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid and id = ${recurringId}::uuid`;
  if (status === "cancelled") {
    await ctx.tx`
      update app.giving_recurring
      set status = 'cancelled', cancelled_at = coalesce(cancelled_at, ${ctx.now}),
          next_payment_at = null
      where ${where}
    `;
    return;
  }
  // A late event never revives a cancelled gift.
  await ctx.tx`
    update app.giving_recurring
    set status = ${status},
        next_payment_at = ${nextPaymentAt === undefined ? ctx.tx`next_payment_at` : nextPaymentAt}
    where ${where} and status <> 'cancelled'
  `;
}

/** The recurring row and its payment for a subscription event, from the subscription or the reference. */
async function locateRecurring(
  ctx: Ctx,
  subscriptionId: string,
  reference: string | null,
): Promise<{
  recurringId: string | null;
  paymentId: string | null;
  made: () => Promise<string | null>;
} | null> {
  const existing = await recurringBySubscription(ctx, subscriptionId);
  if (existing !== null) {
    return { recurringId: existing.id, paymentId: null, made: async () => existing.id };
  }
  const payment = reference === null ? null : await paymentByReference(ctx, reference);
  if (payment === null || payment.purpose !== "donation") {
    return null;
  }
  const donation = await donationById(ctx, payment.purpose_id);
  if (donation === null) {
    return null;
  }
  return {
    recurringId: null,
    paymentId: payment.id,
    made: () => ensureRecurring(ctx, payment, donation, subscriptionId),
  };
}

/**
 * The plan for a subscription event about a membership's repeat, or null when it is not one. A
 * gift's subscription is found first, so the membership module is never asked about it.
 */
async function membershipSubscription(
  ctx: Ctx,
  subscriptionId: string,
  reference: string | null,
  change: Pick<MembershipRepeat, "status" | "nextPaymentAt">,
): Promise<Plan | null> {
  if ((await recurringBySubscription(ctx, subscriptionId)) !== null) {
    return null;
  }
  const payment = reference === null ? null : await paymentByReference(ctx, reference);
  if (payment !== null) {
    if (payment.purpose === "order") {
      throw new GivingError("order_unplaced");
    }
    return payment.purpose === "membership"
      ? {
          paymentId: payment.id,
          run: () => tellRepeat(ctx, subscriptionId, { requestId: payment.purpose_id, ...change }),
        }
      : null;
  }
  const found = await findMembershipRepeat(ctx, subscriptionId);
  return found === null
    ? null
    : {
        paymentId: null,
        run: () => tellRepeat(ctx, subscriptionId, { requestId: found.requestId, ...change }),
      };
}

const handlers = {
  async session_completed(ctx: Ctx, e: Extract<LedgerEvent, { kind: "session_completed" }>) {
    const payment = await paymentByReference(ctx, e.reference);
    if (payment === null) {
      return null;
    }
    if (payment.purpose === "membership") {
      // The donor the event names is never read: the membership module has its own details.
      return {
        paymentId: payment.id,
        run: async () => {
          if (e.mode === "subscription") {
            await tellRepeat(ctx, e.subscriptionId, {
              requestId: payment.purpose_id,
              status: null,
              nextPaymentAt: undefined,
            });
          } else if (isSettleable(payment.status) && e.paid) {
            await settle(ctx, payment, e.paymentIntentId, e.amountCents);
          } else {
            await setIntent(ctx, payment, e.paymentIntentId);
          }
        },
      };
    }
    if (payment.purpose === "order") {
      // As for a membership, the donor the event names is never read.
      if (e.mode === "subscription") {
        throw new GivingError("order_unplaced");
      }
      return {
        paymentId: payment.id,
        run: async () => {
          if (isSettleable(payment.status) && e.paid) {
            await settle(ctx, payment, e.paymentIntentId, e.amountCents);
          } else {
            refuseSecondPayment(payment, e.paymentIntentId);
            await setIntent(ctx, payment, e.paymentIntentId);
          }
        },
      };
    }
    const donation = await donationById(ctx, payment.purpose_id);
    if (donation === null) {
      return null;
    }
    return {
      paymentId: payment.id,
      run: async () => {
        if (e.mode === "subscription") {
          // Records the donor and the subscription only. The first payment settles the gift.
          const recurringId = await ensureRecurring(ctx, payment, donation, e.subscriptionId);
          await storeDonor(ctx, donation, e.donor);
          if (recurringId !== null) {
            await fillRecurringDonors(ctx, recurringId, e.donor);
          }
          return;
        }
        await storeDonor(ctx, donation, e.donor);
        if (isSettleable(payment.status) && e.paid) {
          await settle(ctx, payment, e.paymentIntentId, e.amountCents);
        } else {
          await setIntent(ctx, payment, e.paymentIntentId);
        }
      },
    };
  },

  async session_expired(ctx: Ctx, e: Extract<LedgerEvent, { kind: "session_expired" }>) {
    const payment = await paymentByReference(ctx, e.reference);
    if (payment === null) {
      return null;
    }
    return {
      paymentId: payment.id,
      run: async () => {
        await ctx.tx`
          update app.payments set status = 'expired'
          where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
            and id = ${payment.id}::uuid and status = 'pending'
        `;
        // A declined order stays failed, and its page has ended as much as an untouched one.
        if (payment.purpose === "order" && isSettleable(payment.status)) {
          await tellOrder(ctx, (port) =>
            port.ended(ctx.tx, ctx.scope, { paymentId: payment.id, orderId: payment.purpose_id }),
          );
        }
      },
    };
  },

  async payment_failed(ctx: Ctx, e: Extract<LedgerEvent, { kind: "payment_failed" }>) {
    const payment = await paymentByReference(ctx, e.reference);
    if (payment === null) {
      return null;
    }
    return {
      paymentId: payment.id,
      run: async () => {
        await ctx.tx`
          update app.payments set status = 'failed'
          where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
            and id = ${payment.id}::uuid and status = 'pending'
        `;
      },
    };
  },

  async invoice_failed(ctx: Ctx, e: Extract<LedgerEvent, { kind: "invoice_failed" }>) {
    const failed = { status: "past_due", nextPaymentAt: undefined } as const;
    const payment = await paymentByReference(ctx, e.reference);
    if (payment === null) {
      return e.subscriptionId === null
        ? null
        : membershipSubscription(ctx, e.subscriptionId, null, failed);
    }
    if (payment.purpose === "order") {
      throw new GivingError("order_unplaced");
    }
    if (payment.purpose === "membership") {
      return {
        paymentId: payment.id,
        run: () => tellRepeat(ctx, e.subscriptionId, { requestId: payment.purpose_id, ...failed }),
      };
    }
    const donation = await donationById(ctx, payment.purpose_id);
    if (donation === null) {
      return null;
    }
    return {
      paymentId: payment.id,
      run: async () => {
        const recurringId = await ensureRecurring(ctx, payment, donation, e.subscriptionId);
        if (recurringId !== null) {
          await setRecurringStatus(ctx, recurringId, "past_due", undefined);
        }
      },
    };
  },

  async subscription_updated(ctx: Ctx, e: Extract<LedgerEvent, { kind: "subscription_updated" }>) {
    const membership = await membershipSubscription(ctx, e.subscriptionId, e.reference, {
      status: RECURRING_STATUS[e.status] ?? null,
      nextPaymentAt: e.nextPaymentAt,
    });
    if (membership !== null) {
      return membership;
    }
    const located = await locateRecurring(ctx, e.subscriptionId, e.reference);
    if (located === null) {
      return null;
    }
    const status = RECURRING_STATUS[e.status];
    return {
      paymentId: located.paymentId,
      run: async () => {
        const recurringId = await located.made();
        if (recurringId !== null && status !== undefined) {
          await setRecurringStatus(ctx, recurringId, status, e.nextPaymentAt);
        }
      },
    };
  },

  async subscription_deleted(ctx: Ctx, e: Extract<LedgerEvent, { kind: "subscription_deleted" }>) {
    const membership = await membershipSubscription(ctx, e.subscriptionId, e.reference, {
      status: "cancelled",
      nextPaymentAt: null,
    });
    if (membership !== null) {
      return membership;
    }
    const located = await locateRecurring(ctx, e.subscriptionId, e.reference);
    if (located === null) {
      return null;
    }
    return {
      paymentId: located.paymentId,
      run: async () => {
        const recurringId = await located.made();
        if (recurringId !== null) {
          await setRecurringStatus(ctx, recurringId, "cancelled", null);
        }
      },
    };
  },

  async oneOffPayment(
    ctx: Ctx,
    e: Extract<LedgerEvent, { kind: "payment_succeeded" }> & { reference: string },
  ): Promise<Plan | null> {
    // A one-off payment, of any purpose: the PaymentIntent carries the reference.
    const payment = await paymentByReference(ctx, e.reference);
    if (payment === null) {
      return null;
    }
    return {
      paymentId: payment.id,
      run: async () => {
        if (isSettleable(payment.status)) {
          await settle(ctx, payment, e.paymentIntentId, e.amountCents);
        } else {
          refuseSecondPayment(payment, e.paymentIntentId);
          await setIntent(ctx, payment, e.paymentIntentId);
        }
      },
    };
  },
};

function isUnknownPayment(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "not_found"
  );
}

/**
 * A refund the service asked for but never saw answered stays pending until Stripe reports it.
 * `charge.refunded` closes every pending row of the payment that Stripe's refunded total covers
 * (the done rows plus that row, in creation order), and keeps Stripe's refund id when the event
 * lists one.
 */
async function closePendingRefunds(
  ctx: Ctx,
  paymentId: string,
  event: Extract<LedgerEvent, { kind: "charge_refunded" }>,
): Promise<void> {
  const rows = await ctx.tx<
    { id: string; amount_cents: number; status: string; provider_refund_id: string | null }[]
  >`
    select id::text, amount_cents, status, provider_refund_id from app.payment_refunds
    where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
      and payment_id = ${paymentId}::uuid and status in ('pending', 'done')
    order by created_at, id
  `;
  let covered = rows.reduce((sum, r) => (r.status === "done" ? sum + r.amount_cents : sum), 0);
  const used = new Set(rows.map((r) => r.provider_refund_id).filter((id) => id !== null));
  for (const row of rows) {
    if (row.status !== "pending" || covered + row.amount_cents > event.refundedCents) {
      continue;
    }
    const listed = (event.refunds ?? []).find(
      (r) => r.amountCents === row.amount_cents && !used.has(r.id),
    );
    const providerId = listed?.id ?? `charge:${event.chargeId ?? paymentId}`;
    used.add(providerId);
    covered += row.amount_cents;
    await ctx.tx`
      update app.payment_refunds
      set status = 'done', provider_refund_id = ${providerId}
      where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
        and id = ${row.id}::uuid and status = 'pending'
    `;
  }
}

export function createLedgerRepository(deps: LedgerRepositoryDeps): LedgerRepository {
  const now = deps.now ?? (() => new Date());

  async function seen(scope: LedgerScope, eventId: string): Promise<boolean> {
    return withAppTransaction(deps.sql, scope, async (tx) => {
      const rows = await tx`
        select 1 from app.payment_events
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and provider_event_id = ${eventId}
      `;
      return rows.length > 0;
    });
  }

  async function recurringPayment(
    ctx: Ctx,
    e: Extract<LedgerEvent, { kind: "payment_succeeded" }>,
    read: LedgerPaymentRead | null,
  ): Promise<Plan | null> {
    if (read === null || read.status !== "succeeded" || read.subscriptionId === null) {
      return null;
    }
    const subscriptionId = read.subscriptionId;
    // Without a reference, only a repeat the membership module holds can be placed.
    let handedOver =
      read.reference === null ? await findMembershipRepeat(ctx, subscriptionId) : null;
    if (read.reference === null && handedOver === null) {
      return null;
    }
    const named = read.reference === null ? null : await paymentByReference(ctx, read.reference);
    // An order is never a subscription's, even under a payment already recorded.
    if (named?.purpose === "order") {
      throw new GivingError("order_unplaced");
    }
    const existing = await paymentByIntent(ctx, e.paymentIntentId);
    if (existing !== null) {
      // Recorded already, under another event id. Nothing to add.
      return { paymentId: existing.id, run: async () => undefined };
    }
    let base = named;
    if (base === null) {
      handedOver ??= await findMembershipRepeat(ctx, subscriptionId);
      if (handedOver === null) {
        return null;
      }
      base =
        handedOver.requestId === null ? null : await paymentByRequest(ctx, handedOver.requestId);
      if (base === null) {
        throw new GivingError("membership_unplaced");
      }
    }
    if (base.purpose === "membership") {
      return membershipPayment(ctx, base, e.paymentIntentId, subscriptionId, read.amountMinor);
    }
    const baseDonation = await donationById(ctx, base.purpose_id);
    if (baseDonation === null) {
      return null;
    }
    if (base.status === "pending" && base.payment_intent_id === null) {
      // The first payment completes the gift's pending row.
      return {
        paymentId: base.id,
        run: async () => {
          await ensureRecurring(ctx, base, baseDonation, subscriptionId);
          await settle(ctx, base, e.paymentIntentId, read.amountMinor);
        },
      };
    }
    if (read.amountMinor < 100 || read.amountMinor > 10_000_000) {
      return null;
    }
    // A later payment: a new paid row and a new donation, with the donor copied from the first.
    return {
      paymentId: null,
      run: async () => {
        const recurringId = await ensureRecurring(ctx, base, baseDonation, subscriptionId);
        const donor = await openDonor(ctx, baseDonation);
        const paymentId = newId();
        const donationId = newId();
        const reference = `${base.reference}.${e.paymentIntentId}`.slice(0, 64);
        await ctx.tx`
          insert into app.payments (
            org_id, community_id, id, reference, purpose, purpose_id, amount_cents, currency,
            provider, provider_account_id, payment_intent_id, status, created_at, settled_at
          ) values (
            ${ctx.scope.orgId}::uuid, ${ctx.scope.communityId}::uuid, ${paymentId}::uuid,
            ${reference}, 'donation', ${donationId}::uuid, ${read.amountMinor}, 'aud',
            'givingjar', ${ctx.accountId}, ${e.paymentIntentId}, 'paid', ${ctx.now}, ${ctx.now}
          )
        `;
        const personId = await linkedContactOf(ctx, recurringId);
        // An erased donor's mark carries to the next payments of their repeating gift. It is read
        // here, after the lock above, so an erasure that just finished is seen.
        await ctx.tx`
          insert into app.donations (
            org_id, community_id, id, campaign_id, payment_id, frequency, recurring_id, splits,
            anonymous, person_id, donor_erased
          ) values (
            ${ctx.scope.orgId}::uuid, ${ctx.scope.communityId}::uuid, ${donationId}::uuid,
            ${baseDonation.campaign_id}::uuid, ${paymentId}::uuid, ${baseDonation.frequency},
            ${recurringId}::uuid,
            ${baseDonation.splits === null ? null : JSON.stringify(baseDonation.splits)}::text::jsonb,
            ${baseDonation.anonymous}, ${personId}::uuid,
            exists (
              select 1 from app.donations
              where org_id = ${ctx.scope.orgId}::uuid
                and community_id = ${ctx.scope.communityId}::uuid
                and recurring_id = ${recurringId}::uuid and donor_erased
            )
          )
        `;
        await storeDonor(
          ctx,
          {
            id: donationId,
            campaign_id: baseDonation.campaign_id,
            frequency: baseDonation.frequency,
            recurring_id: recurringId,
            splits: baseDonation.splits,
            anonymous: baseDonation.anonymous,
            donor_name: null,
            donor_email: null,
          },
          donor,
        );
        await deps.hooks?.onPaid?.(ctx.tx, ctx.scope, { paymentId, donationId, reference });
      },
    };
  }

  /** A repeat's payment for a membership. No donation, gift receipt or donor is touched. */
  function membershipPayment(
    ctx: Ctx,
    base: PaymentRow,
    intentId: string,
    subscriptionId: string,
    amountCents: number,
  ): Plan {
    // The first payment settles the request's own row. Only after that is a payment a later one.
    if (isSettleable(base.status)) {
      return {
        paymentId: base.id,
        run: () => settle(ctx, base, intentId, amountCents, subscriptionId),
      };
    }
    // An expired request was never paid, so there is no first payment to follow.
    if (base.status === "expired" || amountCents < 100 || amountCents > 10_000_000) {
      throw new GivingError("membership_unplaced");
    }
    return {
      paymentId: null,
      run: async () => {
        const paymentId = newId();
        const requestId = newId();
        const reference = `${base.reference}.${intentId}`.slice(0, 64);
        await ctx.tx`
          insert into app.payments (
            org_id, community_id, id, reference, purpose, purpose_id, amount_cents, currency,
            provider, provider_account_id, payment_intent_id, status, created_at, settled_at
          ) values (
            ${ctx.scope.orgId}::uuid, ${ctx.scope.communityId}::uuid, ${paymentId}::uuid,
            ${reference}, 'membership', ${requestId}::uuid, ${amountCents}, 'aud',
            'givingjar', ${ctx.accountId}, ${intentId}, 'paid', ${ctx.now}, ${ctx.now}
          )
        `;
        await askMembership(ctx, (port) =>
          port.paidAgain(ctx.tx, ctx.scope, {
            paymentId,
            requestId,
            firstRequestId: base.purpose_id,
            amountCents,
            paidAt: ctx.now,
            providerAccountId: ctx.accountId,
            subscriptionId,
          }),
        );
      },
    };
  }

  async function locate(
    ctx: Ctx,
    event: LedgerEvent,
    read: LedgerPaymentRead | null,
  ): Promise<Plan | null> {
    switch (event.kind) {
      case "session_completed":
        return handlers.session_completed(ctx, event);
      case "session_expired":
        return handlers.session_expired(ctx, event);
      case "payment_failed":
        return handlers.payment_failed(ctx, event);
      case "invoice_failed":
        return handlers.invoice_failed(ctx, event);
      case "subscription_updated":
        return handlers.subscription_updated(ctx, event);
      case "subscription_deleted":
        return handlers.subscription_deleted(ctx, event);
      case "payment_succeeded":
        return event.reference === null
          ? recurringPayment(ctx, event, read)
          : handlers.oneOffPayment(ctx, { ...event, reference: event.reference });
      case "charge_refunded": {
        const payment = await paymentByIntent(ctx, event.paymentIntentId);
        if (payment === null) {
          return null;
        }
        return {
          paymentId: payment.id,
          run: async () => {
            // Stripe's refunded total, so a refund made in the Stripe dashboard shows too. A lost
            // dispute already counts as refunded in full.
            const refunded =
              payment.status === "dispute_lost"
                ? payment.amount_cents
                : Math.min(Math.max(event.refundedCents, 0), payment.amount_cents);
            await ctx.tx`
              update app.payments set refunded_cents = greatest(refunded_cents, ${refunded})
              where org_id = ${ctx.scope.orgId}::uuid
                and community_id = ${ctx.scope.communityId}::uuid
                and id = ${payment.id}::uuid
            `;
            await closePendingRefunds(ctx, payment.id, event);
            await tellMoneyChanged(ctx, payment, "refunded");
          },
        };
      }
      case "dispute_created": {
        const payment = await paymentByIntent(ctx, event.paymentIntentId);
        if (payment === null) {
          return null;
        }
        return {
          paymentId: payment.id,
          run: async () => {
            const changed = await ctx.tx`
              update app.payments set status = 'disputed'
              where org_id = ${ctx.scope.orgId}::uuid
                and community_id = ${ctx.scope.communityId}::uuid
                and id = ${payment.id}::uuid and status = 'paid'
              returning id
            `;
            if (changed.length > 0) {
              await tellMoneyChanged(ctx, payment, "dispute_opened");
            }
          },
        };
      }
      case "dispute_closed": {
        const payment = await paymentByIntent(ctx, event.paymentIntentId);
        if (payment === null) {
          return null;
        }
        return {
          paymentId: payment.id,
          run: async () => {
            const where = ctx.tx`org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid and id = ${payment.id}::uuid`;
            if (event.outcome === "won") {
              const changed = await ctx.tx`
                update app.payments set status = 'paid'
                where ${where} and status = 'disputed'
                returning id
              `;
              if (changed.length > 0) {
                await tellMoneyChanged(ctx, payment, "dispute_won");
              }
              return;
            }
            if (event.outcome === "lost" && payment.status !== "dispute_lost") {
              // A lost dispute counts as refunded, and the platform fee goes back (api.md). The
              // call is inside the transaction: if it fails the status change rolls back, and the
              // retry makes the same call again under the same idempotency key.
              await ctx.tx`
                update app.payments
                set status = 'dispute_lost', refunded_cents = amount_cents
                where ${where}
              `;
              await tellMoneyChanged(ctx, payment, "dispute_lost");
              await ctx.deps.provider.refundPlatformFee(ctx.accountId, event.paymentIntentId);
            }
          },
        };
      }
      case "account_updated": {
        const rows = await ctx.tx<
          { provider_account_id: string | null; account_status: AccountState }[]
        >`
          select provider_account_id, account_status from app.giving_settings
          where org_id = ${ctx.scope.orgId}::uuid and community_id = ${ctx.scope.communityId}::uuid
          for update
        `;
        const stored = rows[0];
        if (stored === undefined || stored.provider_account_id !== ctx.accountId) {
          return null;
        }
        return {
          paymentId: null,
          run: async () => {
            const status = await ctx.deps.provider.getAccountStatus(ctx.accountId);
            const next = mapAccountStatus(status, stored.account_status);
            await ctx.tx`
              update app.giving_settings
              set account_status = ${next}, requirements_due = ${status.requirementsDue}
              where org_id = ${ctx.scope.orgId}::uuid
                and community_id = ${ctx.scope.communityId}::uuid
            `;
          },
        };
      }
    }
  }

  return {
    async apply(scope, envelope, event) {
      assertScope(scope);
      if (envelope.eventId.length < 1 || envelope.eventId.length > 255) {
        throw new GivingError("invalid_input");
      }
      let read: LedgerPaymentRead | null = null;
      if (event.kind === "payment_succeeded" && event.reference === null) {
        // A replay is answered before the provider is called.
        if (await seen(scope, envelope.eventId)) {
          return "replayed";
        }
        try {
          read = await deps.provider.getPayment(envelope.accountId, event.paymentIntentId);
        } catch (error) {
          if (!isUnknownPayment(error)) {
            throw error;
          }
        }
      }
      return withAppTransaction(deps.sql, scope, async (tx): Promise<LedgerOutcome> => {
        const ctx: Ctx = { tx, scope, accountId: envelope.accountId, now: now(), deps };
        const plan = await locate(ctx, event, read);
        if (plan === null) {
          return "unmatched";
        }
        // The event row and its effect commit together or not at all. The primary key makes two
        // deliveries of one event wait for each other, and the second finds the row.
        const inserted = await tx`
          insert into app.payment_events (
            org_id, community_id, payment_id, provider_event_id, type, received_at
          ) values (
            ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${plan.paymentId},
            ${envelope.eventId}, ${envelope.type}, ${ctx.now}
          )
          on conflict (org_id, provider_event_id) do nothing
          returning provider_event_id
        `;
        if (inserted.length === 0) {
          return "replayed";
        }
        await plan.run();
        return "processed";
      });
    },
  };
}
