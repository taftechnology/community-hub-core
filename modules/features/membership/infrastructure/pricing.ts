// The term a join, a renewal or an edit would write. A quote and the write use the same three, so
// the price staff see is the price saved.

import type { AppTransaction } from "@community-hub/db";

import { addDays } from "../domain/dates.js";
import { MembershipError } from "../domain/error.js";
import { parseStartDate } from "../domain/membership.js";
import { joinTerm, renewalTerm, type Term } from "../domain/term.js";
import type { PlanType } from "../domain/values.js";
import { offeredPlan } from "./plans.js";

/** A term as it is stored. */
export interface TermRecord {
  readonly id: string;
  readonly planId: string;
  readonly planName: string;
  readonly planType: PlanType;
  readonly startsOn: string;
  readonly endsOn: string;
  readonly amountCents: number;
  readonly invoiceNumber: number;
  readonly createdAt: Date;
}

export interface PricedTerm extends Term {
  readonly planId: string;
  readonly planName: string;
  readonly planType: PlanType;
}

/** A membership's terms, the first one first. */
export async function termsOf(tx: AppTransaction, membershipId: string): Promise<TermRecord[]> {
  const rows = await tx<
    {
      id: string;
      plan_id: string;
      plan_name: string;
      plan_type: PlanType;
      starts_on: string;
      ends_on: string;
      amount_cents: number;
      invoice_number: number;
      created_at: Date;
    }[]
  >`
    select id::text as id, plan_id::text as plan_id, plan_name, plan_type,
      starts_on::text as starts_on, ends_on::text as ends_on, amount_cents, invoice_number,
      created_at
    from app.membership_terms
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and membership_id = ${membershipId}::uuid
    order by starts_on
  `;
  return rows.map((row) => ({
    id: row.id,
    planId: row.plan_id,
    planName: row.plan_name,
    planType: row.plan_type,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    amountCents: row.amount_cents,
    invoiceNumber: row.invoice_number,
    createdAt: new Date(row.created_at),
  }));
}

export async function priceJoin(
  tx: AppTransaction,
  input: { readonly planId: string; readonly startsOn: string; readonly today: string },
): Promise<PricedTerm> {
  const plan = await offeredPlan(tx, input.planId);
  const startsOn = parseStartDate(input.startsOn, input.today);
  return {
    planId: plan.id,
    planName: plan.name,
    planType: plan.type,
    ...joinTerm(plan, startsOn),
  };
}

/**
 * Without a start date the renewal starts the day after the last term, or today when that has
 * passed. A membership whose last term has not started is not renewed again.
 */
export async function priceRenewal(
  tx: AppTransaction,
  terms: readonly TermRecord[],
  input: { readonly planId: string; readonly startsOn?: string; readonly today: string },
): Promise<PricedTerm> {
  const last = terms.at(-1)!;
  if (last.startsOn > input.today) {
    throw new MembershipError("term_not_started");
  }
  const plan = await offeredPlan(tx, input.planId);
  const following = addDays(last.endsOn, 1);
  const startsOn = parseStartDate(
    input.startsOn ?? (following < input.today ? input.today : following),
    input.today,
  );
  if (terms.some((term) => startsOn <= term.endsOn)) {
    throw new MembershipError("overlaps_term");
  }
  return {
    planId: plan.id,
    planName: plan.name,
    planType: plan.type,
    ...renewalTerm(plan, startsOn),
  };
}

/**
 * The last term with another plan or start date, worked out again from the plan as it is now, or
 * null when neither changes: then the term keeps what it was made with.
 */
export async function priceEdit(
  tx: AppTransaction,
  terms: readonly TermRecord[],
  input: { readonly planId: string; readonly startsOn: string; readonly today: string },
): Promise<PricedTerm | null> {
  const last = terms.at(-1)!;
  if (input.planId === last.planId && input.startsOn === last.startsOn) {
    return null;
  }
  const plan = await offeredPlan(tx, input.planId);
  const startsOn =
    input.startsOn === last.startsOn ? last.startsOn : parseStartDate(input.startsOn, input.today);
  if (terms.slice(0, -1).some((term) => startsOn <= term.endsOn)) {
    throw new MembershipError("overlaps_term");
  }
  const price = terms.length === 1 ? joinTerm : renewalTerm;
  return {
    planId: plan.id,
    planName: plan.name,
    planType: plan.type,
    ...price(plan, startsOn),
  };
}
