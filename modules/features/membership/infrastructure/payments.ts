// How a payment becomes a membership: the membership module's side of Giving's ledger. Every call
// runs in the event's own transaction, so a throw keeps neither the event nor the payment's change
// and the provider sends it again. What would fail the same way every time goes to "Needs
// attention" instead. No error here carries a name, an email, a phone or an amount.
//
// Locks, in this order: the request, the community's settings row, the contact (FOR SHARE), the
// membership, then the repeat. Staff writes take the settings row, the contact and the membership
// in that order, and hiding a contact takes the contact and then its repeats.

import type { AppTransaction } from "@community-hub/db";
import type {
  MembershipPaid,
  MembershipPaidAgain,
  MembershipPayments,
  MembershipRepeat,
} from "@community-hub/giving";

import { addDays, DEFAULT_MEMBERSHIP_ZONE, todayIn } from "../domain/dates.js";
import { MembershipError } from "../domain/error.js";
import { repeatTerm, type JoinDetails } from "../domain/join.js";
import { renewalTerm } from "../domain/term.js";
import type { AttentionReason, PaymentState, PlanType } from "../domain/values.js";
import { lockSettings } from "./counters.js";
import { liveRepeat } from "./held.js";
import { isUuid } from "./ids.js";
import {
  PAYER_LABELS,
  contactOf,
  insertRequest,
  lockAdult,
  pricesIncludeGst,
  type ResolveMemberContact,
} from "./join.js";
import { addRenewalIn, insertMembershipIn, membershipsHolding } from "./memberships.js";
import type { MembershipSealer } from "./ports.js";
import { termsOf, type PricedTerm, type TermRecord } from "./pricing.js";
import {
  addRepeatRow,
  findRepeatRow,
  linkRepeatIn,
  markRepeatForCancelIn,
  type RepeatKey,
} from "./repeats.js";

export interface MembershipPaymentsDeps {
  readonly sealer: MembershipSealer;
  readonly now: () => Date;
  readonly resolveContact: ResolveMemberContact;
  /** The community's saved time zone, or null before it saved one. */
  readonly timeZone?: (
    tx: AppTransaction,
    scope: { readonly orgId: string; readonly communityId: string },
  ) => Promise<string | null>;
}

export interface Request {
  readonly id: string;
  readonly paymentId: string | null;
  readonly subscriptionId: string | null;
  readonly state: PaymentState;
  readonly attentionReason: AttentionReason | null;
  readonly term: PricedTerm;
  /** Null, with the email, phone and notes, once the payer was erased unpaid. */
  readonly name: Uint8Array | null;
  readonly email: Uint8Array | null;
  readonly phone: Uint8Array | null;
  readonly notes: Uint8Array | null;
}

export async function readRequest(
  tx: AppTransaction,
  id: string,
  options: { readonly lock?: boolean } = {},
): Promise<Request> {
  const [row] = !isUuid(id)
    ? []
    : await tx<
        {
          state: PaymentState;
          payment_id: string | null;
          subscription_id: string | null;
          attention_reason: AttentionReason | null;
          plan_id: string;
          plan_name: string;
          plan_type: PlanType;
          starts_on: string;
          ends_on: string;
          amount_cents: number;
          name: Uint8Array | null;
          email: Uint8Array | null;
          phone: Uint8Array | null;
          notes: Uint8Array | null;
        }[]
      >`
        select state, payment_id::text as payment_id, subscription_id::text as subscription_id,
          attention_reason, plan_id::text as plan_id, plan_name, plan_type,
          starts_on::text as starts_on, ends_on::text as ends_on, amount_cents, name, email,
          phone, notes
        from app.membership_payments
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${id}::uuid
        ${options.lock === true ? tx`for update` : tx``}
      `;
  if (row === undefined) {
    throw new MembershipError("not_found");
  }
  return {
    id,
    paymentId: row.payment_id,
    subscriptionId: row.subscription_id,
    state: row.state,
    attentionReason: row.attention_reason,
    term: {
      planId: row.plan_id,
      planName: row.plan_name,
      planType: row.plan_type,
      startsOn: row.starts_on,
      endsOn: row.ends_on,
      amountCents: row.amount_cents,
    },
    name: row.name,
    email: row.email,
    phone: row.phone,
    notes: row.notes,
  };
}

export async function openDetails(
  tx: AppTransaction,
  sealer: MembershipSealer,
  request: Request,
): Promise<JoinDetails | null> {
  if (request.name === null) {
    return null;
  }
  const session = await sealer.openExisting(tx);
  if (session === null) {
    throw new MembershipError("unavailable");
  }
  const open = async (label: string, bytes: Uint8Array | null) =>
    bytes === null
      ? null
      : session.open({ label, rowId: request.id, bytes: new Uint8Array(bytes) });
  return {
    name: (await open(PAYER_LABELS.name, request.name))!,
    email: (await open(PAYER_LABELS.email, request.email))!,
    phone: (await open(PAYER_LABELS.phone, request.phone)) ?? "",
    notes: await open(PAYER_LABELS.notes, request.notes),
  };
}

async function setRepeatOfRequest(
  tx: AppTransaction,
  requestId: string,
  repeatId: string,
): Promise<void> {
  await tx`
    update app.membership_payments set subscription_id = ${repeatId}::uuid
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${requestId}::uuid
  `;
}

/** The repeat of a payment, made from the request if no event has made it, and tied to it. */
async function repeatOf(
  tx: AppTransaction,
  requestId: string,
  term: PricedTerm,
  key: RepeatKey,
  now: Date,
) {
  await addRepeatRow(tx, {
    ...key,
    planId: term.planId,
    amountCents: term.amountCents,
    status: "active",
    nextPaymentAt: null,
    now,
  });
  const repeat = (await findRepeatRow(tx, key))!;
  await setRepeatOfRequest(tx, requestId, repeat.id);
  return repeat;
}

async function toAttention(
  tx: AppTransaction,
  requestId: string,
  reason: AttentionReason,
): Promise<void> {
  await tx`
    update app.membership_payments set state = 'attention', attention_reason = ${reason}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${requestId}::uuid
  `;
}

/**
 * The request is done: its term, its invoice number, and a receipt to send. A stub has no address,
 * so it gets no receipt.
 */
export async function finish(
  tx: AppTransaction,
  input: {
    readonly requestId: string;
    readonly membershipId: string;
    readonly termId: string;
    readonly now: Date;
  },
): Promise<void> {
  await tx`
    update app.membership_payments r
    set state = 'done', attention_reason = null, membership_id = t.membership_id, term_id = t.id,
      invoice_number = t.invoice_number, starts_on = t.starts_on, ends_on = t.ends_on,
      phone = null, notes = null,
      receipt_status = case when r.email is null then null else 'pending' end,
      receipt_next_at = case when r.email is null then null else ${input.now}::timestamptz end
    from app.membership_terms t
    where r.org_id = current_setting('app.org_id')::uuid
      and r.community_id = current_setting('app.community_id')::uuid
      and r.id = ${input.requestId}::uuid
      and t.org_id = r.org_id and t.community_id = r.community_id
      and t.membership_id = ${input.membershipId}::uuid and t.id = ${input.termId}::uuid
  `;
}

export async function lockMembershipRow(tx: AppTransaction, id: string) {
  const [row] = await tx<{ person_id: string; status: string }[]>`
    select person_id::text as person_id, status from app.memberships
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${id}::uuid
    for update
  `;
  return row ?? null;
}

export async function hasLiveRepeat(tx: AppTransaction, membershipId: string): Promise<boolean> {
  const rows = await tx`
    select 1 from app.memberships m
    where m.org_id = current_setting('app.org_id')::uuid
      and m.community_id = current_setting('app.community_id')::uuid
      and m.id = ${membershipId}::uuid and ${liveRepeat(tx)}
  `;
  return rows.length > 0;
}

/**
 * Whether a payment for a plan the person already has can simply renew it: Active or Expired, no
 * part-year price, and no term that hasn't started. The price was a part-year one if the plan has
 * one now, or if the request's dates are not those of a full term.
 */
async function canRenew(
  tx: AppTransaction,
  input: {
    readonly status: string;
    readonly terms: readonly TermRecord[];
    readonly term: PricedTerm;
    readonly today: string;
  },
): Promise<boolean> {
  const [plan] = await tx<{ part_year_price: boolean }[]>`
    select part_year_price from app.membership_plans
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.term.planId}::uuid
  `;
  const { term } = input;
  const full = renewalTerm(
    {
      type: term.planType,
      priceCents: term.amountCents,
      partYearPrice: false,
      termStartMonth: null,
    },
    term.startsOn,
  );
  return (
    input.status === "active" &&
    plan?.part_year_price === false &&
    term.endsOn === full.endsOn &&
    input.terms.at(-1)!.startsOn <= input.today
  );
}

export function createMembershipPayments(deps: MembershipPaymentsDeps): MembershipPayments {
  const dayOf = async (
    tx: AppTransaction,
    scope: { readonly orgId: string; readonly communityId: string },
    at: Date,
  ) => todayIn(at, (await deps.timeZone?.(tx, scope)) ?? DEFAULT_MEMBERSHIP_ZONE);

  async function paid(
    tx: AppTransaction,
    scope: { readonly orgId: string; readonly communityId: string },
    event: MembershipPaid,
  ): Promise<void> {
    const request = await readRequest(tx, event.requestId, { lock: true });
    if (request.state !== "waiting") {
      return;
    }
    const now = deps.now();
    const today = await dayOf(tx, scope, now);
    const { term } = request;
    const key =
      event.subscriptionId === null
        ? null
        : { providerAccountId: event.providerAccountId, subscriptionId: event.subscriptionId };
    const details = await openDetails(tx, deps.sealer, request);
    // Before the contact: making one writes an audit row, which other settings holders wait for.
    await lockSettings(tx);
    // A stub has nobody to match: staff find the payer at the provider.
    const personId =
      details === null
        ? null
        : await contactOf(tx, deps.resolveContact, scope, request.id, details);
    const visible = personId !== null && (await lockAdult(tx, personId));
    if (!visible) {
      await toAttention(tx, request.id, "no_single_contact");
      if (key !== null) {
        const repeat = await repeatOf(tx, request.id, term, key, now);
        // Found and then hidden: its payments are to stop.
        if (personId !== null) {
          await markRepeatForCancelIn(tx, { id: repeat.id, now });
        }
      }
      return;
    }
    const held = await membershipsHolding(tx, {
      personId,
      planIds: [term.planId],
      exceptId: null,
      today,
    });
    if (held.length === 0) {
      const made = await insertMembershipIn(tx, deps, {
        actorUserId: null,
        now,
        today,
        personId,
        status: "active",
        notes: details?.notes ?? null,
        sendWelcome: true,
        term,
      });
      await finish(tx, {
        requestId: request.id,
        membershipId: made.id,
        termId: made.termId,
        now,
      });
      if (key !== null) {
        const repeat = await repeatOf(tx, request.id, term, key, now);
        await linkRepeatIn(tx, { id: repeat.id, membershipId: made.id, now });
      }
      return;
    }

    // Under the settings lock nobody changes which of them holds the plan.
    let second = false;
    let renewable: { id: string; terms: TermRecord[] } | null = null;
    for (const membership of held) {
      const locked = await lockMembershipRow(tx, membership.id);
      if (locked === null) {
        continue;
      }
      if (key !== null && (await hasLiveRepeat(tx, membership.id))) {
        second = true;
      }
      const terms = await termsOf(tx, membership.id);
      if (await canRenew(tx, { status: locked.status, terms, term, today })) {
        renewable = { id: membership.id, terms };
      }
    }
    if (second || renewable === null) {
      await toAttention(tx, request.id, second ? "second_repeat" : "already_has_plan");
      if (key !== null) {
        const repeat = await repeatOf(tx, request.id, term, key, now);
        if (second) {
          await markRepeatForCancelIn(tx, { id: repeat.id, now });
        }
      }
      return;
    }
    const following = addDays(renewable.terms.at(-1)!.endsOn, 1);
    const next = renewalTerm(
      {
        type: term.planType,
        priceCents: term.amountCents,
        partYearPrice: false,
        termStartMonth: null,
      },
      following < term.startsOn ? term.startsOn : following,
    );
    const { termId } = await addRenewalIn(tx, {
      actorUserId: null,
      now,
      today,
      membershipId: renewable.id,
      personId,
      term: { ...term, ...next },
    });
    await finish(tx, { requestId: request.id, membershipId: renewable.id, termId, now });
    if (key !== null) {
      const repeat = await repeatOf(tx, request.id, term, key, now);
      await linkRepeatIn(tx, { id: repeat.id, membershipId: renewable.id, now });
    }
  }

  async function amountDiffers(
    tx: AppTransaction,
    _scope: unknown,
    event: MembershipPaid,
  ): Promise<void> {
    const request = await readRequest(tx, event.requestId, { lock: true });
    if (request.state !== "waiting") {
      return;
    }
    await toAttention(tx, request.id, "amount_differs");
    if (event.subscriptionId !== null) {
      await repeatOf(
        tx,
        request.id,
        request.term,
        {
          providerAccountId: event.providerAccountId,
          subscriptionId: event.subscriptionId,
        },
        deps.now(),
      );
    }
  }

  async function repeatChanged(
    tx: AppTransaction,
    _scope: unknown,
    change: MembershipRepeat,
  ): Promise<void> {
    const key = {
      providerAccountId: change.providerAccountId,
      subscriptionId: change.subscriptionId,
    };
    const now = deps.now();
    let repeat = await findRepeatRow(tx, key);
    if (repeat === null) {
      if (change.requestId === null) {
        throw new MembershipError("not_found");
      }
      const { term, state } = await readRequest(tx, change.requestId);
      await addRepeatRow(tx, {
        ...key,
        planId: term.planId,
        amountCents: term.amountCents,
        status: change.status ?? "active",
        nextPaymentAt: change.nextPaymentAt ?? null,
        now,
      });
      repeat = (await findRepeatRow(tx, key))!;
      // Only a request with no membership yet: a staff delete locks the others after the repeat.
      if (state === "waiting") {
        await setRepeatOfRequest(tx, change.requestId, repeat.id);
      }
    }
    const where = tx`
      org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${repeat.id}::uuid
    `;
    if (change.status === "cancelled") {
      await tx`
        update app.membership_subscriptions
        set status = 'cancelled', cancelled_at = coalesce(cancelled_at, ${now}),
          next_payment_at = null
        where ${where}
      `;
      return;
    }
    // A late event never revives a cancelled repeat.
    await tx`
      update app.membership_subscriptions
      set status = coalesce(${change.status}, status),
        next_payment_at = ${
          change.nextPaymentAt === undefined ? tx`next_payment_at` : change.nextPaymentAt
        }
      where ${where} and status <> 'cancelled'
    `;
  }

  async function findRepeat(
    tx: AppTransaction,
    _scope: unknown,
    repeat: RepeatKey,
  ): Promise<{ readonly requestId: string | null } | null> {
    const row = await findRepeatRow(tx, repeat);
    if (row === null) {
      return null;
    }
    const [first] = await tx<{ id: string }[]>`
      select id::text as id from app.membership_payments
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and subscription_id = ${row.id}::uuid
      order by created_at, id
      limit 1
    `;
    return { requestId: first?.id ?? null };
  }

  async function paidAgain(
    tx: AppTransaction,
    scope: { readonly orgId: string; readonly communityId: string },
    event: MembershipPaidAgain,
  ): Promise<void> {
    // Not locked: a staff delete writes this row while it holds what is locked below.
    let first = await readRequest(tx, event.firstRequestId);
    if (first.state === "waiting") {
      throw new MembershipError("not_found");
    }
    const now = deps.now();
    const paidOn = await dayOf(tx, scope, event.paidAt);
    const today = await dayOf(tx, scope, now);
    const key = {
      providerAccountId: event.providerAccountId,
      subscriptionId: event.subscriptionId,
    };
    const payer = await openDetails(tx, deps.sealer, first);
    await lockSettings(tx);
    // Read again: staff may have finished or removed it while this waited for the settings row.
    first = await readRequest(tx, event.firstRequestId);
    // Told once already.
    const written = await tx`
      select 1 from app.membership_payments
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${event.requestId}::uuid
    `;
    if (written.length > 0) {
      return;
    }

    let repeat = await findRepeatRow(tx, key);
    if (repeat === null) {
      await addRepeatRow(tx, {
        ...key,
        planId: first.term.planId,
        amountCents: first.term.amountCents,
        status: "active",
        nextPaymentAt: null,
        now,
      });
      repeat = (await findRepeatRow(tx, key))!;
    }
    const membershipId = repeat.membershipId;
    let personId: string | null = null;
    let member = false;
    if (membershipId !== null) {
      const [found] = await tx<{ person_id: string }[]>`
        select person_id::text as person_id from app.memberships
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${membershipId}::uuid
      `;
      const visible = found !== undefined && (await lockAdult(tx, found.person_id));
      member = (await lockMembershipRow(tx, membershipId)) !== null && visible;
      personId = found?.person_id ?? null;
      if (!visible) {
        await markRepeatForCancelIn(tx, { id: repeat.id, now });
      }
    }
    // Read again under its lock: a cancel may have been asked for meanwhile.
    repeat = (await findRepeatRow(tx, key, { lock: true }))!;

    const reason: AttentionReason | null =
      event.amountCents !== repeat.amountCents
        ? "amount_differs"
        : first.state === "attention"
          ? first.attentionReason
          : !member || !repeat.live || repeat.membershipId !== membershipId
            ? "membership_gone"
            : null;
    const request = {
      id: event.requestId,
      paymentId: event.paymentId,
      subscriptionId: repeat.id,
      gstIncluded: await pricesIncludeGst(tx),
      details: payer === null ? null : { ...payer, phone: "", notes: null },
      now,
    };
    if (reason !== null) {
      await insertRequest(tx, deps.sealer, {
        ...request,
        state: "attention",
        attentionReason: reason,
        term: { ...first.term, amountCents: event.amountCents },
      });
      return;
    }
    const terms = await termsOf(tx, membershipId!);
    const term = {
      ...first.term,
      amountCents: event.amountCents,
      ...repeatTerm({
        anchor: first.term.startsOn,
        lastEndsOn: terms.at(-1)!.endsOn,
        paidOn,
      }),
    };
    // Written as waiting and finished at once, as a first payment is.
    await insertRequest(tx, deps.sealer, {
      ...request,
      state: "waiting",
      attentionReason: null,
      term,
    });
    const { termId } = await addRenewalIn(tx, {
      actorUserId: null,
      now,
      today,
      membershipId: membershipId!,
      personId: personId!,
      term,
    });
    await finish(tx, {
      requestId: event.requestId,
      membershipId: membershipId!,
      termId,
      now,
    });
  }

  return { paid, amountDiffers, paidAgain, repeatChanged, findRepeat };
}
