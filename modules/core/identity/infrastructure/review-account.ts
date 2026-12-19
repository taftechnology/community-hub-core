import type { KmsPort } from "@community-hub/crypto";
import type { Sql } from "postgres";

import { normaliseEmail } from "../domain/email.js";
import { IdentityError } from "../domain/error.js";
import type { OtpMail } from "../domain/otp-mail.js";
import { deriveIdentityEmailKeys, emailBlindIndex } from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { startMemberSignIn, type StartMemberSignInResult } from "./member-sign-in.js";

// The App Store review account (spec 2026-12-17-mobile-compat-router, "The App Store review
// account"). One row per mobile app binds an address to one demo community with a fixed code. The
// row holds the address's blind index and an HMAC of the code, never a clear value. A sign-in start
// for that address in that community stores the fixed hash and sends no email; the verify step,
// the tries and the lockout are the normal member sign-in's.

const APP_KEY = /^[a-z0-9-]{3,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^\d{6}$/;

function assertAppKey(appKey: string): void {
  if (!APP_KEY.test(appKey)) {
    throw new IdentityError("invalid_input");
  }
}

function assertCommunity(communityId: string): void {
  if (!UUID.test(communityId)) {
    throw new IdentityError("invalid_input");
  }
}

/** Makes or replaces the review account of an app and enables it. A code that is not six digits is refused. */
export async function setReviewAccount(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { appKey: string; communityId: string; email: string; code: string; now: Date },
): Promise<void> {
  assertAppKey(input.appKey);
  assertCommunity(input.communityId);
  if (!CODE.test(input.code)) {
    throw new IdentityError("invalid_input");
  }
  const email = normaliseEmail(input.email);
  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const emailBidx = await emailBlindIndex(bidx, email);
  const codeHash = await hmac(bidx, "identity.otp", new TextEncoder().encode(input.code));
  await sql`
    insert into identity.review_accounts (app_key, community_id, email_bidx, code_hash, enabled, updated_at)
    values (${input.appKey}, ${input.communityId}::uuid, ${emailBidx}, ${codeHash}, true, ${input.now.toISOString()}::timestamptz)
    on conflict (app_key) do update
    set community_id = excluded.community_id,
        email_bidx = excluded.email_bidx,
        code_hash = excluded.code_hash,
        enabled = true,
        updated_at = excluded.updated_at
  `;
}

/** Turns the review account of an app off. Returns whether a row was there. */
export async function disableReviewAccount(
  sql: Sql,
  input: { appKey: string; now: Date },
): Promise<boolean> {
  assertAppKey(input.appKey);
  const rows = await sql<{ app_key: string }[]>`
    update identity.review_accounts
    set enabled = false, updated_at = ${input.now.toISOString()}::timestamptz
    where app_key = ${input.appKey}
    returning app_key
  `;
  return rows.length > 0;
}

/**
 * The fixed code's hash when the address is the enabled review address of this app in this
 * community, and null in every other case: another community, another address, a disabled row, or
 * none. It matches by the address's blind index and the community id together.
 */
export async function isReviewAddress(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { appKey: string; communityId: string; email: string },
): Promise<Uint8Array | null> {
  assertAppKey(input.appKey);
  assertCommunity(input.communityId);
  let email: string;
  try {
    email = normaliseEmail(input.email);
  } catch (error) {
    if (error instanceof IdentityError && error.code === "invalid_email") {
      return null;
    }
    throw error;
  }
  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const emailBidx = await emailBlindIndex(bidx, email);
  const rows = await sql<{ code_hash: Uint8Array }[]>`
    select code_hash
    from identity.review_accounts
    where app_key = ${input.appKey}
      and community_id = ${input.communityId}::uuid
      and email_bidx = ${emailBidx}
      and enabled
  `;
  const row = rows[0];
  return row === undefined ? null : new Uint8Array(row.code_hash);
}

/**
 * The member sign-in start for the review address: it stores the fixed code's hash and never
 * returns a send. The tries, the hourly cap and the lockout are the same as for any address.
 */
export function startReviewSignIn(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: {
    email: string;
    communityId: string;
    siteTitle: string;
    now: Date;
    fixedCodeHash: Uint8Array;
  },
): Promise<StartMemberSignInResult> {
  const never: OtpMail = {
    send: () => Promise.reject(new Error("the review account sends no email")),
  };
  return startMemberSignIn(sql, kms, keyArn, never, {
    email: input.email,
    communityId: input.communityId,
    eligible: true,
    siteTitle: input.siteTitle,
    now: input.now,
    fixedCodeHash: input.fixedCodeHash,
  });
}
