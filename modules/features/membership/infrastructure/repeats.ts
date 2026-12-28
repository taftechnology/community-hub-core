// The repeating payments of a community. Every query names the organisation and community.

import { newId, type AppTransaction } from "@community-hub/db";
import { visiblePersonIds } from "@community-hub/people";

import type { SubscriptionStatus } from "../domain/values.js";

export interface RepeatRow {
  readonly id: string;
  readonly membershipId: string | null;
  readonly amountCents: number;
  /** Neither marked for cancelling nor cancelled. */
  readonly live: boolean;
}

export interface RepeatKey {
  readonly providerAccountId: string;
  readonly subscriptionId: string;
}

export async function findRepeatRow(
  tx: AppTransaction,
  key: RepeatKey,
  options: { readonly lock?: boolean } = {},
): Promise<RepeatRow | null> {
  const [row] = await tx<
    { id: string; membership_id: string | null; amount_cents: number; live: boolean }[]
  >`
    select id::text as id, membership_id::text as membership_id, amount_cents,
      (cancel_requested_at is null and cancelled_at is null) as live
    from app.membership_subscriptions
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and provider_account_id = ${key.providerAccountId}
      and provider_subscription_id = ${key.subscriptionId}
    ${options.lock === true ? tx`for update` : tx``}
  `;
  return row === undefined
    ? null
    : {
        id: row.id,
        membershipId: row.membership_id,
        amountCents: row.amount_cents,
        live: row.live,
      };
}

/** Makes the repeat's row, linked to nothing, unless there is one already. */
export async function addRepeatRow(
  tx: AppTransaction,
  input: RepeatKey & {
    readonly planId: string;
    readonly amountCents: number;
    readonly status: SubscriptionStatus;
    readonly nextPaymentAt: Date | null;
    readonly now: Date;
  },
): Promise<void> {
  const cancelled = input.status === "cancelled";
  await tx`
    insert into app.membership_subscriptions
      (org_id, community_id, id, plan_id, provider_account_id, provider_subscription_id,
       amount_cents, status, next_payment_at, cancelled_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${newId()}::uuid, ${input.planId}::uuid, ${input.providerAccountId},
      ${input.subscriptionId}, ${input.amountCents}, ${input.status},
      ${cancelled ? null : input.nextPaymentAt}, ${cancelled ? input.now : null})
    on conflict (org_id, community_id, provider_account_id, provider_subscription_id) do nothing
  `;
}

/** Asks for a repeat to be cancelled. The timer repeats the call until it is confirmed. */
export async function markRepeatForCancelIn(
  tx: AppTransaction,
  input: { readonly id: string; readonly now: Date },
): Promise<void> {
  await tx`
    update app.membership_subscriptions set cancel_requested_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid and cancel_requested_at is null and cancelled_at is null
  `;
}

/**
 * Links a repeat to a membership, for a payment and for staff. The contact is locked first, and the
 * repeat of a hidden contact is marked for cancelling: the database's own trigger only sees the
 * moment a contact is hidden. The membership must have no other live repeat.
 */
export async function linkRepeatIn(
  tx: AppTransaction,
  input: { readonly id: string; readonly membershipId: string; readonly now: Date },
): Promise<void> {
  const [member] = await tx<{ person_id: string }[]>`
    select person_id::text as person_id from app.memberships
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.membershipId}::uuid
  `;
  const hidden =
    member === undefined ||
    (await visiblePersonIds(tx, [member.person_id], { childView: "presence", lock: "share" }))
      .length === 0;
  if (hidden) {
    await markRepeatForCancelIn(tx, input);
  }
  await tx`
    update app.membership_subscriptions set membership_id = ${input.membershipId}::uuid
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
}
