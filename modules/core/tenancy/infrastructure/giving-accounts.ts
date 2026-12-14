import { isGivingAccountId } from "../domain/giving-input.js";
import { isUuid } from "../domain/community-input.js";
import { inTransaction, type PlatformDb } from "./community-writes.js";

export type GivingAccount = {
  providerAccountId: string;
  communityId: string;
  organisationId: string;
  stripeEmailsOffConfirmedAt: Date | null;
};

export type RegisterGivingAccountResult =
  | { ok: true }
  | {
      ok: false;
      error: "account_invalid" | "community_unknown" | "account_taken" | "community_has_account";
    };

// Writes the connected account to community mapping the Stripe Connect webhook reads before any
// row-level scope exists. Idempotent for the same pair; a different community for the same
// account, or a second account for the same community, is refused. This module is the only writer
// of platform.giving_accounts (AGENTS.md section 6).
export async function registerGivingAccount(
  db: PlatformDb,
  input: { providerAccountId: string; communityId: string; now: Date },
): Promise<RegisterGivingAccountResult> {
  if (!isGivingAccountId(input.providerAccountId)) {
    return { ok: false, error: "account_invalid" };
  }
  if (!isUuid(input.communityId)) {
    return { ok: false, error: "community_unknown" };
  }
  return inTransaction(db, async (tx): Promise<RegisterGivingAccountResult> => {
    const community = await tx`
      select 1 from platform.communities where id = ${input.communityId}::uuid
    `;
    if (community.length === 0) {
      return { ok: false, error: "community_unknown" };
    }
    // Either unique constraint (the account id, or one account per community) turns this into a
    // no-op, so two concurrent registrations cannot both write.
    const inserted = await tx`
      insert into platform.giving_accounts (provider_account_id, community_id, created_at)
      values (${input.providerAccountId}, ${input.communityId}::uuid, ${input.now})
      on conflict do nothing
      returning provider_account_id
    `;
    if (inserted.length > 0) {
      return { ok: true };
    }
    const existing = await tx<{ community_id: string }[]>`
      select community_id from platform.giving_accounts
      where provider_account_id = ${input.providerAccountId}
    `;
    if (existing.length > 0) {
      return existing[0]?.community_id === input.communityId
        ? { ok: true }
        : { ok: false, error: "account_taken" };
    }
    return { ok: false, error: "community_has_account" };
  });
}

// The community, and its organisation, that a connected account belongs to. Null when the account
// is unknown or is not a well-formed id, so a webhook for a stranger's account finds nothing.
export async function findGivingAccount(
  db: PlatformDb,
  providerAccountId: string,
): Promise<GivingAccount | null> {
  if (!isGivingAccountId(providerAccountId)) {
    return null;
  }
  const rows = await db<
    {
      provider_account_id: string;
      community_id: string;
      organisation_id: string;
      stripe_emails_off_confirmed_at: Date | null;
    }[]
  >`
    select a.provider_account_id, a.community_id, c.organisation_id, a.stripe_emails_off_confirmed_at
    from platform.giving_accounts a
    join platform.communities c on c.id = a.community_id
    where a.provider_account_id = ${providerAccountId}
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    providerAccountId: row.provider_account_id,
    communityId: row.community_id,
    organisationId: row.organisation_id,
    stripeEmailsOffConfirmedAt: row.stripe_emails_off_confirmed_at,
  };
}

export type RecordStripeEmailsOffResult =
  { ok: true; alreadyRecorded: boolean } | { ok: false; error: "no_account" | "operator_invalid" };

// An operator's record that Stripe's own donor emails are off for the community's account. The
// first record stands: a second call changes nothing and says so.
export async function recordStripeEmailsOff(
  db: PlatformDb,
  input: { communityId: string; operatorUserId: string; now: Date },
): Promise<RecordStripeEmailsOffResult> {
  if (!isUuid(input.operatorUserId)) {
    return { ok: false, error: "operator_invalid" };
  }
  if (!isUuid(input.communityId)) {
    return { ok: false, error: "no_account" };
  }
  return inTransaction(db, async (tx): Promise<RecordStripeEmailsOffResult> => {
    const updated = await tx`
      update platform.giving_accounts
      set stripe_emails_off_confirmed_at = ${input.now},
          stripe_emails_off_confirmed_by = ${input.operatorUserId}::uuid
      where community_id = ${input.communityId}::uuid and stripe_emails_off_confirmed_at is null
      returning provider_account_id
    `;
    if (updated.length > 0) {
      return { ok: true, alreadyRecorded: false };
    }
    const existing = await tx`
      select 1 from platform.giving_accounts where community_id = ${input.communityId}::uuid
    `;
    return existing.length > 0
      ? { ok: true, alreadyRecorded: true }
      : { ok: false, error: "no_account" };
  });
}

// The connected account a community holds, if any. Null when the community has none or the id is
// not a uuid. The checkout reads this to see whether the operator's Stripe-emails step is done.
export async function findGivingAccountByCommunity(
  db: PlatformDb,
  communityId: string,
): Promise<GivingAccount | null> {
  if (!isUuid(communityId)) {
    return null;
  }
  const rows = await db<
    {
      provider_account_id: string;
      community_id: string;
      organisation_id: string;
      stripe_emails_off_confirmed_at: Date | null;
    }[]
  >`
    select a.provider_account_id, a.community_id, c.organisation_id, a.stripe_emails_off_confirmed_at
    from platform.giving_accounts a
    join platform.communities c on c.id = a.community_id
    where a.community_id = ${communityId}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    providerAccountId: row.provider_account_id,
    communityId: row.community_id,
    organisationId: row.organisation_id,
    stripeEmailsOffConfirmedAt: row.stripe_emails_off_confirmed_at,
  };
}

// The community's name, for the account's public display name at the payment provider. Null when
// the id is not a uuid or no community has it.
export async function findGivingCommunityName(
  db: PlatformDb,
  communityId: string,
): Promise<string | null> {
  if (!isUuid(communityId)) {
    return null;
  }
  const rows = await db<{ name: string }[]>`
    select name from platform.communities where id = ${communityId}::uuid
  `;
  return rows[0]?.name ?? null;
}
