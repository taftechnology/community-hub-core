import type { Sql, TransactionSql } from "postgres";

// One open Checkout Session per organisation. The slot is the pair of columns
// `checkout_session_id` and `checkout_session_expires_at` on `platform.billing_accounts`.
// Every time here is the database's clock, so two API tasks never disagree about it.

const PENDING_PREFIX = "pending:";

export interface CheckoutSlotClaim {
  // When the session about to be created must expire (the database's now() plus 35 minutes,
  // to the second, because Stripe takes whole seconds).
  readonly sessionExpiresAt: Date;
  // What the claim took over, read in the same statement as the claim: the session ID (or an
  // earlier `pending:` claim) the slot held and its expiry. Null when the slot was empty.
  readonly replaced: { readonly sessionId: string; readonly expiresAt: Date } | null;
}

export function pendingClaimId(requestId: string): string {
  return `${PENDING_PREFIX}${requestId}`;
}

export function isPendingClaim(sessionId: string): boolean {
  return sessionId.startsWith(PENDING_PREFIX);
}

/**
 * Takes the slot for `requestId`, or returns null when another request holds it, or when the client
 * does not pay by card (they may have moved to invoice since the caller read the account). A `pending:`
 * claim lasts as long as the session it may create: its expiry is that session's expiry (35
 * minutes), so the slot stays held for exactly the window in which a session made under it can
 * be paid, even if the request times out or the process dies before the session is stored. A
 * slot whose expiry has passed is free to take, whatever it still holds.
 */
export async function claimCheckoutSlot(
  sql: Sql | TransactionSql,
  organisationId: string,
  requestId: string,
): Promise<CheckoutSlotClaim | null> {
  // The CTE locks the row and reads what it held in the same statement as the update, so a slot
  // that lapses, or is taken, between a separate read and this claim cannot be missed.
  const rows = await sql<
    {
      session_expires_at: Date;
      replaced_id: string | null;
      replaced_expires_at: Date | null;
    }[]
  >`
    with prev as (
      select checkout_session_id, checkout_session_expires_at
      from platform.billing_accounts
      where organisation_id = ${organisationId}::uuid
      for update
    )
    update platform.billing_accounts as b
    set checkout_session_id = ${pendingClaimId(requestId)},
        checkout_session_expires_at = date_trunc('second', now() + interval '35 minutes')
    from prev
    where b.organisation_id = ${organisationId}::uuid
      and b.mode = 'self_serve'
      and (b.checkout_session_expires_at is null or b.checkout_session_expires_at < now())
    returning b.checkout_session_expires_at as session_expires_at,
              prev.checkout_session_id as replaced_id,
              prev.checkout_session_expires_at as replaced_expires_at
  `;
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    sessionExpiresAt: row.session_expires_at,
    replaced:
      row.replaced_id !== null && row.replaced_expires_at !== null
        ? { sessionId: row.replaced_id, expiresAt: row.replaced_expires_at }
        : null,
  };
}

/** The ID the slot holds now (a session ID or a `pending:` claim), or null when it is empty. */
export async function readHeldSession(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<string | null> {
  const rows = await sql<{ checkout_session_id: string | null }[]>`
    select checkout_session_id
    from platform.billing_accounts
    where organisation_id = ${organisationId}::uuid
  `;
  return rows[0]?.checkout_session_id ?? null;
}

/** Empties the slot only if it still holds `heldId`. True when it did. */
export async function clearCheckoutSlot(
  sql: Sql | TransactionSql,
  organisationId: string,
  heldId: string,
): Promise<boolean> {
  const rows = await sql<{ organisation_id: string }[]>`
    update platform.billing_accounts
    set checkout_session_id = null, checkout_session_expires_at = null
    where organisation_id = ${organisationId}::uuid
      and checkout_session_id = ${heldId}
    returning organisation_id
  `;
  return rows.length > 0;
}

/** Gives up this request's own claim (a no-op once the claim was replaced or stored over). */
export async function releasePendingClaim(
  sql: Sql | TransactionSql,
  organisationId: string,
  requestId: string,
): Promise<boolean> {
  return clearCheckoutSlot(sql, organisationId, pendingClaimId(requestId));
}

/**
 * Puts back what this request's claim replaced (the session and its old expiry), but only while
 * the claim is still ours. The old expiry has passed, so the next claim takes the slot over and
 * checks that session again, rather than finding an empty slot and making a second session.
 */
export async function restoreCheckoutSlot(
  sql: Sql | TransactionSql,
  organisationId: string,
  requestId: string,
  sessionId: string,
  expiresAt: Date,
): Promise<boolean> {
  const rows = await sql<{ organisation_id: string }[]>`
    update platform.billing_accounts
    set checkout_session_id = ${sessionId},
        checkout_session_expires_at = ${expiresAt}
    where organisation_id = ${organisationId}::uuid
      and checkout_session_id = ${pendingClaimId(requestId)}
    returning organisation_id
  `;
  return rows.length > 0;
}

/** Replaces this request's claim with the real session. False when the claim is no longer ours. */
export async function storeCheckoutSession(
  sql: Sql | TransactionSql,
  organisationId: string,
  requestId: string,
  sessionId: string,
  expiresAt: Date,
): Promise<boolean> {
  const rows = await sql<{ organisation_id: string }[]>`
    update platform.billing_accounts
    set checkout_session_id = ${sessionId},
        checkout_session_expires_at = ${expiresAt}
    where organisation_id = ${organisationId}::uuid
      and checkout_session_id = ${pendingClaimId(requestId)}
    returning organisation_id
  `;
  return rows.length > 0;
}

export async function setupFeePaid(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<boolean> {
  const rows = await sql<{ setup_fee_paid_at: Date | null }[]>`
    select setup_fee_paid_at
    from platform.billing_accounts
    where organisation_id = ${organisationId}::uuid
  `;
  return rows[0]?.setup_fee_paid_at != null;
}
