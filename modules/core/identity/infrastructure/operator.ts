import type { KmsPort } from "@community-hub/crypto";
import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

import { eightDigitsFrom } from "../domain/digits.js";
import { normaliseEmail } from "../domain/email.js";
import { newEnrolmentCode, normaliseEnrolmentCode } from "../domain/enrolment-code.js";
import { IdentityError } from "../domain/error.js";
import type { OperatorEnrolmentMail } from "../domain/operator-enrolment-mail.js";
import type { OtpMail } from "../domain/otp-mail.js";
import { isPlatformRoleKey, type PlatformRoleKey } from "../domain/platform-roles.js";
import {
  deriveIdentityEmailKeys,
  emailBlindIndex,
  findOrCreateUserByEmail,
  findUserByEmail,
} from "./email-lookup.js";
import { CODES_PER_HOUR, HOUR_MS, TEN_MINUTES_MS } from "./email-otp.js";
import { hmac } from "./hmac.js";
import { readUserEmails } from "./user-emails.js";
import {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  finishPasskeyRegistration,
  verifyPasskeyAssertion,
  type PasskeyAuthenticationOptions,
  type PasskeyRegistrationOptions,
} from "./passkey.js";
import {
  createSessionInTransaction,
  readSessionWithKind,
  refreshSession,
  sessionAccessHash,
  type SessionTokens,
} from "./session.js";

const ENROLMENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeRequestId(requestId?: string | null): string | null {
  if (requestId && UUID_REGEX.test(requestId)) {
    return requestId;
  }
  return null;
}

export type OperatorAction =
  | "granted"
  | "revoked"
  | "recovery_regrant"
  | "enrolment_started"
  | "passkey_registered"
  | "activated"
  | "signed_in"
  | "sign_in_refused"
  | "signed_out"
  | "second_factor_reset"
  | "setup_code_issue"
  | "enrolment_link_sent"
  | PlatformOperatorAction;

/**
 * The actions an operator takes on platform records (organisations, communities, types, billing).
 * Only these can be written through recordPlatformOperatorEvent.
 */
export type PlatformOperatorAction =
  | "community_create"
  | "organisation_update"
  | "community_update"
  | "community_type_create"
  | "community_suspend"
  | "community_unsuspend"
  | "billing_reconcile"
  | "price_tag"
  | "price_create"
  | "price_change"
  | "price_sync"
  | "tax_settings_change"
  | "tax_rate_apply"
  | "setup_fee_mark_paid"
  | "billing_to_card"
  | "billing_to_invoice"
  | "support_request_open"
  | "support_request_answer"
  | "support_request_close"
  | "support_text_remove"
  | "giving_receipt_default_update"
  | "giving_stripe_emails_off"
  | "entitlements_plan_set"
  | "entitlements_add_on_add"
  | "entitlements_add_on_remove"
  | "entitlements_exception_grant"
  | "entitlements_exception_revoke"
  | "entitlements_allocation_add"
  | "entitlements_allocation_remove"
  | "entitlements_allocate_all"
  | "admin_session_started"
  | "admin_session_ended"
  | "special_price_set"
  | "special_price_cancel"
  | "special_price_end"
  | "setup_fee_override"
  | "price_move"
  | "price_move_cancel"
  | "price_move_run"
  | "app_create"
  | "app_update"
  | "app_listing_set"
  | "website_template_upload"
  | "website_template_update"
  | "website_template_delete";

// These lists mirror the operator_events_target_organisation, operator_events_target_community and operator_events_ticket checks (migrations 0031, 0034, 0038, 0041, 0043, 0046, 0050, 0079 and 0082).
const PLATFORM_ACTIONS: ReadonlySet<string> = new Set<PlatformOperatorAction>([
  "community_create",
  "organisation_update",
  "community_update",
  "community_type_create",
  "community_suspend",
  "community_unsuspend",
  "billing_reconcile",
  "price_tag",
  "price_create",
  "price_change",
  "price_sync",
  "tax_settings_change",
  "tax_rate_apply",
  "setup_fee_mark_paid",
  "billing_to_card",
  "billing_to_invoice",
  "support_request_open",
  "support_request_answer",
  "support_request_close",
  "support_text_remove",
  "giving_receipt_default_update",
  "giving_stripe_emails_off",
  "entitlements_plan_set",
  "entitlements_add_on_add",
  "entitlements_add_on_remove",
  "entitlements_exception_grant",
  "entitlements_exception_revoke",
  "entitlements_allocation_add",
  "entitlements_allocation_remove",
  "entitlements_allocate_all",
  "admin_session_started",
  "admin_session_ended",
  "special_price_set",
  "special_price_cancel",
  "special_price_end",
  "setup_fee_override",
  "price_move",
  "price_move_cancel",
  "price_move_run",
  "app_create",
  "app_update",
  "app_listing_set",
  "website_template_upload",
  "website_template_update",
  "website_template_delete",
]);
const ORGANISATION_TARGET_ACTIONS: ReadonlySet<string> = new Set<PlatformOperatorAction>([
  "community_create",
  "organisation_update",
  "community_update",
  "community_suspend",
  "community_unsuspend",
  "billing_reconcile",
  "tax_rate_apply",
  "setup_fee_mark_paid",
  "billing_to_card",
  "billing_to_invoice",
  "support_request_open",
  "support_request_answer",
  "support_request_close",
  "support_text_remove",
  "giving_stripe_emails_off",
  "entitlements_plan_set",
  "entitlements_add_on_add",
  "entitlements_add_on_remove",
  "entitlements_exception_grant",
  "entitlements_exception_revoke",
  "entitlements_allocation_add",
  "entitlements_allocation_remove",
  "entitlements_allocate_all",
  "admin_session_started",
  "admin_session_ended",
  "special_price_set",
  "special_price_cancel",
  "special_price_end",
  "setup_fee_override",
  "price_move",
  "price_move_cancel",
]);
const COMMUNITY_TARGET_ACTIONS: ReadonlySet<string> = new Set<PlatformOperatorAction>([
  "community_create",
  "community_update",
  "community_suspend",
  "community_unsuspend",
  "support_request_open",
  "support_request_answer",
  "support_request_close",
  "support_text_remove",
  "giving_stripe_emails_off",
  "entitlements_allocation_add",
  "entitlements_allocation_remove",
  "admin_session_started",
  "admin_session_ended",
  "app_listing_set",
]);
// The actions that name an app (the operator_events_target_app check, migration 0050).
const APP_TARGET_ACTIONS: ReadonlySet<string> = new Set<PlatformOperatorAction>([
  "app_create",
  "app_update",
  "app_listing_set",
]);
const PLATFORM_TICKET_ACTIONS: ReadonlySet<string> = new Set<PlatformOperatorAction>([
  "community_create",
  "community_suspend",
  "community_unsuspend",
  "billing_reconcile",
  "price_tag",
  "price_create",
  "price_change",
  "price_sync",
  "tax_settings_change",
  "tax_rate_apply",
  "setup_fee_mark_paid",
  "billing_to_card",
  "billing_to_invoice",
  "support_request_open",
  "support_request_answer",
  "support_request_close",
  "support_text_remove",
  "giving_receipt_default_update",
  "giving_stripe_emails_off",
  "entitlements_plan_set",
  "entitlements_add_on_add",
  "entitlements_add_on_remove",
  "entitlements_exception_grant",
  "entitlements_exception_revoke",
  "entitlements_allocation_add",
  "entitlements_allocation_remove",
  "entitlements_allocate_all",
  "admin_session_started",
  "special_price_set",
  "special_price_cancel",
  "special_price_end",
  "setup_fee_override",
  "price_move",
  "price_move_cancel",
  "price_move_run",
  "app_create",
  "app_update",
  "app_listing_set",
  "website_template_update",
]);
const TICKET_REGEX = /^[A-Za-z0-9-]{3,32}$/;
// The actions that name one plan, add-on or entitlement key in subject_key (the operator_events_subject_key check).
const SUBJECT_KEY_ACTIONS: ReadonlySet<string> = new Set<PlatformOperatorAction>([
  "entitlements_plan_set",
  "entitlements_add_on_add",
  "entitlements_add_on_remove",
  "entitlements_exception_grant",
  "entitlements_exception_revoke",
  "entitlements_allocation_add",
  "entitlements_allocation_remove",
  "admin_session_ended",
]);
const SUBJECT_KEY_REGEX = /^(?:[a-z][a-z0-9_]{1,31}|[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+)$/;

/**
 * Internal to identity; exported only so identity's own tests can take the real lock and write events; never re-export from public/.
 * The key is the canonical (lower-case) text of the uuid, so any spelling of an id takes the same lock.
 */
export async function lockOperatorUser(tx: TransactionSql, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended('operator:' || ${userId}::uuid::text, 0))`;
}

/**
 * The roster lock serialises every operator grant, revoke and recover (console and one-off), so the
 * last-holder rule (ADR 0028 D5) and the actor's own grants are read on a settled roster. It is always taken
 * first in a transaction, before any per-user lock, so there is no lock cycle.
 * Internal to identity; exported only so identity's own tests can take the real lock; never re-export from public/.
 */
export async function lockOperatorRoster(tx: TransactionSql): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended('operator:roster', 0))`;
}

/**
 * Internal to identity; exported only so identity's own tests can take the real lock and write events; never re-export from public/.
 */
export async function appendOperatorEvent(
  tx: TransactionSql,
  input: {
    userId: string;
    action: OperatorAction;
    roleKey?: PlatformRoleKey | null | undefined;
    requestId?: string | null | undefined;
    actorUserId?: string | null | undefined;
    targetUserId?: string | null | undefined;
    ticketReference?: string | null | undefined;
    targetOrganisationId?: string | null | undefined;
    targetCommunityId?: string | null | undefined;
    targetAppId?: string | null | undefined;
    subjectKey?: string | null | undefined;
    now: Date;
  },
): Promise<string> {
  const eventId = newId();
  const requestId = sanitizeRequestId(input.requestId);
  const roleKey =
    input.action === "granted" || input.action === "revoked" || input.action === "activated"
      ? (input.roleKey ?? null)
      : null;
  const actorUserId = input.actorUserId ?? null;
  const targetUserId = input.targetUserId ?? null;
  const ticketReference = input.ticketReference ?? null;
  const targetOrganisationId = input.targetOrganisationId ?? null;
  const targetCommunityId = input.targetCommunityId ?? null;
  const targetAppId = input.targetAppId ?? null;
  const subjectKey = input.subjectKey ?? null;

  await tx`
    insert into identity.operator_events (
      id, user_id, actor_user_id, action, role_key, request_id, target_user_id, ticket_reference,
      target_organisation_id, target_community_id, target_app_id, subject_key, occurred_at
    ) values (
      ${eventId}, ${input.userId}, ${actorUserId}, ${input.action}, ${roleKey}, ${requestId}, ${targetUserId}, ${ticketReference},
      ${targetOrganisationId}, ${targetCommunityId}, ${targetAppId}, ${subjectKey}, ${input.now}
    )
  `;
  return eventId;
}

export type RecordPlatformOperatorEventInput = {
  operatorUserId: string;
  action: PlatformOperatorAction;
  targetOrganisationId?: string | undefined;
  targetCommunityId?: string | undefined;
  /** The app an App Registry action acts on (app_create, app_update, app_listing_set). */
  targetAppId?: string | undefined;
  ticketReference?: string | undefined;
  /** One plan, add-on or entitlement key, on the entitlements_* actions that name one. Never a list. */
  subjectKey?: string | undefined;
  requestId?: string | undefined;
  now: Date;
};

/**
 * Writes one operator event for an action on platform records, in its own identity transaction. Returns the event id.
 * Only the platform actions are accepted; any other action, or a target or ticket that does not match the action, throws IdentityError("invalid_input") before a write.
 * The row holds IDs and the ticket only: never a name, slug or address.
 */
export async function recordPlatformOperatorEvent(
  sql: Sql,
  input: RecordPlatformOperatorEventInput,
): Promise<string> {
  const action: string = input.action;
  if (!PLATFORM_ACTIONS.has(action)) {
    throw new IdentityError("invalid_input");
  }
  const wantsOrganisation = ORGANISATION_TARGET_ACTIONS.has(action);
  const wantsCommunity = COMMUNITY_TARGET_ACTIONS.has(action);
  const wantsApp = APP_TARGET_ACTIONS.has(action);
  const wantsTicket = PLATFORM_TICKET_ACTIONS.has(action);
  const targetOrganisationId = input.targetOrganisationId ?? null;
  const targetCommunityId = input.targetCommunityId ?? null;
  const targetAppId = input.targetAppId ?? null;
  const ticketReference = input.ticketReference ?? null;
  const subjectKey = input.subjectKey ?? null;

  if (
    !UUID_REGEX.test(input.operatorUserId) ||
    (subjectKey !== null) !== SUBJECT_KEY_ACTIONS.has(action) ||
    (subjectKey !== null && (subjectKey.length > 64 || !SUBJECT_KEY_REGEX.test(subjectKey))) ||
    (targetOrganisationId !== null) !== wantsOrganisation ||
    (targetCommunityId !== null) !== wantsCommunity ||
    (targetAppId !== null) !== wantsApp ||
    (ticketReference !== null) !== wantsTicket ||
    (targetOrganisationId !== null && !UUID_REGEX.test(targetOrganisationId)) ||
    (targetCommunityId !== null && !UUID_REGEX.test(targetCommunityId)) ||
    (targetAppId !== null && !UUID_REGEX.test(targetAppId)) ||
    (ticketReference !== null && !TICKET_REGEX.test(ticketReference))
  ) {
    throw new IdentityError("invalid_input");
  }

  return sql.begin((tx) =>
    appendOperatorEvent(tx, {
      userId: input.operatorUserId,
      action: input.action,
      targetOrganisationId,
      targetCommunityId,
      targetAppId,
      ticketReference,
      subjectKey,
      requestId: input.requestId,
      now: input.now,
    }),
  );
}

function validateGrantInput(
  roleKeys: readonly string[],
  enrolmentCode: string,
): { validatedRoles: PlatformRoleKey[]; normalisedCode: string } {
  if (roleKeys.length === 0) {
    throw new IdentityError("invalid_grant");
  }
  const seen = new Set<string>();
  const validatedRoles: PlatformRoleKey[] = [];
  for (const r of roleKeys) {
    if (seen.has(r) || !isPlatformRoleKey(r)) {
      throw new IdentityError("invalid_grant");
    }
    seen.add(r);
    validatedRoles.push(r);
  }
  const normalisedCode = normaliseEnrolmentCode(enrolmentCode);
  if (normalisedCode === null) {
    throw new IdentityError("invalid_grant");
  }
  return { validatedRoles, normalisedCode };
}

async function grantInTransaction(
  tx: TransactionSql,
  input: {
    userId: string;
    roleKeys: readonly PlatformRoleKey[];
    codeHash: Uint8Array;
    opsRpId: string;
    now: Date;
    requestId?: string | undefined;
    actorUserId?: string | undefined;
    ticketReference?: string | undefined;
  },
): Promise<{ grantIds: string[] }> {
  const [user] = await tx<{ id: string }[]>`
    select id from identity.users where id = ${input.userId}
  `;
  if (!user) {
    throw new IdentityError("invalid_grant");
  }

  const expiredGrants = await tx<{ id: string; role_key: PlatformRoleKey }[]>`
    update identity.operator_grants
    set revoked_at = ${input.now}
    where user_id = ${input.userId}
      and revoked_at is null
      and activated_at is null
      and enrolment_expires_at <= ${input.now}
    returning id, role_key
  `;
  for (const grant of expiredGrants) {
    await appendOperatorEvent(tx, {
      userId: input.userId,
      action: "revoked",
      roleKey: grant.role_key,
      requestId: input.requestId,
      now: input.now,
    });
  }

  const [activeCount] = await tx<{ count: string }[]>`
    select count(*)::text as count
    from identity.operator_grants
    where user_id = ${input.userId}
      and revoked_at is null
      and activated_at is not null
  `;
  if (Number(activeCount?.count ?? 0) === 0) {
    await tx`
      delete from identity.passkey_credentials
      where user_id = ${input.userId}
        and rp_id = ${input.opsRpId}
    `;
  }

  const [conflict] = await tx<{ role_key: string }[]>`
    select role_key
    from identity.operator_grants
    where user_id = ${input.userId}
      and revoked_at is null
      and role_key = any(${tx.array([...input.roleKeys])})
    limit 1
  `;
  if (conflict !== undefined) {
    throw new IdentityError("invalid_grant");
  }

  const expiresAt = new Date(input.now.getTime() + ENROLMENT_WINDOW_MS);
  const grantIds: string[] = [];
  for (const roleKey of input.roleKeys) {
    const grantId = newId();
    await tx`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at
      ) values (
        ${grantId}, ${input.userId}, ${roleKey}, ${input.codeHash}, ${input.now}, ${expiresAt}
      )
    `;
    await appendOperatorEvent(tx, {
      userId: input.userId,
      action: "granted",
      roleKey,
      requestId: input.requestId,
      actorUserId: input.actorUserId,
      ticketReference: input.ticketReference,
      now: input.now,
    });
    grantIds.push(grantId);
  }

  return { grantIds };
}

/**
 * Internal to identity; exported only so identity's own tests can revoke inside a held lock; never re-export from public/.
 */
export async function revokeInTransaction(
  tx: TransactionSql,
  input: {
    userId: string;
    opsRpId: string;
    now: Date;
    requestId?: string | undefined;
    actorUserId?: string | undefined;
    ticketReference?: string | undefined;
  },
): Promise<void> {
  const revokedGrants = await tx<{ id: string; role_key: PlatformRoleKey }[]>`
    update identity.operator_grants
    set revoked_at = ${input.now}
    where user_id = ${input.userId}
      and revoked_at is null
    returning id, role_key
  `;
  for (const grant of revokedGrants) {
    await appendOperatorEvent(tx, {
      userId: input.userId,
      action: "revoked",
      roleKey: grant.role_key,
      requestId: input.requestId,
      actorUserId: input.actorUserId,
      ticketReference: input.ticketReference,
      now: input.now,
    });
  }

  await tx`
    update identity.sessions
    set revoked_at = ${input.now}
    where user_id = ${input.userId}
      and revoked_at is null
      and kind in ('operator', 'enrolment')
  `;

  await tx`
    delete from identity.passkey_credentials
    where user_id = ${input.userId}
      and rp_id = ${input.opsRpId}
  `;
}

export type GrantOperatorInput = {
  userId: string;
  roleKeys: readonly string[];
  enrolmentCode: string;
  opsRpId: string;
  now: Date;
  requestId?: string | undefined;
};

export type RevokeOperatorInput = {
  userId: string;
  opsRpId: string;
  now: Date;
  requestId?: string | undefined;
};

export type RecoverOperatorInput = {
  userId: string;
  roleKeys: readonly string[];
  enrolmentCode: string;
  opsRpId: string;
  now: Date;
  requestId?: string | undefined;
};

export async function grantOperator(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: GrantOperatorInput,
): Promise<{ grantIds: string[] }> {
  const { validatedRoles, normalisedCode } = validateGrantInput(
    input.roleKeys,
    input.enrolmentCode,
  );
  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const codeHash = await hmac(
    bidx,
    "identity.operator_enrolment_code",
    new TextEncoder().encode(normalisedCode),
  );
  return sql.begin(async (tx) => {
    await lockOperatorRoster(tx);
    await lockOperatorUser(tx, input.userId);
    return grantInTransaction(tx, {
      userId: input.userId,
      roleKeys: validatedRoles,
      codeHash,
      opsRpId: input.opsRpId,
      now: input.now,
      requestId: input.requestId,
    });
  });
}

export async function revokeOperator(sql: Sql, input: RevokeOperatorInput): Promise<void> {
  await sql.begin(async (tx) => {
    await lockOperatorRoster(tx);
    await lockOperatorUser(tx, input.userId);
    await revokeInTransaction(tx, input);
  });
}

export async function recoverOperator(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: RecoverOperatorInput,
): Promise<{ grantIds: string[] }> {
  const { validatedRoles, normalisedCode } = validateGrantInput(
    input.roleKeys,
    input.enrolmentCode,
  );
  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const codeHash = await hmac(
    bidx,
    "identity.operator_enrolment_code",
    new TextEncoder().encode(normalisedCode),
  );
  return sql.begin(async (tx) => {
    await lockOperatorRoster(tx);
    await lockOperatorUser(tx, input.userId);
    await revokeInTransaction(tx, {
      userId: input.userId,
      opsRpId: input.opsRpId,
      now: input.now,
      requestId: input.requestId,
    });
    await appendOperatorEvent(tx, {
      userId: input.userId,
      action: "recovery_regrant",
      requestId: input.requestId,
      now: input.now,
    });
    return grantInTransaction(tx, {
      userId: input.userId,
      roleKeys: validatedRoles,
      codeHash,
      opsRpId: input.opsRpId,
      now: input.now,
      requestId: input.requestId,
    });
  });
}

/**
 * A new 160-bit enrolment code from the platform's cryptographic random source.
 * Internal to identity; exported only so identity's own tests can check the call site; never re-export from public/.
 */
export function newOperatorEnrolmentCode(): string {
  return newEnrolmentCode((bytes) => {
    crypto.getRandomValues(bytes);
  });
}

const ROSTER_ROLES_D5: readonly PlatformRoleKey[] = ["platform_security", "platform_admin"];

export type GrantOperatorAsInput = {
  actorUserId: string;
  email: string;
  roleKeys: readonly string[];
  ticketReference: string;
  opsRpId: string;
  now: Date;
  requestId?: string | undefined;
};

export type RevokeOperatorAsInput = {
  actorUserId: string;
  targetUserId: string;
  ticketReference: string;
  opsRpId: string;
  now: Date;
  requestId?: string | undefined;
};

export type RecoverOperatorAsInput = {
  actorUserId: string;
  targetUserId: string;
  roleKeys: readonly string[];
  ticketReference: string;
  opsRpId: string;
  now: Date;
  requestId?: string | undefined;
};

export type OperatorEnrolmentIssued = {
  userId: string;
  enrolmentCode: string;
  enrolmentExpiresAt: Date;
};

function assertConsoleInput(actorUserId: string, ticketReference: string): void {
  if (!UUID_REGEX.test(actorUserId) || !TICKET_REGEX.test(ticketReference)) {
    throw new IdentityError("invalid_input");
  }
}

async function readActiveRoles(
  q: Sql | TransactionSql,
  userId: string,
): Promise<Set<PlatformRoleKey>> {
  const rows = await q<{ role_key: string }[]>`
    select role_key
    from identity.operator_grants
    where user_id = ${userId}
      and revoked_at is null
      and activated_at is not null
  `;
  const roles = new Set<PlatformRoleKey>();
  for (const row of rows) {
    if (isPlatformRoleKey(row.role_key)) {
      roles.add(row.role_key);
    }
  }
  return roles;
}

type LiveGrant = { roleKey: PlatformRoleKey; active: boolean; pendingOpen: boolean };

async function readLiveGrants(
  q: Sql | TransactionSql,
  userId: string,
  now: Date,
): Promise<LiveGrant[]> {
  const rows = await q<{ role_key: string; active: boolean; pending_open: boolean }[]>`
    select
      role_key,
      activated_at is not null as active,
      (activated_at is null and enrolment_expires_at > ${now}) as pending_open
    from identity.operator_grants
    where user_id = ${userId}
      and revoked_at is null
  `;
  const grants: LiveGrant[] = [];
  for (const row of rows) {
    if (isPlatformRoleKey(row.role_key)) {
      grants.push({ roleKey: row.role_key, active: row.active, pendingOpen: row.pending_open });
    }
  }
  return grants;
}

// Only platform_admin and platform_security manage the roster; platform_support does not.
function assertCanManage(actorRoles: ReadonlySet<PlatformRoleKey>): void {
  if (!actorRoles.has("platform_admin") && !actorRoles.has("platform_security")) {
    throw new IdentityError("forbidden");
  }
}

// D1: anything that involves platform_security needs an actor who holds it.
function assertD1(actorRoles: ReadonlySet<PlatformRoleKey>, involvesSecurity: boolean): void {
  if (involvesSecurity && !actorRoles.has("platform_security")) {
    throw new IdentityError("forbidden");
  }
}

// D5: the target is about to lose every active role, so no role may be left without an active holder.
async function assertNotLastHolder(
  tx: TransactionSql,
  targetUserId: string,
  targetGrants: readonly LiveGrant[],
): Promise<void> {
  for (const role of ROSTER_ROLES_D5) {
    if (!targetGrants.some((g) => g.active && g.roleKey === role)) {
      continue;
    }
    const [others] = await tx<{ count: string }[]>`
      select count(*)::text as count
      from identity.operator_grants
      where role_key = ${role}
        and revoked_at is null
        and activated_at is not null
        and user_id <> ${targetUserId}
    `;
    if (Number(others?.count ?? 0) === 0) {
      throw new IdentityError("last_holder");
    }
  }
}

async function enrolmentCodeHash(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  normalisedCode: string,
): Promise<Uint8Array> {
  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  return hmac(bidx, "identity.operator_enrolment_code", new TextEncoder().encode(normalisedCode));
}

/**
 * Console grant (ADR 0028). The code is returned to the caller and never logged or stored in clear.
 * Inside one transaction: roster lock, the actor's active grants, the target's per-user lock, the target's live grants.
 */
export async function grantOperatorAs(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  rawInput: GrantOperatorAsInput,
): Promise<OperatorEnrolmentIssued> {
  assertConsoleInput(rawInput.actorUserId, rawInput.ticketReference);
  // The contract's uuid pattern is case-insensitive, so ids are compared in one case.
  const input = { ...rawInput, actorUserId: rawInput.actorUserId.toLowerCase() };
  const enrolmentCode = newOperatorEnrolmentCode();
  const { validatedRoles, normalisedCode } = validateGrantInput(input.roleKeys, enrolmentCode);
  const requestsSecurity = validatedRoles.includes("platform_security");

  // Early refusals read nothing that creates a row, so a refused grant creates no user.
  const existing = await findUserByEmail(sql, kms, keyArn, { email: input.email });
  if (existing?.userId === input.actorUserId) {
    throw new IdentityError("self");
  }
  const earlyRoles = await readActiveRoles(sql, input.actorUserId);
  assertCanManage(earlyRoles);
  assertD1(earlyRoles, requestsSecurity);

  const targetUserId =
    existing?.userId ??
    (await findOrCreateUserByEmail(sql, kms, keyArn, { email: input.email, now: input.now }))
      .userId;
  const codeHash = await enrolmentCodeHash(sql, kms, keyArn, normalisedCode);

  await sql.begin(async (tx) => {
    await lockOperatorRoster(tx);
    const actorRoles = await readActiveRoles(tx, input.actorUserId);
    assertCanManage(actorRoles);
    if (targetUserId === input.actorUserId) {
      throw new IdentityError("self");
    }
    await lockOperatorUser(tx, targetUserId);
    const live = await readLiveGrants(tx, targetUserId, input.now);
    assertD1(actorRoles, requestsSecurity || live.some((g) => g.roleKey === "platform_security"));
    // A pending grant whose window has closed does not count: grantInTransaction revokes it first.
    const heldRole = live.some(
      (g) => validatedRoles.includes(g.roleKey) && (g.active || g.pendingOpen),
    );
    if (heldRole) {
      throw new IdentityError("already_operator");
    }
    if (live.some((g) => g.pendingOpen)) {
      throw new IdentityError("enrolment_open");
    }
    await grantInTransaction(tx, {
      userId: targetUserId,
      roleKeys: validatedRoles,
      codeHash,
      opsRpId: input.opsRpId,
      now: input.now,
      requestId: input.requestId,
      actorUserId: input.actorUserId,
      ticketReference: input.ticketReference,
    });
  });

  return {
    userId: targetUserId,
    enrolmentCode: normalisedCode,
    enrolmentExpiresAt: new Date(input.now.getTime() + ENROLMENT_WINDOW_MS),
  };
}

/** Console revoke (ADR 0028). Ends the target's operator and enrolment sessions and deletes their ops passkeys. */
export async function revokeOperatorAs(sql: Sql, rawInput: RevokeOperatorAsInput): Promise<void> {
  assertConsoleInput(rawInput.actorUserId, rawInput.ticketReference);
  if (!UUID_REGEX.test(rawInput.targetUserId)) {
    throw new IdentityError("invalid_input");
  }
  // The contract's uuid pattern is case-insensitive, so ids are compared in one case.
  const input = {
    ...rawInput,
    actorUserId: rawInput.actorUserId.toLowerCase(),
    targetUserId: rawInput.targetUserId.toLowerCase(),
  };
  await sql.begin(async (tx) => {
    await lockOperatorRoster(tx);
    const actorRoles = await readActiveRoles(tx, input.actorUserId);
    assertCanManage(actorRoles);
    if (input.targetUserId === input.actorUserId) {
      throw new IdentityError("self");
    }
    await lockOperatorUser(tx, input.targetUserId);
    const live = await readLiveGrants(tx, input.targetUserId, input.now);
    if (live.length === 0) {
      throw new IdentityError("not_operator");
    }
    assertD1(
      actorRoles,
      live.some((g) => g.roleKey === "platform_security"),
    );
    await assertNotLastHolder(tx, input.targetUserId, live);
    await revokeInTransaction(tx, {
      userId: input.targetUserId,
      opsRpId: input.opsRpId,
      now: input.now,
      requestId: input.requestId,
      actorUserId: input.actorUserId,
      ticketReference: input.ticketReference,
    });
  });
}

export type ChangeOperatorRolesAsInput = {
  actorUserId: string;
  targetUserId: string;
  /** The roles the operator should hold afterwards. */
  roleKeys: readonly string[];
  ticketReference: string;
  now: Date;
  requestId?: string | undefined;
};

/**
 * Console change of an enrolled operator's roles (ADR 0037). Roster lock, then the target's lock.
 * An added role is an active grant row with no usable code; a removed role has its own grant revoked
 * and nothing else: the operator's other grants, sessions and passkeys stay. Roles are read again on
 * every request, so the change applies on their next one.
 */
export async function changeOperatorRolesAs(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  rawInput: ChangeOperatorRolesAsInput,
): Promise<void> {
  assertConsoleInput(rawInput.actorUserId, rawInput.ticketReference);
  if (!UUID_REGEX.test(rawInput.targetUserId)) {
    throw new IdentityError("invalid_input");
  }
  const input = {
    ...rawInput,
    actorUserId: rawInput.actorUserId.toLowerCase(),
    targetUserId: rawInput.targetUserId.toLowerCase(),
  };
  const desired = new Set<PlatformRoleKey>();
  for (const roleKey of input.roleKeys) {
    if (!isPlatformRoleKey(roleKey) || desired.has(roleKey)) {
      throw new IdentityError("invalid_input");
    }
    desired.add(roleKey);
  }
  // A code nobody is shown: an added role is active from the start, so it never needs one, but the
  // column is not null. The hash is the HMAC of 32 random bytes that are never kept, so no code
  // anyone can type matches it.
  const { bidx: unusableKey } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const unusableHash = await hmac(
    unusableKey,
    "identity.operator_enrolment_code",
    crypto.getRandomValues(new Uint8Array(32)),
  );

  await sql.begin(async (tx) => {
    await lockOperatorRoster(tx);
    const actorRoles = await readActiveRoles(tx, input.actorUserId);
    assertCanManage(actorRoles);
    if (input.targetUserId === input.actorUserId) {
      throw new IdentityError("self");
    }
    await lockOperatorUser(tx, input.targetUserId);
    const live = await readLiveGrants(tx, input.targetUserId, input.now);
    if (live.length === 0) {
      throw new IdentityError("not_operator");
    }
    if (live.some((g) => !g.active)) {
      throw new IdentityError("not_active");
    }
    const current = new Set(live.map((g) => g.roleKey));
    const involvesSecurity = current.has("platform_security") || desired.has("platform_security");
    if (involvesSecurity && !actorRoles.has("platform_security")) {
      throw new IdentityError("forbidden_role");
    }
    if (desired.size === 0) {
      throw new IdentityError("empty");
    }
    const added = [...desired].filter((role) => !current.has(role));
    const removed = [...current].filter((role) => !desired.has(role));
    if (added.length === 0 && removed.length === 0) {
      throw new IdentityError("unchanged");
    }
    for (const role of removed) {
      if (!ROSTER_ROLES_D5.includes(role)) {
        continue;
      }
      const [others] = await tx<{ count: string }[]>`
        select count(*)::text as count
        from identity.operator_grants
        where role_key = ${role}
          and revoked_at is null
          and activated_at is not null
          and user_id <> ${input.targetUserId}
      `;
      if (Number(others?.count ?? 0) === 0) {
        throw new IdentityError("last_holder");
      }
    }

    for (const role of removed) {
      await tx`
        update identity.operator_grants
        set revoked_at = ${input.now}
        where user_id = ${input.targetUserId}
          and role_key = ${role}
          and revoked_at is null
      `;
      await appendOperatorEvent(tx, {
        userId: input.targetUserId,
        action: "revoked",
        roleKey: role,
        requestId: input.requestId,
        actorUserId: input.actorUserId,
        ticketReference: input.ticketReference,
        now: input.now,
      });
    }
    for (const role of added) {
      await tx`
        insert into identity.operator_grants (
          id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at
        ) values (
          ${newId()}, ${input.targetUserId}, ${role}, ${unusableHash}, ${input.now}, ${input.now}, ${input.now}
        )
      `;
      await appendOperatorEvent(tx, {
        userId: input.targetUserId,
        action: "granted",
        roleKey: role,
        requestId: input.requestId,
        actorUserId: input.actorUserId,
        ticketReference: input.ticketReference,
        now: input.now,
      });
    }
  });
}

export type SendEnrolmentLinkAsInput = {
  actorUserId: string;
  targetUserId: string;
  ticketReference: string;
  now: Date;
  requestId?: string | undefined;
  /** How long the send may take before it is given up and everything is rolled back. */
  sendTimeoutMs?: number | undefined;
};

const ENROLMENT_LINK_SEND_TIMEOUT_MS = 5000;

/**
 * Console "send a new enrolment link" (ADR 0037). Every pending grant row of the operator gets a new
 * code and a new 24-hour window in one statement, and the operator is emailed, at the address their
 * account holds, a link carrying the code. The send runs inside the transaction, under the roster and
 * user locks: if it fails or takes too long the transaction rolls back, so the old code and window
 * stand and no event is written. The code is never returned.
 */
export async function sendEnrolmentLinkAs(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  mail: OperatorEnrolmentMail,
  rawInput: SendEnrolmentLinkAsInput,
): Promise<void> {
  assertConsoleInput(rawInput.actorUserId, rawInput.ticketReference);
  if (!UUID_REGEX.test(rawInput.targetUserId)) {
    throw new IdentityError("invalid_input");
  }
  const input = {
    ...rawInput,
    actorUserId: rawInput.actorUserId.toLowerCase(),
    targetUserId: rawInput.targetUserId.toLowerCase(),
  };
  const normalisedCode = normaliseEnrolmentCode(newOperatorEnrolmentCode());
  if (normalisedCode === null) {
    throw new IdentityError("invalid_grant");
  }
  const codeHash = await enrolmentCodeHash(sql, kms, keyArn, normalisedCode);
  const expiresAt = new Date(input.now.getTime() + ENROLMENT_WINDOW_MS);

  await sql.begin(async (tx) => {
    await lockOperatorRoster(tx);
    const actorRoles = await readActiveRoles(tx, input.actorUserId);
    assertCanManage(actorRoles);
    if (input.targetUserId === input.actorUserId) {
      throw new IdentityError("self");
    }
    await lockOperatorUser(tx, input.targetUserId);
    const live = await readLiveGrants(tx, input.targetUserId, input.now);
    if (live.length === 0) {
      throw new IdentityError("not_operator");
    }
    if (
      live.some((g) => g.roleKey === "platform_security") &&
      !actorRoles.has("platform_security")
    ) {
      throw new IdentityError("forbidden_role");
    }
    if (live.every((g) => g.active)) {
      throw new IdentityError("already_enrolled");
    }

    // One statement: every waiting grant row of this operator, open window or closed.
    const renewed = await tx<{ id: string }[]>`
      update identity.operator_grants
      set enrolment_code_hash = ${codeHash}, enrolment_expires_at = ${expiresAt}
      where user_id = ${input.targetUserId}
        and revoked_at is null
        and activated_at is null
      returning id
    `;
    if (renewed.length === 0) {
      throw new IdentityError("already_enrolled");
    }
    await appendOperatorEvent(tx, {
      userId: input.targetUserId,
      action: "enrolment_link_sent",
      requestId: input.requestId,
      actorUserId: input.actorUserId,
      ticketReference: input.ticketReference,
      now: input.now,
    });

    const addresses = await readUserEmails(tx as unknown as Sql, kms, keyArn, [input.targetUserId]);
    const to = addresses.get(input.targetUserId);
    if (to === undefined) {
      throw new IdentityError("invalid_input");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        mail.send({ to, code: normalisedCode }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("timeout")),
            input.sendTimeoutMs ?? ENROLMENT_LINK_SEND_TIMEOUT_MS,
          );
        }),
      ]);
    } catch {
      // The send failed or timed out: nothing is kept. A timed-out send may still arrive, but its
      // code was never stored.
      throw new IdentityError("email_unavailable");
    } finally {
      clearTimeout(timer);
    }
  });
}

/** Console recover (ADR 0028, amending ADR 0015). Needs an active platform_security grant on the actor. */
export async function recoverOperatorAs(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  rawInput: RecoverOperatorAsInput,
): Promise<OperatorEnrolmentIssued> {
  assertConsoleInput(rawInput.actorUserId, rawInput.ticketReference);
  if (!UUID_REGEX.test(rawInput.targetUserId)) {
    throw new IdentityError("invalid_input");
  }
  // The contract's uuid pattern is case-insensitive, so ids are compared in one case.
  const input = {
    ...rawInput,
    actorUserId: rawInput.actorUserId.toLowerCase(),
    targetUserId: rawInput.targetUserId.toLowerCase(),
  };
  const enrolmentCode = newOperatorEnrolmentCode();
  const { validatedRoles, normalisedCode } = validateGrantInput(input.roleKeys, enrolmentCode);
  const codeHash = await enrolmentCodeHash(sql, kms, keyArn, normalisedCode);

  await sql.begin(async (tx) => {
    await lockOperatorRoster(tx);
    const actorRoles = await readActiveRoles(tx, input.actorUserId);
    if (!actorRoles.has("platform_security")) {
      throw new IdentityError("forbidden");
    }
    if (input.targetUserId === input.actorUserId) {
      throw new IdentityError("self");
    }
    await lockOperatorUser(tx, input.targetUserId);
    const live = await readLiveGrants(tx, input.targetUserId, input.now);
    if (live.length === 0) {
      throw new IdentityError("not_operator");
    }
    assertD1(
      actorRoles,
      validatedRoles.includes("platform_security") ||
        live.some((g) => g.roleKey === "platform_security"),
    );
    await assertNotLastHolder(tx, input.targetUserId, live);
    await revokeInTransaction(tx, {
      userId: input.targetUserId,
      opsRpId: input.opsRpId,
      now: input.now,
      requestId: input.requestId,
      actorUserId: input.actorUserId,
      ticketReference: input.ticketReference,
    });
    await appendOperatorEvent(tx, {
      userId: input.targetUserId,
      action: "recovery_regrant",
      requestId: input.requestId,
      actorUserId: input.actorUserId,
      ticketReference: input.ticketReference,
      now: input.now,
    });
    await grantInTransaction(tx, {
      userId: input.targetUserId,
      roleKeys: validatedRoles,
      codeHash,
      opsRpId: input.opsRpId,
      now: input.now,
      requestId: input.requestId,
      actorUserId: input.actorUserId,
      ticketReference: input.ticketReference,
    });
  });

  return {
    userId: input.targetUserId,
    enrolmentCode: normalisedCode,
    enrolmentExpiresAt: new Date(input.now.getTime() + ENROLMENT_WINDOW_MS),
  };
}

export type StartOperatorEnrolmentInput = {
  email: string;
  now: Date;
  requestId?: string | undefined;
};

export type VerifyOperatorEnrolmentInput = {
  email: string;
  emailCode: string;
  enrolmentCode: string;
  opsRpId: string;
  now: Date;
  requestId?: string | undefined;
};

export type VerifyOperatorEnrolmentResult =
  { kind: "enrolment"; session: SessionTokens } | { kind: "activated" } | null;

function eightDigits(): string {
  return eightDigitsFrom((bytes) => {
    crypto.getRandomValues(bytes);
  });
}

export async function startOperatorEnrolment(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  mail: OtpMail,
  input: StartOperatorEnrolmentInput,
): Promise<void> {
  let email: string;
  try {
    email = normaliseEmail(input.email);
  } catch (error) {
    if (error instanceof IdentityError && error.code === "invalid_email") {
      return;
    }
    throw error;
  }

  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const emailBidx = await emailBlindIndex(bidx, email);
  const windowStart = new Date(input.now.getTime() - HOUR_MS + TEN_MINUTES_MS).toISOString();
  const code = eightDigits();
  const codeHash = await hmac(bidx, "identity.otp", new TextEncoder().encode(code));
  const challengeId = newId();
  const expiresAt = new Date(input.now.getTime() + TEN_MINUTES_MS).toISOString();
  const nowIso = input.now.toISOString();

  const result = await sql.begin(async (tx) => {
    await tx`
      select pg_advisory_xact_lock(hashtextextended('otp:' || encode(${emailBidx}, 'hex'), 0))
    `;
    const recent = await tx<{ n: number }[]>`
      select count(*)::int as n
      from identity.otp_challenges
      where email_bidx = ${emailBidx}
        and purpose = 'operator_enrolment'
        and expires_at > ${windowStart}::timestamptz
    `;
    if ((recent[0]?.n ?? 0) >= CODES_PER_HOUR) {
      return { inserted: false, shouldSend: false, userId: null };
    }
    await tx`
      update identity.otp_challenges
      set consumed_at = ${nowIso}::timestamptz
      where email_bidx = ${emailBidx}
        and purpose = 'operator_enrolment'
        and consumed_at is null
    `;
    await tx`
      insert into identity.otp_challenges (id, email_bidx, code_hash, attempts, expires_at, purpose)
      values (${challengeId}, ${emailBidx}, ${codeHash}, 0, ${expiresAt}::timestamptz, 'operator_enrolment')
    `;

    const [openGrant] = await tx<{ user_id: string }[]>`
      select g.user_id
      from identity.users u
      join identity.operator_grants g on g.user_id = u.id
      where u.email_bidx = ${emailBidx}
        and g.revoked_at is null
        and g.activated_at is null
        and g.enrolment_expires_at > ${input.now}
      limit 1
    `;

    return {
      inserted: true,
      shouldSend: openGrant !== undefined,
      userId: openGrant?.user_id ?? null,
    };
  });

  if (!result.inserted || !result.shouldSend || !result.userId) {
    return;
  }

  try {
    await mail.send({ to: email, code, purpose: "operator_enrolment" });
  } catch (error) {
    await sql`delete from identity.otp_challenges where id = ${challengeId}`;
    throw error;
  }

  await sql.begin(async (tx) => {
    await appendOperatorEvent(tx, {
      userId: result.userId!,
      action: "enrolment_started",
      requestId: input.requestId,
      now: input.now,
    });
  });
}

async function activateOpenGrants(
  tx: TransactionSql,
  input: {
    userId: string;
    now: Date;
    requestId?: string | undefined;
  },
): Promise<number> {
  const activatedGrants = await tx<{ id: string; role_key: PlatformRoleKey }[]>`
    update identity.operator_grants
    set activated_at = ${input.now}
    where user_id = ${input.userId}
      and revoked_at is null
      and activated_at is null
      and enrolment_expires_at > ${input.now}
    returning id, role_key
  `;
  for (const grant of activatedGrants) {
    await appendOperatorEvent(tx, {
      userId: input.userId,
      action: "activated",
      roleKey: grant.role_key,
      requestId: input.requestId,
      now: input.now,
    });
  }
  if (activatedGrants.length > 0) {
    await tx`
      update identity.sessions
      set revoked_at = ${input.now}
      where user_id = ${input.userId}
        and revoked_at is null
        and kind = 'enrolment'
    `;
  }
  return activatedGrants.length;
}

export async function verifyOperatorEnrolment(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: VerifyOperatorEnrolmentInput,
): Promise<VerifyOperatorEnrolmentResult> {
  let email: string;
  try {
    email = normaliseEmail(input.email);
  } catch (error) {
    if (error instanceof IdentityError && error.code === "invalid_email") {
      return null;
    }
    throw error;
  }
  if (!/^\d{8}$/.test(input.emailCode)) {
    return null;
  }

  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const emailBidx = await emailBlindIndex(bidx, email);

  const [user] = await sql<{ id: string }[]>`
    select id from identity.users where email_bidx = ${emailBidx}
  `;

  // O13's equal-statement rule applies to startOperatorEnrolment; verify may skip the HMAC/grant select for an unknown user.
  const normalisedCode = normaliseEnrolmentCode(input.enrolmentCode);
  let enrolmentOk = false;
  let enrolmentCodeHash: Uint8Array | null = null;
  if (normalisedCode !== null && user !== undefined) {
    enrolmentCodeHash = await hmac(
      bidx,
      "identity.operator_enrolment_code",
      new TextEncoder().encode(normalisedCode),
    );
    const [matchingGrant] = await sql<{ id: string }[]>`
      select id
      from identity.operator_grants
      where user_id = ${user.id}
        and enrolment_code_hash = ${enrolmentCodeHash}
        and revoked_at is null
        and activated_at is null
        and enrolment_expires_at > ${input.now}
      limit 1
    `;
    enrolmentOk = matchingGrant !== undefined;
  }

  const emailHash = await hmac(bidx, "identity.otp", new TextEncoder().encode(input.emailCode));
  const nowIso = input.now.toISOString();

  const decided = await sql<{ matched: boolean }[]>`
    update identity.otp_challenges
    set
      attempts = case
        when code_hash = ${emailHash} and ${enrolmentOk}::boolean then attempts
        else attempts + 1
      end,
      consumed_at = case
        when code_hash = ${emailHash} and ${enrolmentOk}::boolean then ${nowIso}::timestamptz
        when attempts + 1 >= 5 then ${nowIso}::timestamptz
        else consumed_at
      end
    where id = (
      select id
      from identity.otp_challenges
      where email_bidx = ${emailBidx}
        and purpose = 'operator_enrolment'
        and consumed_at is null
        and expires_at >= ${nowIso}::timestamptz
        and attempts < 5
      limit 1
      for update
    )
    returning (code_hash = ${emailHash} and ${enrolmentOk}::boolean) as matched
  `;

  if (decided[0]?.matched !== true || user === undefined || enrolmentCodeHash === null) {
    return null;
  }

  return sql.begin(async (tx) => {
    await lockOperatorUser(tx, user.id);
    const [stillOpen] = await tx<{ id: string }[]>`
      select id
      from identity.operator_grants
      where user_id = ${user.id}
        and enrolment_code_hash = ${enrolmentCodeHash}
        and revoked_at is null
        and activated_at is null
        and enrolment_expires_at > ${input.now}
      limit 1
    `;
    if (!stillOpen) {
      return null;
    }

    const [opsCredCount] = await tx<{ count: string }[]>`
      select count(*)::text as count
      from identity.passkey_credentials
      where user_id = ${user.id}
        and rp_id = ${input.opsRpId}
    `;
    const hasTwoOrMoreOpsCreds = Number(opsCredCount?.count ?? 0) >= 2;

    if (hasTwoOrMoreOpsCreds) {
      await activateOpenGrants(tx, {
        userId: user.id,
        now: input.now,
        requestId: input.requestId,
      });
      return { kind: "activated" as const };
    }

    const session = await createSessionInTransaction(tx, bidx, {
      userId: user.id,
      now: input.now,
      kind: "enrolment",
    });
    return { kind: "enrolment" as const, session };
  });
}

export type BeginOperatorPasskeyRegistrationInput = {
  accessToken: string;
  opsRpId: string;
  now: Date;
};

export type FinishOperatorPasskeyRegistrationInput = {
  accessToken: string;
  opsRpId: string;
  now: Date;
  clientDataJSON: Uint8Array;
  attestationObject: Uint8Array;
  requestId?: string | undefined;
};

class RegistrationSentinelError extends Error {
  constructor() {
    super("registration_precondition_failed");
  }
}

export async function beginOperatorPasskeyRegistration(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: BeginOperatorPasskeyRegistrationInput,
): Promise<PasskeyRegistrationOptions | null> {
  const session = await readSessionWithKind(sql, kms, keyArn, {
    accessToken: input.accessToken,
    now: input.now,
    kinds: ["enrolment", "operator"],
  });
  if (session === null) {
    return null;
  }

  if (session.kind === "enrolment") {
    const [openGrant] = await sql<{ id: string }[]>`
      select id from identity.operator_grants
      where user_id = ${session.userId}
        and revoked_at is null
        and activated_at is null
        and enrolment_expires_at > ${input.now}
      limit 1
    `;
    if (!openGrant) {
      return null;
    }
  } else if (session.kind === "operator") {
    const [activeGrant] = await sql<{ id: string }[]>`
      select id from identity.operator_grants
      where user_id = ${session.userId}
        and revoked_at is null
        and activated_at is not null
      limit 1
    `;
    if (!activeGrant) {
      return null;
    }
  } else {
    return null;
  }

  return beginPasskeyRegistration(sql, {
    userId: session.userId,
    rpId: input.opsRpId,
    now: input.now,
    userVerification: "required",
    excludeExisting: true,
  });
}

export async function finishOperatorPasskeyRegistration(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: FinishOperatorPasskeyRegistrationInput,
): Promise<boolean> {
  const session = await readSessionWithKind(sql, kms, keyArn, {
    accessToken: input.accessToken,
    now: input.now,
    kinds: ["enrolment", "operator"],
  });
  if (session === null) {
    return false;
  }

  const accessHash = await sessionAccessHash(sql, kms, keyArn, input.accessToken);
  if (accessHash === null) {
    return false;
  }

  try {
    await finishPasskeyRegistration(sql, {
      userId: session.userId,
      rpId: input.opsRpId,
      now: input.now,
      clientDataJSON: input.clientDataJSON,
      attestationObject: input.attestationObject,
      acceptLegacy: false,
      beforeStore: async (tx) => {
        await lockOperatorUser(tx, session.userId);

        const [sessionRow] = await tx<{ id: string; kind: string }[]>`
          select id, kind
          from identity.sessions
          where access_hash = ${accessHash}
            and user_id = ${session.userId}
            and revoked_at is null
            and access_expires_at > ${input.now}
            and kind in ('enrolment', 'operator')
          limit 1
        `;
        if (!sessionRow) {
          throw new RegistrationSentinelError();
        }

        if (sessionRow.kind === "enrolment") {
          const [openGrant] = await tx<{ id: string }[]>`
            select id
            from identity.operator_grants
            where user_id = ${session.userId}
              and revoked_at is null
              and activated_at is null
              and enrolment_expires_at > ${input.now}
            limit 1
          `;
          if (!openGrant) {
            throw new RegistrationSentinelError();
          }
        } else if (sessionRow.kind === "operator") {
          const [activeGrant] = await tx<{ id: string }[]>`
            select id
            from identity.operator_grants
            where user_id = ${session.userId}
              and revoked_at is null
              and activated_at is not null
            limit 1
          `;
          if (!activeGrant) {
            throw new RegistrationSentinelError();
          }
        } else {
          throw new RegistrationSentinelError();
        }
      },
      onStored: async (tx) => {
        await appendOperatorEvent(tx, {
          userId: session.userId,
          action: "passkey_registered",
          requestId: input.requestId,
          now: input.now,
        });

        const [opsCredCount] = await tx<{ count: string }[]>`
          select count(*)::text as count
          from identity.passkey_credentials
          where user_id = ${session.userId}
            and rp_id = ${input.opsRpId}
        `;
        const count = Number(opsCredCount?.count ?? 0);

        if (count >= 2) {
          await activateOpenGrants(tx, {
            userId: session.userId,
            now: input.now,
            requestId: input.requestId,
          });
        }
      },
    });
    return true;
  } catch (error) {
    if (error instanceof RegistrationSentinelError) {
      return false;
    }
    if (error instanceof IdentityError && error.code === "invalid_ceremony") {
      return false;
    }
    throw error;
  }
}

export type BeginOperatorAuthenticationInput = {
  opsRpId: string;
  now: Date;
};

export type FinishOperatorAuthenticationInput = {
  opsRpId: string;
  now: Date;
  credentialId: Uint8Array;
  clientDataJSON: Uint8Array;
  authenticatorData: Uint8Array;
  signature: Uint8Array;
  requestId?: string | undefined;
};

export async function beginOperatorAuthentication(
  sql: Sql,
  input: BeginOperatorAuthenticationInput,
): Promise<PasskeyAuthenticationOptions> {
  return beginPasskeyAuthentication(sql, {
    rpId: input.opsRpId,
    now: input.now,
    userVerification: "required",
  });
}

export async function finishOperatorAuthentication(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: FinishOperatorAuthenticationInput,
): Promise<SessionTokens | null> {
  const verified = await verifyPasskeyAssertion(sql, {
    rpId: input.opsRpId,
    acceptLegacy: false,
    now: input.now,
    credentialId: input.credentialId,
    clientDataJSON: input.clientDataJSON,
    authenticatorData: input.authenticatorData,
    signature: input.signature,
  });

  if (verified === null) {
    return null;
  }

  const { bidx } = await deriveIdentityEmailKeys(sql, kms, keyArn);

  return sql.begin(async (tx) => {
    await lockOperatorUser(tx, verified.userId);

    const [activeGrant] = await tx<{ id: string }[]>`
      select id
      from identity.operator_grants
      where user_id = ${verified.userId}
        and revoked_at is null
        and activated_at is not null
      limit 1
    `;

    if (activeGrant !== undefined) {
      const absoluteExpiresAt = new Date(input.now.getTime() + 8 * 60 * 60 * 1000);
      const session = await createSessionInTransaction(tx, bidx, {
        userId: verified.userId,
        now: input.now,
        kind: "operator",
        absoluteExpiresAt,
      });

      await appendOperatorEvent(tx, {
        userId: verified.userId,
        action: "signed_in",
        requestId: input.requestId,
        now: input.now,
      });

      return session;
    } else {
      await appendOperatorEvent(tx, {
        userId: verified.userId,
        action: "sign_in_refused",
        requestId: input.requestId,
        now: input.now,
      });

      return null;
    }
  });
}

export type ReadOperatorSessionInput = {
  accessToken: string;
  now: Date;
};

export async function readOperatorSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: ReadOperatorSessionInput,
): Promise<{ userId: string; roles: PlatformRoleKey[] } | null> {
  const session = await readSessionWithKind(sql, kms, keyArn, {
    accessToken: input.accessToken,
    now: input.now,
    kinds: ["operator"],
  });
  if (session === null) {
    return null;
  }

  const activeGrants = await sql<{ role_key: PlatformRoleKey }[]>`
    select role_key
    from identity.operator_grants
    where user_id = ${session.userId}
      and revoked_at is null
      and activated_at is not null
    order by role_key asc
  `;

  if (activeGrants.length === 0) {
    return null;
  }

  return {
    userId: session.userId,
    roles: activeGrants.map((g) => g.role_key),
  };
}

export type RefreshOperatorSessionInput = {
  refreshToken: string;
  now: Date;
};

export async function refreshOperatorSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: RefreshOperatorSessionInput,
): Promise<SessionTokens | null> {
  return refreshSession(sql, kms, keyArn, {
    refreshToken: input.refreshToken,
    now: input.now,
    kinds: ["operator"],
    check: async (tx, row) => {
      if (
        row.absoluteExpiresAt === null ||
        input.now.getTime() >= row.absoluteExpiresAt.getTime()
      ) {
        return false;
      }
      await lockOperatorUser(tx, row.userId);
      const [activeGrant] = await tx<{ id: string }[]>`
        select id
        from identity.operator_grants
        where user_id = ${row.userId}
          and revoked_at is null
          and activated_at is not null
        limit 1
      `;
      return activeGrant !== undefined;
    },
  });
}

export type EndOperatorSessionInput = {
  accessToken: string;
  now: Date;
  requestId?: string | undefined;
};

export async function endOperatorSession(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: EndOperatorSessionInput,
): Promise<void> {
  const accessHash = await sessionAccessHash(sql, kms, keyArn, input.accessToken);
  if (accessHash === null) {
    return;
  }

  const rows = await sql<{ id: string; user_id: string; refresh_family: string }[]>`
    select id, user_id, refresh_family
    from identity.sessions
    where access_hash = ${accessHash}
      and kind = 'operator'
    limit 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return;
  }

  const nowIso = input.now.toISOString();
  await sql.begin(async (tx) => {
    await tx`
      select pg_advisory_xact_lock(hashtextextended('family:' || ${row.refresh_family}::text, 0))
    `;
    const revoked = await tx<{ id: string }[]>`
      update identity.sessions
      set revoked_at = ${nowIso}::timestamptz
      where refresh_family = ${row.refresh_family}
        and revoked_at is null
      returning id
    `;
    if (revoked.length > 0) {
      await appendOperatorEvent(tx, {
        userId: row.user_id,
        action: "signed_out",
        requestId: input.requestId,
        now: input.now,
      });
    }
  });
}
