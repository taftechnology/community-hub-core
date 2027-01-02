// Test helpers. Nothing in the service imports this.
import type { Sql } from "postgres";

import { newId } from "@community-hub/db";

export interface ManualGiftInput {
  readonly campaignId: string;
  readonly cents?: number;
  readonly method?: "cash" | "cheque" | "bank";
  /** When it was received, as ISO 8601. Now, when not given. */
  readonly at?: string;
  /** Sealed values, as the caller's own sealer makes them. */
  readonly donorName?: Uint8Array;
  readonly donorEmail?: Uint8Array;
  readonly emailBidx?: Uint8Array;
  readonly note?: Uint8Array;
  readonly anonymous?: boolean;
  readonly personId?: string;
  readonly receipt?: {
    readonly number: string;
    readonly status: "pending" | "held" | "sent" | "failed";
  };
  readonly deleted?: boolean;
}

export interface ManualGift {
  readonly donationId: string;
  readonly paymentId: string;
  readonly reference: string;
}

/**
 * A gift added by hand, as it lies in the ledger (ADR 0055). It takes the direct connection, so it
 * is for planting synthetic rows in a test.
 */
export async function plantManualGift(
  sql: Sql,
  scope: { readonly orgId: string; readonly communityId: string },
  input: ManualGiftInput,
): Promise<ManualGift> {
  const donationId = newId();
  const paymentId = newId();
  const reference = `man${newId().replaceAll("-", "")}`;
  const at = input.at ?? new Date().toISOString();
  const enteredBy = newId();
  await sql`
    insert into app.payments
      (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider, status,
       created_at, settled_at)
    values
      (${scope.orgId}, ${scope.communityId}, ${paymentId}, ${reference}, 'donation', ${donationId},
       ${input.cents ?? 5000}, 'manual', 'paid', ${at}::timestamptz, ${at}::timestamptz)
  `;
  await sql`
    insert into app.donations
      (org_id, community_id, id, campaign_id, payment_id, frequency, anonymous, donor_name,
       donor_email, donor_email_bidx, method, person_id, note, entered_by, entered_at, deleted_at,
       deleted_by)
    values
      (${scope.orgId}, ${scope.communityId}, ${donationId}, ${input.campaignId}, ${paymentId},
       'once', ${input.anonymous ?? false}, ${input.donorName ?? null},
       ${input.donorEmail ?? null}, ${input.emailBidx ?? null}, ${input.method ?? "cash"},
       ${input.personId ?? null}, ${input.note ?? null}, ${enteredBy}, now(),
       ${input.deleted === true ? at : null}::timestamptz,
       ${input.deleted === true ? enteredBy : null})
  `;
  if (input.receipt !== undefined) {
    await sql`
      insert into app.giving_receipts
        (org_id, community_id, id, payment_id, number, status, sent_at)
      values
        (${scope.orgId}, ${scope.communityId}, ${newId()}, ${paymentId}, ${input.receipt.number},
         ${input.receipt.status},
         ${input.receipt.status === "sent" ? at : null}::timestamptz)
    `;
  }
  return { donationId, paymentId, reference };
}
