// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package. This module has no encrypted column type: the sealed fields are plain
// bytea written by the regional service under the community key.
// The fixed lists are written out in the checks here and in domain/values.ts; db/schema.test.ts
// keeps them equal.
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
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

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

// Deleted items and what belongs to them are hidden from `app` unless the transaction asked
// (ADR 0056). An unset or empty setting means no.
function shownDeleted(deletedAt: PgColumn): SQL {
  return sql`${deletedAt} is null or current_setting('app.show_deleted', true) = 'on'`;
}

function hideDeleted(shown: SQL) {
  return pgPolicy("hide_deleted", {
    as: "restrictive",
    for: "all",
    to: "app",
    using: shown,
    withCheck: shown,
  });
}

export interface VolunteersSchemaRefs {
  readonly persons: {
    readonly orgId: PgColumn;
    readonly id: PgColumn;
  };
  readonly files: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
}

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export function volunteersTables(app: PgSchema, refs: VolunteersSchemaRefs) {
  const volunteers = app
    .table(
      "volunteers",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        version: integer("version").notNull(),
        // Null once the contact is gone (ADR 0051).
        personId: uuid("person_id"),
        birthDate: bytea("birth_date"),
        details: bytea("details"),
        roleTitle: bytea("role_title").notNull(),
        ministryAreas: text("ministry_areas").array().notNull(),
        worksWithChildren: boolean("works_with_children").notNull(),
        status: text("status").notNull(),
        statusChangedAt: tz("status_changed_at"),
        statusChangedBy: uuid("status_changed_by"),
        identityCheckedAt: tz("identity_checked_at"),
        identityCheckedBy: uuid("identity_checked_by"),
        createdBy: uuid("created_by").notNull(),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
        // Both set or neither. The trigger in the migration takes only the present moment.
        deletedAt: tz("deleted_at"),
        deletedBy: uuid("deleted_by"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of the two child tables' composite foreign keys.
        unique("volunteers_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        // One contact is one volunteer in a community; volunteers without a contact do not clash.
        // A deleted volunteer does not keep the contact from being added again.
        uniqueIndex("volunteers_person_unique")
          .on(t.orgId, t.communityId, t.personId)
          .where(sql`${t.deletedAt} is null`),
        // RESTRICT: a delete path that forgets a contact's volunteer fails loudly.
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [refs.persons.orgId, refs.persons.id],
          name: "volunteers_person_fk",
        }).onDelete("restrict"),
        index("volunteers_newest_idx").on(t.orgId, t.communityId, t.createdAt.desc()),
        check("volunteers_version", sql`${t.version} >= 1`),
        check(
          "volunteers_status",
          sql`${t.status} in ('pending_review', 'approved', 'rejected', 'archived')`,
        ),
        check(
          "volunteers_ministry_areas",
          sql`cardinality(${t.ministryAreas}) >= 1 and ${t.ministryAreas} <@ array['childrens_ministry', 'youth_young_adults', 'choir_music', 'pastoral_care', 'hospitality', 'finance', 'safety', 'facilities', 'other']::text[]`,
        ),
        check("volunteers_deleted_pair", sql`(${t.deletedAt} is null) = (${t.deletedBy} is null)`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(shownDeleted(t.deletedAt)),
      ],
    )
    .enableRLS();

  const volunteerChecks = app
    .table(
      "volunteer_checks",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        volunteerId: uuid("volunteer_id").notNull(),
        kind: text("kind").notNull(),
        state: text("state"),
        number: bytea("number"),
        checkedPerson: bytea("checked_person").notNull(),
        result: text("result").notNull(),
        checkedOn: date("checked_on", { mode: "string" }).notNull(),
        expiresOn: date("expires_on", { mode: "string" }),
        recordedBy: uuid("recorded_by").notNull(),
        createdAt: tz("created_at").notNull(),
        soonRemindedAt: tz("soon_reminded_at"),
        expiredRemindedAt: tz("expired_reminded_at"),
        reminderNextAt: tz("reminder_next_at"),
        reminderAttempts: integer("reminder_attempts").notNull().default(0),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.volunteerId],
          foreignColumns: [volunteers.orgId, volunteers.communityId, volunteers.id],
          name: "volunteer_checks_volunteer_fk",
        }).onDelete("restrict"),
        index("volunteer_checks_volunteer_idx").on(t.orgId, t.communityId, t.volunteerId),
        check(
          "volunteer_checks_kind",
          sql`${t.kind} in ('working_with_children', 'blue_card', 'ochre_card', 'vulnerable_people', 'police', 'other')`,
        ),
        check(
          "volunteer_checks_state",
          sql`(${t.state} is null and ${t.kind} = 'police') or (${t.state} is not null and ${t.state} in ('ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA'))`,
        ),
        check(
          "volunteer_checks_result",
          sql`${t.result} in ('cleared', 'in_progress', 'not_cleared', 'not_found')`,
        ),
        // A police check never has an expiry date. A cleared check has one, except Other, which may.
        check(
          "volunteer_checks_expiry",
          sql`case when ${t.kind} = 'police' then ${t.expiresOn} is null when ${t.result} = 'cleared' and ${t.kind} <> 'other' then ${t.expiresOn} is not null else true end`,
        ),
        check("volunteer_checks_reminder_attempts", sql`${t.reminderAttempts} >= 0`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.volunteerId} in (select p.id from app.volunteers p)`),
      ],
    )
    .enableRLS();

  const volunteerDocuments = app
    .table(
      "volunteer_documents",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        volunteerId: uuid("volunteer_id").notNull(),
        fileId: uuid("file_id").notNull(),
        // The uploader's file name, sealed under the community key.
        name: bytea("name").notNull(),
        createdBy: uuid("created_by").notNull(),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("volunteer_documents_file_id_unique").on(t.fileId),
        // RESTRICT: a delete that forgets the documents fails instead of leaving their files.
        foreignKey({
          columns: [t.orgId, t.communityId, t.volunteerId],
          foreignColumns: [volunteers.orgId, volunteers.communityId, volunteers.id],
          name: "volunteer_documents_volunteer_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.fileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "volunteer_documents_file_fk",
        }).onDelete("restrict"),
        index("volunteer_documents_volunteer_idx").on(t.orgId, t.communityId, t.volunteerId),
        index("volunteer_documents_newest_idx").on(
          t.orgId,
          t.communityId,
          t.createdAt.desc(),
          t.id.desc(),
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.volunteerId} in (select p.id from app.volunteers p)`),
      ],
    )
    .enableRLS();

  return { volunteers, volunteerChecks, volunteerDocuments };
}
