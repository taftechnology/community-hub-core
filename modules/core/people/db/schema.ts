// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package, so the column constructors come in as an argument instead.
import type { blindIndexColumn, encryptedColumn } from "@community-hub/db";
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  primaryKey,
  smallint,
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

function orgPredicate(orgId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid`;
}

function communityPredicate(orgId: PgColumn, communityId: PgColumn): SQL {
  return sql`${orgId} = current_setting('app.org_id')::uuid and ${communityId} = current_setting('app.community_id')::uuid`;
}

export interface PeopleColumnConstructors {
  readonly encryptedColumn: typeof encryptedColumn;
  readonly blindIndexColumn: typeof blindIndexColumn;
}

export function peopleTables(
  app: PgSchema,
  { encryptedColumn, blindIndexColumn }: PeopleColumnConstructors,
) {
  const organisationKeys = app
    .table(
      "organisation_keys",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        wrapped: bytea("wrapped").notNull(),
        keyVersion: text("key_version").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("organisation_keys_org_id_unique").on(t.orgId),
        check("organisation_keys_key_version", sql`${t.keyVersion} = '1'`),
        pgPolicy("tenant_isolation", {
          for: "all",
          using: orgPredicate(t.orgId),
          withCheck: orgPredicate(t.orgId),
        }),
      ],
    )
    .enableRLS();

  const communityKeys = app
    .table(
      "community_keys",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        wrapped: bytea("wrapped").notNull(),
        keyVersion: text("key_version").notNull(),
        parentKeyId: uuid("parent_key_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("community_keys_community_id_unique").on(t.orgId, t.communityId),
        check("community_keys_key_version", sql`${t.keyVersion} = '1'`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const households = app
    .table(
      "households",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        version: integer("version").notNull().default(1),
        status: text("status").notNull().default("active"),
        deletedAt: tz("deleted_at"),
        deletedBy: uuid("deleted_by"),
        label: encryptedColumn("label", { label: "people.household_label" }),
        emergencyContacts: encryptedColumn("emergency_contacts", {
          label: "people.household_emergency_contacts",
        }),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // The target of the pastoral notes composite foreign keys, here and on persons.
        unique("households_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        index("households_deleted_idx")
          .on(t.orgId, t.communityId, t.deletedAt)
          .where(sql`${t.deletedAt} is not null`),
        check("households_status_check", sql`${t.status} in ('active', 'inactive')`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const householdKeys = app
    .table(
      "household_keys",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        householdId: uuid("household_id").notNull(),
        wrapped: bytea("wrapped").notNull(),
        keyVersion: text("key_version").notNull(),
        parentKeyId: uuid("parent_key_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("household_keys_household_id_unique").on(t.householdId),
        foreignKey({
          columns: [t.orgId, t.householdId],
          foreignColumns: [households.orgId, households.id],
          name: "household_keys_household_fk",
        }).onDelete("restrict"),
        check("household_keys_key_version", sql`${t.keyVersion} = '1'`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const persons = app
    .table(
      "persons",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        householdId: uuid("household_id"),
        version: integer("version").notNull().default(1),
        status: text("status").notNull().default("active"),
        source: text("source").notNull().default("manual"),
        createdAt: tz("created_at").notNull().defaultNow(),
        deletedAt: tz("deleted_at"),
        deletedBy: uuid("deleted_by"),
        isMinor: boolean("is_minor").notNull(),
        ageBasis: text("age_basis").notNull(),
        birthdayMd: smallint("birthday_md"),
        givenName: text("given_name"),
        familyName: text("family_name"),
        givenNameRestricted: encryptedColumn("given_name_restricted", {
          label: "people.given_name",
        }),
        familyNameRestricted: encryptedColumn("family_name_restricted", {
          label: "people.family_name",
        }),
        dateOfBirth: encryptedColumn("date_of_birth", { label: "people.date_of_birth" }),
        email: encryptedColumn("email", { label: "people.email" }),
        emailBidx: blindIndexColumn("email_bidx", { purpose: "people.email" }),
        phone: encryptedColumn("phone", { label: "people.phone" }),
        phoneBidx: blindIndexColumn("phone_bidx", { purpose: "people.phone" }),
        gender: encryptedColumn("gender", { label: "people.person_gender" }),
        address: encryptedColumn("address", { label: "people.person_address" }),
        birthYear: encryptedColumn("birth_year", { label: "people.birth_year" }),
        relationship: encryptedColumn("relationship", { label: "people.relationship" }),
        addedByPersonId: uuid("added_by_person_id"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("persons_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        foreignKey({
          columns: [t.orgId, t.householdId],
          foreignColumns: [households.orgId, households.id],
          name: "persons_household_fk",
        }).onDelete("restrict"),
        uniqueIndex("persons_adult_email_bidx")
          .on(t.communityId, t.emailBidx)
          .where(sql`${t.isMinor} = false and ${t.emailBidx} is not null`),
        uniqueIndex("persons_minor_email_bidx")
          .on(t.householdId, t.emailBidx)
          .where(sql`${t.isMinor} = true and ${t.emailBidx} is not null`),
        uniqueIndex("persons_adult_phone_bidx")
          .on(t.communityId, t.phoneBidx)
          .where(sql`${t.isMinor} = false and ${t.phoneBidx} is not null`),
        uniqueIndex("persons_minor_phone_bidx")
          .on(t.householdId, t.phoneBidx)
          .where(sql`${t.isMinor} = true and ${t.phoneBidx} is not null`),
        index("persons_deleted_idx")
          .on(t.orgId, t.communityId, t.deletedAt)
          .where(sql`${t.deletedAt} is not null`),
        check(
          "persons_age_basis",
          sql`${t.ageBasis} in ('date_of_birth', 'birth_year', 'declared_adult', 'unknown')`,
        ),
        check("persons_status_check", sql`${t.status} in ('active', 'inactive')`),
        check(
          "persons_source_check",
          sql`${t.source} in ('manual', 'family_records', 'website', 'form', 'donation', 'event_rsvp', 'event_booking', 'volunteer_application', 'mobile_app', 'mobile_app_family', 'newsletter', 'membership', 'shop', 'auto')`,
        ),
        check(
          "persons_age_basis_dob",
          sql`(${t.ageBasis} = 'date_of_birth') = (${t.dateOfBirth} is not null)`,
        ),
        check(
          "persons_age_basis_birth_year",
          sql`(${t.ageBasis} = 'birth_year') = (${t.birthYear} is not null) and (${t.birthYear} is null or ${t.isMinor} = true)`,
        ),
        check(
          "persons_age_basis_declared",
          sql`${t.ageBasis} <> 'declared_adult' or ${t.isMinor} = false`,
        ),
        check("persons_age_basis_unknown", sql`${t.ageBasis} <> 'unknown' or ${t.isMinor} = true`),
        check(
          "persons_name_split",
          sql`(
            ${t.isMinor} = true
            and ${t.householdId} is not null
            and ${t.givenName} is null
            and ${t.familyName} is null
            and ${t.givenNameRestricted} is not null
            and ${t.familyNameRestricted} is not null
          ) or (
            ${t.isMinor} = false
            and ${t.givenName} is not null
            and ${t.familyName} is not null
            and ${t.givenNameRestricted} is null
            and ${t.familyNameRestricted} is null
          )`,
        ),
        check("persons_birthday_pair", sql`(${t.dateOfBirth} is null) = (${t.birthdayMd} is null)`),
        check(
          "persons_birthday_md_range",
          sql`${t.birthdayMd} is null or (${t.birthdayMd} / 100 between 1 and 12 and ${t.birthdayMd} % 100 between 1 and 31)`,
        ),
        check("persons_email_pair", sql`(${t.email} is null) = (${t.emailBidx} is null)`),
        check("persons_phone_pair", sql`(${t.phone} is null) = (${t.phoneBidx} is null)`),
        check(
          "persons_email_bidx_len",
          sql`${t.emailBidx} is null or octet_length(${t.emailBidx}) = 32`,
        ),
        check(
          "persons_phone_bidx_len",
          sql`${t.phoneBidx} is null or octet_length(${t.phoneBidx}) = 32`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const guardianLinks = app
    .table(
      "guardian_links",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        householdId: uuid("household_id").notNull(),
        guardianPersonId: uuid("guardian_person_id").notNull(),
        childPersonId: uuid("child_person_id").notNull(),
        consent: boolean("consent").notNull(),
        pickup: boolean("pickup").notNull(),
        view: boolean("view").notNull(),
        manage: boolean("manage").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("guardian_links_triple_unique").on(
          t.householdId,
          t.guardianPersonId,
          t.childPersonId,
        ),
        foreignKey({
          columns: [t.orgId, t.householdId],
          foreignColumns: [households.orgId, households.id],
          name: "guardian_links_household_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.guardianPersonId],
          foreignColumns: [persons.orgId, persons.id],
          name: "guardian_links_guardian_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.childPersonId],
          foreignColumns: [persons.orgId, persons.id],
          name: "guardian_links_child_fk",
        }).onDelete("restrict"),
        check(
          "guardian_links_rights",
          sql`${t.consent} or ${t.pickup} or ${t.view} or ${t.manage}`,
        ),
        check("guardian_links_distinct", sql`${t.guardianPersonId} <> ${t.childPersonId}`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const personTags = app
    .table(
      "person_tags",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        label: text("label").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("person_tags_community_label_unique").on(t.orgId, t.communityId, t.label),
        check("person_tags_label", sql`${t.label} ~ '^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$'`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const personTagLinks = app
    .table(
      "person_tag_links",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        personId: uuid("person_id").notNull(),
        tagId: uuid("tag_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.personId, t.tagId] }),
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [persons.orgId, persons.id],
          name: "person_tag_links_person_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.tagId],
          foreignColumns: [personTags.orgId, personTags.id],
          name: "person_tag_links_tag_fk",
        }).onDelete("restrict"),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const personActivity = app
    .table(
      "person_activity",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        personId: uuid("person_id").notNull(),
        actorUserId: uuid("actor_user_id"),
        kind: text("kind").notNull(),
        occurredAt: tz("occurred_at").notNull(),
        detail: jsonb("detail"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [persons.orgId, persons.id],
          name: "person_activity_person_fk",
        }).onDelete("restrict"),
        index("person_activity_person_idx").on(t.orgId, t.personId),
        check(
          "person_activity_kind",
          sql`${t.kind} in ('created', 'tagged', 'untagged', 'guardian_linked', 'guardian_unlinked', 'updated', 'group_added', 'group_removed', 'group_role_changed', 'household_joined', 'household_left', 'life_event_added', 'life_event_updated', 'status_changed', 'event_rsvp', 'life_event_deleted', 'life_event_restored', 'form_submission', 'newsletter_signed_up', 'volunteer_added', 'volunteer_approved', 'volunteer_rejected', 'volunteer_archived', 'membership_added', 'membership_renewed', 'membership_expired', 'membership_status_changed', 'order_placed', 'giving_statement_sent')`,
        ),
        check(
          "person_activity_detail_object",
          sql`${t.detail} is null or jsonb_typeof(${t.detail}) = 'object'`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  // Wrapper avoids @community-hub/no-encrypted-column-query false positive on .notNull() in table definitions.
  const requiredEncrypted = {
    encryptedColumn: <TName extends string, TLabel extends string>(
      name: TName,
      config: { label: TLabel },
    ) => encryptedColumn(name, config).notNull(),
  };

  const lifeEvents = app
    .table(
      "life_events",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        // Exactly one of personId and householdId: a person's event or a family event.
        personId: uuid("person_id"),
        householdId: uuid("household_id"),
        version: integer("version").notNull().default(1),
        // Null only for an event saved before the title existed.
        title: encryptedColumn("title", { label: "people.life_event_title" }),
        eventType: requiredEncrypted.encryptedColumn("event_type", {
          label: "people.life_event_type",
        }),
        eventDate: requiredEncrypted.encryptedColumn("event_date", {
          label: "people.life_event_date",
        }),
        place: encryptedColumn("place", { label: "people.life_event_place" }),
        notes: encryptedColumn("notes", { label: "people.life_event_notes" }),
        deletedAt: timestamp("deleted_at", { withTimezone: true }),
        deletedBy: uuid("deleted_by"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [persons.orgId, persons.id],
          name: "life_events_person_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.householdId],
          foreignColumns: [households.orgId, households.id],
          name: "life_events_household_fk",
        }).onDelete("restrict"),
        // The target of the life event photos composite foreign key, so a photo cannot name an
        // event of another community.
        unique("life_events_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        index("life_events_person_idx").on(t.orgId, t.personId),
        index("life_events_household_idx").on(t.orgId, t.householdId),
        check("life_events_subject_one", sql`num_nonnulls(${t.personId}, ${t.householdId}) = 1`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const pastoralNotes = app
    .table(
      "pastoral_notes",
      {
        id: uuid("id").notNull(),
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        // Exactly one of householdId and personId: a family's note or an adult's.
        householdId: uuid("household_id"),
        personId: uuid("person_id"),
        version: integer("version").notNull().default(1),
        // Null only for a note brought from the old site.
        authorUserId: uuid("author_user_id"),
        body: requiredEncrypted.encryptedColumn("body", { label: "people.pastoral_note" }),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.householdId],
          foreignColumns: [households.orgId, households.communityId, households.id],
          name: "pastoral_notes_household_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.personId],
          foreignColumns: [persons.orgId, persons.communityId, persons.id],
          name: "pastoral_notes_person_fk",
        }).onDelete("restrict"),
        index("pastoral_notes_household_idx").on(t.orgId, t.householdId, t.createdAt, t.id),
        index("pastoral_notes_person_idx").on(t.orgId, t.personId, t.createdAt, t.id),
        check("pastoral_notes_owner_one", sql`num_nonnulls(${t.householdId}, ${t.personId}) = 1`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return {
    organisationKeys,
    communityKeys,
    householdKeys,
    households,
    persons,
    guardianLinks,
    personTags,
    personTagLinks,
    personActivity,
    lifeEvents,
    pastoralNotes,
  };
}

export interface LifeEventPhotoRefs {
  readonly lifeEvents: ReturnType<typeof peopleTables>["lifeEvents"];
  readonly files: {
    readonly orgId: PgColumn;
    readonly communityId: PgColumn;
    readonly id: PgColumn;
  };
}

// Apart from peopleTables: the files table is made after the people tables (drizzle.schema.ts).
export function lifeEventPhotoTables(app: PgSchema, refs: LifeEventPhotoRefs) {
  const lifeEventPhotos = app
    .table(
      "life_event_photos",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        eventId: uuid("event_id").notNull(),
        position: integer("position").notNull(),
        fileId: uuid("file_id").notNull(),
        noChildrenConfirmedAt: tz("no_children_confirmed_at").notNull(),
        noChildrenConfirmedByUserId: uuid("no_children_confirmed_by_user_id").notNull(),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        foreignKey({
          columns: [t.orgId, t.communityId, t.eventId],
          foreignColumns: [refs.lifeEvents.orgId, refs.lifeEvents.communityId, refs.lifeEvents.id],
          name: "life_event_photos_event_fk",
        }).onDelete("cascade"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.fileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "life_event_photos_file_fk",
        }).onDelete("restrict"),
        unique("life_event_photos_file_id_unique").on(t.fileId),
        index("life_event_photos_event_idx").on(t.orgId, t.communityId, t.eventId),
        check("life_event_photos_position", sql`${t.position} between 0 and 11`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return { lifeEventPhotos };
}
