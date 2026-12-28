// The receipt for a membership payment (spec "Joining and paying online"): claimed, sent and
// marked as the module's other emails are, with the same spacing and number of tries. It goes to
// the email in the request, so it needs no contact and no membership. Every query names the
// organisation and community.

import type { AppTransaction } from "@community-hub/db";
import { readMembershipPaymentsIn, readReceiptIdentityIn } from "@community-hub/giving";

import { todayIn } from "../domain/dates.js";
import { MembershipError } from "../domain/error.js";
import { composeReceipt } from "../domain/receipt.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { EMAIL_ATTEMPTS, EMAIL_RETRY_MINUTES } from "./emails.js";
import { isUuid } from "./ids.js";
import { PAYER_LABELS } from "./join.js";
import { opener } from "./memberships.js";
import type { MembershipSealer } from "./ports.js";
import { audit } from "./record.js";

export interface ReceiptClaim {
  readonly id: string;
  readonly attempts: number;
  readonly nextAt: Date;
}

/** Takes the next receipt to send. A claim counts a try, and holds it until the next one. */
export async function claimReceiptIn(
  tx: AppTransaction,
  input: { readonly now: Date },
): Promise<ReceiptClaim | null> {
  // A task that stopped during the last try leaves a row nobody would take again.
  await tx`
    update app.membership_payments set receipt_status = 'failed'
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and receipt_status = 'pending' and receipt_attempts >= ${EMAIL_ATTEMPTS}
      and receipt_next_at <= ${input.now}
  `;
  const [row] = await tx<{ id: string; attempts: number }[]>`
    select id::text as id, receipt_attempts as attempts from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and receipt_status = 'pending' and receipt_attempts < ${EMAIL_ATTEMPTS}
      and receipt_next_at <= ${input.now}
    order by receipt_next_at, id
    limit 1
    for update skip locked
  `;
  if (row === undefined) {
    return null;
  }
  const claim = {
    id: row.id,
    attempts: row.attempts + 1,
    nextAt: new Date(input.now.getTime() + EMAIL_RETRY_MINUTES * 60_000),
  };
  await tx`
    update app.membership_payments
    set receipt_attempts = ${claim.attempts}, receipt_next_at = ${claim.nextAt}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${claim.id}::uuid
  `;
  return claim;
}

/** The words of a claimed receipt and where it goes. */
export async function prepareReceiptIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  scope: { readonly orgId: string; readonly communityId: string },
  input: {
    readonly claim: ReceiptClaim;
    readonly timeZone: string;
    readonly communityName: string;
    readonly canReply: boolean;
  },
): Promise<{ to: string; subject: string; text: string }> {
  const { id } = input.claim;
  const [row] = await tx<
    {
      name: Uint8Array | null;
      email: Uint8Array | null;
      plan_name: string;
      starts_on: string;
      ends_on: string;
      invoice_number: number | null;
      gst_included: boolean;
      repeats: boolean;
      payment_id: string | null;
    }[]
  >`
    select name, email, plan_name, starts_on::text as starts_on, ends_on::text as ends_on,
      invoice_number, gst_included, subscription_id is not null as repeats,
      payment_id::text as payment_id
    from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${id}::uuid
  `;
  const paymentId = row?.payment_id ?? null;
  const money =
    paymentId === null
      ? undefined
      : (await readMembershipPaymentsIn(tx, scope, [paymentId])).get(paymentId);
  const open = opener(tx, deps.sealer);
  const name = row === undefined ? null : await open(PAYER_LABELS.name, id, row.name);
  const to = row === undefined ? null : await open(PAYER_LABELS.email, id, row.email);
  // A finished, paid request has all of these.
  if (
    row === undefined ||
    name === null ||
    to === null ||
    row.invoice_number === null ||
    money === undefined ||
    money.takenCents === null ||
    money.paidAt === null
  ) {
    throw new MembershipError("unavailable");
  }
  const identity = await readReceiptIdentityIn(tx, scope);
  const words = composeReceipt({
    communityName: input.communityName,
    legalName: identity.legalName,
    abn: identity.abn,
    payerName: name,
    invoiceNumber: row.invoice_number,
    paidOn: todayIn(money.paidAt, input.timeZone),
    planName: row.plan_name,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    amountCents: money.takenCents,
    gstIncluded: row.gst_included,
    repeats: row.repeats,
    canReply: input.canReply,
  });
  return { to, ...words };
}

/** True of the row this claim took, while nothing has changed it since. */
function claimed(tx: AppTransaction, claim: ReceiptClaim) {
  return tx`
    org_id = current_setting('app.org_id')::uuid
    and community_id = current_setting('app.community_id')::uuid
    and id = ${claim.id}::uuid and receipt_status = 'pending'
    and receipt_attempts = ${claim.attempts} and receipt_next_at = ${claim.nextAt}
  `;
}

export async function finishReceiptIn(
  tx: AppTransaction,
  input: { readonly claim: ReceiptClaim; readonly now: Date },
): Promise<void> {
  await tx`
    update app.membership_payments set receipt_status = 'sent', receipt_sent_at = ${input.now}
    where ${claimed(tx, input.claim)}
  `;
}

/** A send that failed. Before the last try the claim stands, and it is taken again later. */
export async function failReceiptIn(
  tx: AppTransaction,
  input: { readonly claim: ReceiptClaim },
): Promise<void> {
  if (input.claim.attempts < EMAIL_ATTEMPTS) {
    return;
  }
  await tx`
    update app.membership_payments set receipt_status = 'failed'
    where ${claimed(tx, input.claim)}
  `;
}

/** Sends a failed receipt again: the timer takes it, with its tries from none. */
export async function resendReceiptIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
): Promise<void> {
  const [row] = !isUuid(input.id)
    ? []
    : await tx<{ receipt_status: string | null }[]>`
        select receipt_status from app.membership_payments
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${input.id}::uuid
        for update
      `;
  if (row === undefined) {
    throw new MembershipError("not_found");
  }
  if (row.receipt_status !== "failed") {
    throw new MembershipError("invalid_status");
  }
  await tx`
    update app.membership_payments
    set receipt_status = 'pending', receipt_attempts = 0, receipt_next_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.receiptResent, [input.id]);
}
