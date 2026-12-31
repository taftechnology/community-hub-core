import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type PgSchema,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

function tz(name: string) {
  return timestamp(name, { withTimezone: true, mode: "date" });
}

export function identityTables(identity: PgSchema) {
  const users = identity.table(
    "users",
    {
      id: uuid("id").primaryKey(),
      region: text("region").notNull(),
      email: bytea("email").notNull(),
      emailBidx: bytea("email_bidx").notNull(),
      setupCodeRequiredAt: tz("setup_code_required_at"),
      name: bytea("name"),
    },
    (t) => [
      unique("users_email_bidx_unique").on(t.emailBidx),
      check("users_region_au", sql`${t.region} = 'au'`),
    ],
  );

  const identityKeys = identity.table(
    "identity_keys",
    {
      id: uuid("id").primaryKey(),
      region: text("region").notNull(),
      wrapped: bytea("wrapped").notNull(),
      keyVersion: text("key_version").notNull(),
    },
    (t) => [
      unique("identity_keys_region_unique").on(t.region),
      check("identity_keys_region_au", sql`${t.region} = 'au'`),
    ],
  );

  const otpChallenges = identity.table(
    "otp_challenges",
    {
      id: uuid("id").primaryKey(),
      emailBidx: bytea("email_bidx").notNull(),
      codeHash: bytea("code_hash").notNull(),
      attempts: integer("attempts").notNull(),
      expiresAt: tz("expires_at").notNull(),
      consumedAt: tz("consumed_at"),
      purpose: text("purpose").notNull().default("sign_in"),
      // Set only on a `member_sign_in` code (ADR 0039): the community it is bound to
      // (classification: internal).
      communityId: uuid("community_id"),
    },
    (t) => [
      check("otp_challenges_attempts", sql`${t.attempts} >= 0 and ${t.attempts} <= 5`),
      check(
        "otp_challenges_purpose",
        sql`${t.purpose} in ('sign_in', 'operator_enrolment', 'member_sign_in')`,
      ),
      check(
        "otp_challenges_community",
        sql`(${t.purpose} = 'member_sign_in') = (${t.communityId} is not null)`,
      ),
      index("otp_challenges_email_bidx_idx").on(t.emailBidx),
      index("otp_challenges_email_bidx_purpose_idx").on(t.emailBidx, t.purpose),
    ],
  );

  const passkeyCredentials = identity.table(
    "passkey_credentials",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id")
        .notNull()
        .references(() => users.id),
      credentialId: bytea("credential_id").notNull(),
      coseKey: bytea("cose_key").notNull(),
      signCount: bigint("sign_count", { mode: "number" }).notNull(),
      rpId: text("rp_id"),
      userVerified: boolean("user_verified").notNull().default(false),
      createdAt: tz("created_at"),
      // A parishioner's app passkey (ADR 0045). Every staff and operator check leaves it out.
      forMember: boolean("for_member").notNull().default(false),
    },
    (t) => [
      unique("passkey_credentials_credential_id_unique").on(t.credentialId),
      check("passkey_credentials_sign_count", sql`${t.signCount} >= 0`),
      check(
        "passkey_credentials_member_verified",
        sql`not ${t.forMember} or (${t.userVerified} and ${t.rpId} is not null)`,
      ),
    ],
  );

  const passkeyChallenges = identity.table(
    "passkey_challenges",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id"),
      kind: text("kind").notNull(),
      challenge: bytea("challenge").notNull(),
      expiresAt: tz("expires_at").notNull(),
      consumedAt: tz("consumed_at"),
      rpId: text("rp_id"),
      userVerification: text("user_verification").notNull().default("preferred"),
      // An admin-session challenge records the organisation, community and ticket it was issued for
      // (classification: internal). All three or none.
      boundOrganisationId: uuid("bound_organisation_id"),
      boundCommunityId: uuid("bound_community_id"),
      boundTicket: text("bound_ticket"),
    },
    (t) => [
      unique("passkey_challenges_challenge_unique").on(t.challenge),
      check(
        "passkey_challenges_binding",
        sql`((${t.boundOrganisationId} is not null) = (${t.boundCommunityId} is not null)) and ((${t.boundOrganisationId} is not null) = (${t.boundTicket} is not null)) and (${t.boundTicket} is null or ${t.boundTicket} ~ '^[A-Za-z0-9-]{3,32}$')`,
      ),
      check("passkey_challenges_kind", sql`${t.kind} in ('register', 'authenticate')`),
      check(
        "passkey_challenges_user_verification",
        sql`${t.userVerification} in ('preferred', 'required')`,
      ),
    ],
  );

  const sessions = identity.table(
    "sessions",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id")
        .notNull()
        .references(() => users.id),
      refreshFamily: uuid("refresh_family").notNull(),
      accessHash: bytea("access_hash").notNull(),
      refreshHash: bytea("refresh_hash").notNull(),
      accessExpiresAt: tz("access_expires_at").notNull(),
      refreshExpiresAt: tz("refresh_expires_at").notNull(),
      replacedBy: uuid("replaced_by"),
      revokedAt: tz("revoked_at"),
      kind: text("kind").notNull().default("tenant"),
      absoluteExpiresAt: tz("absolute_expires_at"),
      factor: text("factor"),
      freshFactorAt: tz("fresh_factor_at"),
      recoveryUntil: tz("recovery_until"),
      secondFactorAttempts: integer("second_factor_attempts").notNull().default(0),
      setupCodeAcceptedAt: tz("setup_code_accepted_at"),
      // Set only on a `support` session (an admin session, ADR 0034): the organisation and community
      // it is bound to, and the operator session family that started it (classification: internal).
      supportOrgId: uuid("support_org_id"),
      supportCommunityId: uuid("support_community_id"),
      operatorFamily: uuid("operator_family"),
      // Set only on a `member` session (ADR 0039): the organisation and community it is bound to
      // (classification: internal).
      memberOrgId: uuid("member_org_id"),
      memberCommunityId: uuid("member_community_id"),
    },
    (t) => [
      unique("sessions_access_hash_unique").on(t.accessHash),
      index("sessions_operator_family_idx")
        .on(t.operatorFamily)
        .where(sql`${t.operatorFamily} is not null`),
      unique("sessions_refresh_hash_unique").on(t.refreshHash),
      index("sessions_refresh_family_idx").on(t.refreshFamily),
      check(
        "sessions_kind_v2",
        sql`${t.kind} in ('tenant', 'operator', 'enrolment', 'second_factor', 'support', 'member')`,
      ),
      check(
        "sessions_absolute_expiry",
        // A staff session may hold one: a backup-code sign-in and an old row have none (ADR 0049).
        sql`${t.kind} = 'tenant' or (${t.kind} in ('operator', 'support')) = (${t.absoluteExpiresAt} is not null)`,
      ),
      check(
        "sessions_support_binding",
        sql`((${t.kind} = 'support') = (${t.supportOrgId} is not null)) and ((${t.kind} = 'support') = (${t.supportCommunityId} is not null)) and ((${t.kind} = 'support') = (${t.operatorFamily} is not null))`,
      ),
      check(
        "sessions_member_binding",
        sql`((${t.kind} = 'member') = (${t.memberOrgId} is not null)) and ((${t.kind} = 'member') = (${t.memberCommunityId} is not null))`,
      ),
      check(
        "sessions_factor",
        sql`${t.factor} is null or ${t.factor} in ('passkey_uv', 'otp_totp', 'otp_passkey', 'otp_backup_code')`,
      ),
      check(
        "sessions_second_factor_attempts",
        sql`${t.secondFactorAttempts} >= 0 and ${t.secondFactorAttempts} <= 5`,
      ),
      check(
        "sessions_setup_code_accepted_at",
        sql`${t.setupCodeAcceptedAt} is null or ${t.kind} = 'second_factor'`,
      ),
    ],
  );

  const operatorGrants = identity.table(
    "operator_grants",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id")
        .notNull()
        .references(() => users.id),
      roleKey: text("role_key").notNull(),
      enrolmentCodeHash: bytea("enrolment_code_hash").notNull(),
      grantedAt: tz("granted_at").notNull(),
      enrolmentExpiresAt: tz("enrolment_expires_at").notNull(),
      activatedAt: tz("activated_at"),
      revokedAt: tz("revoked_at"),
    },
    (t) => [
      check(
        "operator_grants_role_key",
        sql`${t.roleKey} in ('platform_admin', 'platform_support', 'platform_security')`,
      ),
      uniqueIndex("operator_grants_user_role_live")
        .on(t.userId, t.roleKey)
        .where(sql`${t.revokedAt} is null`),
      index("operator_grants_user_id_idx").on(t.userId),
    ],
  );

  const operatorEvents = identity.table(
    "operator_events",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id").notNull(),
      action: text("action").notNull(),
      roleKey: text("role_key"),
      requestId: text("request_id"),
      occurredAt: tz("occurred_at").notNull(),
      targetUserId: uuid("target_user_id").references(() => users.id),
      ticketReference: text("ticket_reference"),
      // Who did it from the operator console, on the granted, revoked, recovery_regrant and
      // enrolment_link_sent rows written for the target. Null for the one-off, for clean-up rows and for older rows.
      actorUserId: uuid("actor_user_id").references(() => users.id),
      // IDs of platform rows, with no foreign key: identity must not reference platform.
      targetOrganisationId: uuid("target_organisation_id"),
      targetCommunityId: uuid("target_community_id"),
      targetAppId: uuid("target_app_id"),
      // One plan, add-on or entitlement key on the entitlements_* actions (classification: internal). Never personal data.
      subjectKey: text("subject_key"),
    },
    (t) => [
      check(
        "operator_events_action",
        sql`${t.action} in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue', 'community_create', 'organisation_update', 'community_update', 'community_type_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'billing_to_card', 'billing_to_invoice', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'admin_session_ended', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run', 'enrolment_link_sent', 'app_create', 'app_update', 'app_listing_set', 'website_assign', 'website_unassign')`,
      ),
      check(
        "operator_events_role_key",
        sql`(${t.roleKey} is not null) = (${t.action} in ('granted', 'revoked', 'activated'))`,
      ),
      check(
        "operator_events_target",
        sql`(${t.targetUserId} is not null) = (${t.action} in ('second_factor_reset', 'setup_code_issue'))`,
      ),
      check(
        "operator_events_ticket",
        sql`((${t.ticketReference} is not null) = (${t.action} in ('second_factor_reset', 'setup_code_issue', 'community_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'billing_to_card', 'billing_to_invoice', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run', 'enrolment_link_sent', 'app_create', 'app_update', 'app_listing_set') or (${t.action} in ('granted', 'revoked', 'recovery_regrant') and ${t.actorUserId} is not null))) and (${t.ticketReference} is null or ${t.ticketReference} ~ '^[A-Za-z0-9-]{3,32}$')`,
      ),
      check(
        "operator_events_actor",
        sql`(${t.actorUserId} is null and ${t.action} <> 'enrolment_link_sent') or (${t.actorUserId} is not null and ${t.action} in ('granted', 'revoked', 'recovery_regrant', 'enrolment_link_sent') and ${t.actorUserId} <> ${t.userId})`,
      ),
      // The platform actions name the organisation and community they act on, by ID only.
      // Both lists are extended when a later chunk adds an action.
      check(
        "operator_events_target_organisation",
        sql`(${t.targetOrganisationId} is not null) = (${t.action} in ('community_create', 'organisation_update', 'community_update', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'tax_rate_apply', 'setup_fee_mark_paid', 'billing_to_card', 'billing_to_invoice', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'admin_session_ended', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'website_assign', 'website_unassign'))`,
      ),
      check(
        "operator_events_target_community",
        sql`(${t.targetCommunityId} is not null) = (${t.action} in ('community_create', 'community_update', 'community_suspend', 'community_unsuspend', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_stripe_emails_off', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'admin_session_started', 'admin_session_ended', 'app_listing_set', 'website_assign', 'website_unassign'))`,
      ),
      // The App Registry actions name the app they act on, by ID only. No foreign key: identity must not reference platform.
      check(
        "operator_events_target_app",
        sql`(${t.targetAppId} is not null) = (${t.action} in ('app_create', 'app_update', 'app_listing_set'))`,
      ),
      // subject_key holds one plan, add-on or entitlement key, only on the actions that name one. On admin_session_ended it holds the reason the session ended.
      check(
        "operator_events_subject_key",
        sql`(${t.subjectKey} is not null) = (${t.action} in ('entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'admin_session_ended')) and (${t.subjectKey} is null or (length(${t.subjectKey}) <= 64 and (${t.subjectKey} ~ '^[a-z][a-z0-9_]{1,31}$' or ${t.subjectKey} ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$')))`,
      ),
      // The audit view pages newest first by (occurred_at, id).
      index("operator_events_occurred_at_id_idx").on(
        t.occurredAt.desc().nullsFirst(),
        t.id.desc().nullsFirst(),
      ),
      // One organisation's recent operator actions (the organisation page and the audit filter).
      index("operator_events_target_organisation_idx")
        .on(t.targetOrganisationId, t.occurredAt.desc().nullsFirst(), t.id.desc().nullsFirst())
        .where(sql`${t.targetOrganisationId} is not null`),
    ],
  );

  const invitationEmails = identity.table(
    "invitation_emails",
    {
      invitationId: uuid("invitation_id").primaryKey(),
      region: text("region").notNull(),
      email: bytea("email"),
      emailBidx: bytea("email_bidx"),
      dedupeKey: bytea("dedupe_key"),
      expiresAt: tz("expires_at").notNull(),
      closedAt: tz("closed_at"),
      createdAt: tz("created_at").notNull(),
      // An HMAC of the invitation code with the identity key. The code is never stored in clear.
      codeHash: bytea("code_hash"),
      codeFailedAttempts: smallint("code_failed_attempts").notNull().default(0),
    },
    (t) => [
      uniqueIndex("invitation_emails_dedupe_key_unique").on(t.dedupeKey),
      check("invitation_emails_region_au", sql`${t.region} = 'au'`),
      check(
        "invitation_emails_payload_set",
        sql`(${t.email} is null and ${t.emailBidx} is null and ${t.dedupeKey} is null) or (${t.email} is not null and ${t.emailBidx} is not null and ${t.dedupeKey} is not null)`,
      ),
      check(
        "invitation_emails_email_bidx_len",
        sql`${t.emailBidx} is null or octet_length(${t.emailBidx}) = 32`,
      ),
      check(
        "invitation_emails_dedupe_key_len",
        sql`${t.dedupeKey} is null or octet_length(${t.dedupeKey}) = 32`,
      ),
      check(
        "invitation_emails_code_hash_len",
        sql`${t.codeHash} is null or octet_length(${t.codeHash}) = 32`,
      ),
      check(
        "invitation_emails_code_failed_attempts",
        sql`${t.codeFailedAttempts} >= 0 and ${t.codeFailedAttempts} <= 5`,
      ),
      // No live code after the fifth wrong try.
      check(
        "invitation_emails_code_live",
        sql`${t.codeHash} is null or ${t.codeFailedAttempts} < 5`,
      ),
    ],
  );

  const totpCredentials = identity.table(
    "totp_credentials",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id")
        .notNull()
        .references(() => users.id),
      secret: bytea("secret").notNull(),
      pendingSecret: bytea("pending_secret"),
      lastUsedStep: bigint("last_used_step", { mode: "number" }),
      confirmedAt: tz("confirmed_at"),
      createdAt: tz("created_at").notNull(),
    },
    (t) => [unique("totp_credentials_user_id_unique").on(t.userId)],
  );

  const backupCodes = identity.table(
    "backup_codes",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id")
        .notNull()
        .references(() => users.id),
      codeHash: bytea("code_hash").notNull(),
      usedAt: tz("used_at"),
      createdAt: tz("created_at").notNull(),
    },
    (t) => [unique("backup_codes_user_id_code_hash_unique").on(t.userId, t.codeHash)],
  );

  const secondFactorEvents = identity.table(
    "second_factor_events",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id").notNull(),
      event: text("event").notNull(),
      occurredAt: tz("occurred_at").notNull(),
      actorUserId: uuid("actor_user_id"),
      operatorEventId: uuid("operator_event_id").references(() => operatorEvents.id),
    },
    (t) => [
      check(
        "second_factor_events_event",
        sql`${t.event} in ('totp_enrolled', 'totp_removed', 'passkey_enrolled', 'passkey_removed', 'backup_codes_generated', 'backup_code_used', 'verify_failed', 'reset_by_admin', 'reset_by_support', 'setup_code_issued', 'setup_code_accepted', 'setup_code_issued_by_support', 'setup_code_issued_by_provision', 'member_passkey_added', 'member_passkey_reset')`,
      ),
      check(
        "second_factor_events_actor_user_id",
        sql`(${t.actorUserId} is not null) = (${t.event} in ('reset_by_admin', 'reset_by_support', 'setup_code_issued', 'setup_code_issued_by_support', 'member_passkey_reset'))`,
      ),
      check(
        "second_factor_events_operator_event_id",
        sql`(${t.operatorEventId} is not null) = (${t.event} in ('reset_by_support', 'setup_code_issued_by_support'))`,
      ),
      index("second_factor_events_user_id_occurred_at_idx").on(t.userId, t.occurredAt),
    ],
  );

  const supportResetRecords = identity.table("support_reset_records", {
    operatorEventId: uuid("operator_event_id")
      .primaryKey()
      .references(() => operatorEvents.id),
    auditRowCount: integer("audit_row_count").notNull().default(0),
    recordedAt: tz("recorded_at").notNull().defaultNow(),
  });

  const setupCodes = identity.table(
    "setup_codes",
    {
      userId: uuid("user_id")
        .primaryKey()
        .references(() => users.id),
      codeHash: bytea("code_hash").notNull(),
      issuedBy: uuid("issued_by").notNull(),
      expiresAt: tz("expires_at").notNull(),
      failedAttempts: smallint("failed_attempts").notNull().default(0),
      createdAt: tz("created_at").notNull(),
    },
    (t) => [
      check(
        "setup_codes_failed_attempts",
        sql`${t.failedAttempts} >= 0 and ${t.failedAttempts} <= 5`,
      ),
    ],
  );

  const supportHandoffs = identity.table(
    "support_handoffs",
    {
      id: uuid("id").primaryKey(),
      sessionId: uuid("session_id")
        .notNull()
        .references(() => sessions.id),
      // An HMAC with the identity key. The code is never stored in clear.
      codeHash: bytea("code_hash").notNull(),
      expiresAt: tz("expires_at").notNull(),
      usedAt: tz("used_at"),
    },
    (t) => [unique("support_handoffs_code_hash_unique").on(t.codeHash)],
  );

  const sessionEvents = identity.table(
    "session_events",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id").notNull(),
      action: text("action").notNull(),
      method: text("method"),
      refreshFamily: uuid("refresh_family").notNull(),
      occurredAt: tz("occurred_at").notNull(),
    },
    (t) => [
      check(
        "session_events_action",
        sql`${t.action} in ('signed_in', 'signed_out', 'family_revoked')`,
      ),
      check(
        "session_events_method",
        sql`${t.method} is null or ${t.method} in ('passkey', 'totp', 'backup_code', 'factor_setup', 'member_email_code')`,
      ),
      check(
        "session_events_method_action",
        sql`(${t.method} is not null) = (${t.action} = 'signed_in')`,
      ),
      index("session_events_user_id_occurred_at_idx").on(t.userId, t.occurredAt),
    ],
  );

  const emailChanges = identity.table(
    "email_changes",
    {
      id: uuid("id").primaryKey(),
      userId: uuid("user_id")
        .notNull()
        .references(() => users.id),
      newEmail: bytea("new_email"),
      newEmailBidx: bytea("new_email_bidx"),
      codeHash: bytea("code_hash").notNull(),
      attempts: integer("attempts").notNull().default(0),
      expiresAt: tz("expires_at").notNull(),
      consumedAt: tz("consumed_at"),
      createdAt: tz("created_at").notNull(),
    },
    (t) => [
      check("email_changes_attempts", sql`${t.attempts} >= 0 and ${t.attempts} <= 5`),
      uniqueIndex("email_changes_live_user")
        .on(t.userId)
        .where(sql`${t.consumedAt} is null`),
      index("email_changes_user_id_created_at_idx").on(t.userId, t.createdAt),
    ],
  );

  // The App Store review account (spec 2026-12-17-mobile-compat-router): one row per mobile
  // app, bound to one demo community. It holds the address index and an HMAC of the fixed code,
  // never a clear value. The identity role may not delete from it.
  const reviewAccounts = identity.table(
    "review_accounts",
    {
      appKey: text("app_key").primaryKey(),
      communityId: uuid("community_id").notNull(),
      emailBidx: bytea("email_bidx").notNull(),
      codeHash: bytea("code_hash").notNull(),
      enabled: boolean("enabled").notNull(),
      updatedAt: tz("updated_at").notNull(),
    },
    (t) => [
      check("review_accounts_app_key", sql`${t.appKey} ~ '^[a-z0-9-]{3,40}$'`),
      check("review_accounts_email_bidx_len", sql`octet_length(${t.emailBidx}) = 32`),
      check("review_accounts_code_hash_len", sql`octet_length(${t.codeHash}) = 32`),
    ],
  );

  return {
    users,
    identityKeys,
    otpChallenges,
    passkeyCredentials,
    passkeyChallenges,
    sessions,
    operatorGrants,
    operatorEvents,
    invitationEmails,
    totpCredentials,
    backupCodes,
    secondFactorEvents,
    supportResetRecords,
    setupCodes,
    supportHandoffs,
    sessionEvents,
    emailChanges,
    reviewAccounts,
  };
}
