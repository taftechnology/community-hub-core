import { sql, type SQL } from "drizzle-orm";
import {
  check,
  customType,
  foreignKey,
  integer,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type PgColumn,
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

type PersonKey = {
  orgId: PgColumn;
  id: PgColumn;
};

let personKey: PersonKey | undefined;

export function rememberPersonKey(columns: PersonKey): void {
  personKey = columns;
}

function requirePersonKey(): PersonKey {
  if (personKey === undefined) {
    throw new Error("person key is missing");
  }
  return personKey;
}

function orgPredicate(orgId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid`;
}

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

export function accessTables(app: PgSchema) {
  const persons = requirePersonKey();

  const organisationRoleGrants = app
    .table(
      "organisation_role_grants",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        userId: uuid("user_id").notNull(),
        roleKey: text("role_key").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("organisation_role_grants_user_role_unique").on(t.orgId, t.userId, t.roleKey),
        foreignKey({
          columns: [t.orgId, t.userId],
          foreignColumns: [organisationMembers.orgId, organisationMembers.userId],
          name: "organisation_role_grants_member_fk",
        }).onDelete("restrict"),
        check(
          "organisation_role_grants_role_key",
          sql`${t.roleKey} in ('org_owner', 'org_admin', 'org_billing', 'org_auditor')`,
        ),
        pgPolicy("org_isolation", {
          for: "all",
          using: orgPredicate(t.orgId),
          withCheck: orgPredicate(t.orgId),
        }),
      ],
    )
    .enableRLS();

  const customRoles = app
    .table(
      "custom_roles",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        key: text("key").notNull(),
        name: text("name"),
        description: text("description"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("custom_roles_community_key_unique").on(t.orgId, t.communityId, t.key),
        uniqueIndex("custom_roles_community_name_unique")
          .on(t.orgId, t.communityId, sql`lower(${t.name})`)
          .where(sql`${t.name} is not null`),
        check(
          "custom_roles_key",
          sql`${t.key} ~ '^[a-z][a-z0-9_]{1,31}$' and ${t.key} not in ('org_owner', 'org_admin', 'org_billing', 'org_auditor', 'community_admin', 'staff', 'finance', 'safeguarding_officer', 'volunteer_coordinator', 'content_editor', 'member', 'platform_admin', 'platform_support', 'platform_security')`,
        ),
        check(
          "custom_roles_name",
          sql`${t.name} is null or char_length(${t.name}) between 1 and 100`,
        ),
        check(
          "custom_roles_description",
          sql`${t.description} is null or char_length(${t.description}) between 1 and 500`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const communityRoleGrants = app
    .table(
      "community_role_grants",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        userId: uuid("user_id").notNull(),
        roleKey: text("role_key"),
        customRoleId: uuid("custom_role_id"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        uniqueIndex("community_role_grants_user_role_unique")
          .on(t.orgId, t.communityId, t.userId, t.roleKey)
          .where(sql`${t.roleKey} is not null`),
        uniqueIndex("community_role_grants_user_custom_unique")
          .on(t.orgId, t.communityId, t.userId, t.customRoleId)
          .where(sql`${t.customRoleId} is not null`),
        foreignKey({
          columns: [t.orgId, t.customRoleId],
          foreignColumns: [customRoles.orgId, customRoles.id],
          name: "community_role_grants_custom_role_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.userId],
          foreignColumns: [organisationMembers.orgId, organisationMembers.userId],
          name: "community_role_grants_member_fk",
        }).onDelete("restrict"),
        check(
          "community_role_grants_role_key",
          sql`${t.roleKey} is null or ${t.roleKey} in ('community_admin', 'staff', 'finance', 'safeguarding_officer', 'volunteer_coordinator', 'content_editor', 'member')`,
        ),
        check(
          "community_role_grants_one_target",
          sql`(${t.roleKey} is null) <> (${t.customRoleId} is null)`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const customRolePermissions = app
    .table(
      "custom_role_permissions",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        customRoleId: uuid("custom_role_id").notNull(),
        permission: text("permission").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.customRoleId, t.permission] }),
        foreignKey({
          columns: [t.orgId, t.customRoleId],
          foreignColumns: [customRoles.orgId, customRoles.id],
          name: "custom_role_permissions_custom_role_fk",
        }).onDelete("restrict"),
        check(
          "custom_role_permissions_permission",
          sql`${t.permission} in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage', 'certifications.manage', 'broadcasts.send', 'records.manage', 'volunteers.manage', 'membership.manage', 'commerce.manage', 'people.pastoral_notes', 'website.manage', 'website.edit')`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const userLinks = app
    .table(
      "user_links",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        userId: uuid("user_id").notNull(),
        personId: uuid("person_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("user_links_community_user_unique").on(t.orgId, t.communityId, t.userId),
        unique("user_links_community_person_unique").on(t.orgId, t.communityId, t.personId),
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [persons.orgId, persons.id],
          name: "user_links_person_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.userId],
          foreignColumns: [organisationMembers.orgId, organisationMembers.userId],
          name: "user_links_member_fk",
        }).onDelete("restrict"),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const organisationMembers = app
    .table(
      "organisation_members",
      {
        orgId: uuid("org_id").notNull(),
        userId: uuid("user_id").notNull(),
        source: text("source").notNull(),
        invitationId: uuid("invitation_id"),
        createdAt: tz("created_at").notNull(),
        status: text("status").notNull().default("active"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.userId] }),
        check(
          "organisation_members_source",
          sql`${t.source} in ('invitation', 'provision', 'backfill', 'mobile_app')`,
        ),
        check("organisation_members_status", sql`${t.status} in ('active', 'deactivated')`),
        pgPolicy("org_isolation", {
          for: "all",
          using: orgPredicate(t.orgId),
          withCheck: orgPredicate(t.orgId),
        }),
      ],
    )
    .enableRLS();

  const invitations = app
    .table(
      "invitations",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        invitedBy: uuid("invited_by").notNull(),
        tokenHash: bytea("token_hash").notNull(),
        roleKey: text("role_key"),
        customRoleId: uuid("custom_role_id"),
        personId: uuid("person_id"),
        status: text("status").notNull(),
        expiresAt: tz("expires_at").notNull(),
        resendCount: integer("resend_count").notNull(),
        lastSentAt: tz("last_sent_at").notNull(),
        acceptedUserId: uuid("accepted_user_id"),
        closedAt: tz("closed_at"),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [persons.orgId, persons.id],
          name: "invitations_person_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.customRoleId],
          foreignColumns: [customRoles.orgId, customRoles.id],
          name: "invitations_custom_role_fk",
        }).onDelete("restrict"),
        check("invitations_status", sql`${t.status} in ('pending', 'accepted', 'revoked', 'void')`),
        check(
          "invitations_role_key",
          sql`${t.roleKey} is null or ${t.roleKey} in ('org_owner', 'org_admin', 'org_billing', 'org_auditor', 'community_admin', 'staff', 'finance', 'safeguarding_officer', 'volunteer_coordinator', 'content_editor', 'member')`,
        ),
        check(
          "invitations_at_most_one_role",
          sql`${t.roleKey} is null or ${t.customRoleId} is null`,
        ),
        check(
          "invitations_role_or_contact_while_pending",
          sql`${t.status} <> 'pending' or ${t.roleKey} is not null or ${t.customRoleId} is not null or ${t.personId} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return {
    organisationRoleGrants,
    communityRoleGrants,
    customRoles,
    customRolePermissions,
    userLinks,
    organisationMembers,
    invitations,
  };
}
