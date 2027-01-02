// Type-only: drizzle-kit loads this file with require(), which cannot resolve the ESM-only
// @community-hub/db package. This module has no encrypted column: the sealed answers are plain
// bytea written by the regional service, and the two blind indexes are plain bytea columns too.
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

export interface FormsSchemaRefs {
  readonly persons: {
    readonly orgId: PgColumn;
    readonly id: PgColumn;
  };
  // core.files, injected as a type-only reference: the link table's composite foreign key.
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

export function formsTables(app: PgSchema, refs: FormsSchemaRefs) {
  const forms = app
    .table(
      "forms",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        slug: text("slug").notNull(),
        title: text("title").notNull(),
        description: text("description"),
        status: text("status").notNull(),
        // The identity user id, kept as is. No foreign key, as bulletins.author_user_id.
        // Null only for the hidden system form (system_key is set); the pair check keeps them in step.
        createdBy: uuid("created_by"),
        createdAt: tz("created_at").notNull(),
        updatedAt: tz("updated_at").notNull(),
        rowVersion: integer("row_version").notNull().default(1),
        // Marks a system form the service creates itself. Null for every staff form.
        systemKey: text("system_key"),
        // Both set or neither. The trigger in the migration takes only the present moment.
        deletedAt: tz("deleted_at"),
        deletedBy: uuid("deleted_by"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // Lets a row in another table reference its form together with the community.
        unique("forms_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        // A deleted form does not keep its address.
        uniqueIndex("forms_slug_unique")
          .on(t.orgId, t.communityId, t.slug)
          .where(sql`${t.deletedAt} is null`),
        // A plain index: NULLs are distinct, so staff forms never clash on it.
        uniqueIndex("forms_system_key_unique").on(t.orgId, t.communityId, t.systemKey),
        check("forms_system_key", sql`${t.systemKey} in ('event_rsvp')`),
        check(
          "forms_system_key_creator",
          sql`(${t.systemKey} is null) = (${t.createdBy} is not null)`,
        ),
        check("forms_slug_shape", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
        check("forms_slug_len", sql`char_length(${t.slug}) between 1 and 80`),
        check("forms_title_len", sql`char_length(${t.title}) between 1 and 120`),
        check(
          "forms_description_len",
          sql`${t.description} is null or char_length(${t.description}) <= 1000`,
        ),
        check("forms_status", sql`${t.status} in ('draft', 'active', 'inactive', 'archived')`),
        check("forms_deleted_pair", sql`(${t.deletedAt} is null) = (${t.deletedBy} is null)`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(shownDeleted(t.deletedAt)),
      ],
    )
    .enableRLS();

  const formVersions = app
    .table(
      "form_versions",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        formId: uuid("form_id").notNull(),
        number: integer("number").notNull(),
        state: text("state").notNull(),
        definition: jsonb("definition").notNull(),
        settings: jsonb("settings").notNull(),
        publishedAt: tz("published_at"),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("form_versions_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("form_versions_number_unique").on(t.orgId, t.formId, t.number),
        // At most one draft and one published version per form; retired versions are unlimited.
        uniqueIndex("form_versions_one_per_state")
          .on(t.orgId, t.formId, t.state)
          .where(sql`${t.state} in ('draft', 'published')`),
        foreignKey({
          columns: [t.orgId, t.communityId, t.formId],
          foreignColumns: [forms.orgId, forms.communityId, forms.id],
          name: "form_versions_form_fk",
        }).onDelete("restrict"),
        check("form_versions_state", sql`${t.state} in ('draft', 'published', 'retired')`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.formId} in (select p.id from app.forms p)`),
      ],
    )
    .enableRLS();

  const formSubmissions = app
    .table(
      "form_submissions",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        formId: uuid("form_id").notNull(),
        versionId: uuid("version_id").notNull(),
        reference: text("reference").notNull(),
        token: uuid("token").notNull(),
        isMinor: boolean("is_minor").notNull(),
        submittedAt: tz("submitted_at").notNull(),
        personId: uuid("person_id"),
        // Sealed JSON of the confidential answers (an adult's; always present for an adult).
        answers: bytea("answers"),
        // Sealed JSON of the restricted answers of an adult, only when one was answered.
        answersRestricted: bytea("answers_restricted"),
        // Sealed JSON of every answer of a child, under the submission's own key.
        childAnswers: bytea("child_answers"),
        // Community blind indexes, compared by equality only. Adults only.
        submitterEmailBidx: bytea("submitter_email_bidx"),
        submitterPhoneBidx: bytea("submitter_phone_bidx"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("form_submissions_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("form_submissions_token_unique").on(t.orgId, t.formId, t.token),
        // Also the index the inbox's reference search uses.
        unique("form_submissions_reference_unique").on(t.orgId, t.communityId, t.reference),
        index("form_submissions_inbox_idx").on(
          t.orgId,
          t.communityId,
          t.submittedAt.desc(),
          t.id.desc(),
        ),
        index("form_submissions_form_idx").on(
          t.orgId,
          t.communityId,
          t.formId,
          t.submittedAt.desc(),
        ),
        index("form_submissions_email_idx").on(t.orgId, t.communityId, t.submitterEmailBidx),
        index("form_submissions_phone_idx").on(t.orgId, t.communityId, t.submitterPhoneBidx),
        foreignKey({
          columns: [t.orgId, t.communityId, t.formId],
          foreignColumns: [forms.orgId, forms.communityId, forms.id],
          name: "form_submissions_form_fk",
        }).onDelete("restrict"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.versionId],
          foreignColumns: [formVersions.orgId, formVersions.communityId, formVersions.id],
          name: "form_submissions_version_fk",
        }).onDelete("restrict"),
        // Hand-edited to NOT VALID in 0045, as event_rsvps_person_fk (ADR 0020).
        foreignKey({
          columns: [t.orgId, t.personId],
          foreignColumns: [refs.persons.orgId, refs.persons.id],
          name: "form_submissions_person_fk",
        }).onDelete("restrict"),
        check("form_submissions_child_blob", sql`${t.isMinor} = (${t.childAnswers} is not null)`),
        check(
          "form_submissions_minor_clear",
          sql`not ${t.isMinor} or (${t.answers} is null and ${t.answersRestricted} is null and ${t.submitterEmailBidx} is null and ${t.submitterPhoneBidx} is null and ${t.personId} is null)`,
        ),
        check("form_submissions_adult_answers", sql`${t.isMinor} or ${t.answers} is not null`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.formId} in (select p.id from app.forms p)`),
      ],
    )
    .enableRLS();

  const formSubmissionKeys = app
    .table(
      "form_submission_keys",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        submissionId: uuid("submission_id").notNull(),
        wrapped: bytea("wrapped").notNull(),
        keyVersion: text("key_version").notNull(),
        parentKeyId: uuid("parent_key_id").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("form_submission_keys_org_community_id_unique").on(t.orgId, t.communityId, t.id),
        unique("form_submission_keys_submission_unique").on(t.orgId, t.submissionId),
        // Deleting a submission destroys its key.
        foreignKey({
          columns: [t.orgId, t.communityId, t.submissionId],
          foreignColumns: [formSubmissions.orgId, formSubmissions.communityId, formSubmissions.id],
          name: "form_submission_keys_submission_fk",
        }).onDelete("cascade"),
        check("form_submission_keys_key_version", sql`${t.keyVersion} = '1'`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(
          sql`exists (select 1 from app.form_submissions p where p.org_id = ${t.orgId} and p.id = ${t.submissionId})`,
        ),
      ],
    )
    .enableRLS();

  const formSubmissionFiles = app
    .table(
      "form_submission_files",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        // The single-use upload token, returned once to the uploader.
        id: uuid("id").notNull(),
        formId: uuid("form_id").notNull(),
        versionId: uuid("version_id").notNull(),
        fieldKey: uuid("field_key").notNull(),
        fileId: uuid("file_id").notNull(),
        // Null until the submission claims the token; a released token keeps claimed_at.
        submissionId: uuid("submission_id"),
        createdAt: tz("created_at").notNull(),
        expiresAt: tz("expires_at").notNull(),
        claimedAt: tz("claimed_at"),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        // A file has at most one link, so one upload cannot back two fields.
        unique("form_submission_files_file_unique").on(t.orgId, t.fileId),
        // One file per field per submission.
        uniqueIndex("form_submission_files_one_per_field")
          .on(t.orgId, t.submissionId, t.fieldKey)
          .where(sql`${t.submissionId} is not null`),
        index("form_submission_files_submission_idx").on(t.orgId, t.communityId, t.submissionId),
        // The per-community cap and the sweep of unused tokens.
        index("form_submission_files_unclaimed_idx")
          .on(t.orgId, t.communityId, t.createdAt)
          .where(sql`${t.submissionId} is null`),
        foreignKey({
          columns: [t.orgId, t.communityId, t.formId],
          foreignColumns: [forms.orgId, forms.communityId, forms.id],
          name: "form_submission_files_form_fk",
        }).onDelete("cascade"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.versionId],
          foreignColumns: [formVersions.orgId, formVersions.communityId, formVersions.id],
          name: "form_submission_files_version_fk",
        }).onDelete("cascade"),
        foreignKey({
          columns: [t.orgId, t.communityId, t.fileId],
          foreignColumns: [refs.files.orgId, refs.files.communityId, refs.files.id],
          name: "form_submission_files_file_fk",
        }).onDelete("cascade"),
        // The column list (submission_id only) is written by hand in the migration; see the
        // migration's comment and the catalogue test. Drizzle cannot express it.
        foreignKey({
          columns: [t.orgId, t.communityId, t.submissionId],
          foreignColumns: [formSubmissions.orgId, formSubmissions.communityId, formSubmissions.id],
          name: "form_submission_files_submission_fk",
        }),
        check(
          "form_submission_files_claimed",
          sql`${t.submissionId} is null or ${t.claimedAt} is not null`,
        ),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.formId} in (select p.id from app.forms p)`),
      ],
    )
    .enableRLS();

  const formRecipients = app
    .table(
      "form_recipients",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        formId: uuid("form_id").notNull(),
        // The identity user id, kept as is. No foreign key; the address is read at send time.
        userId: uuid("user_id").notNull(),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("form_recipients_form_user_unique").on(t.orgId, t.formId, t.userId),
        foreignKey({
          columns: [t.orgId, t.communityId, t.formId],
          foreignColumns: [forms.orgId, forms.communityId, forms.id],
          name: "form_recipients_form_fk",
        }).onDelete("restrict"),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
        hideDeleted(sql`${t.formId} in (select p.id from app.forms p)`),
      ],
    )
    .enableRLS();

  const publicSiteOrigins = app
    .table(
      "public_site_origins",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        id: uuid("id").notNull(),
        origin: text("origin").notNull(),
        createdAt: tz("created_at").notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.orgId, t.id] }),
        unique("public_site_origins_origin_unique").on(t.orgId, t.communityId, t.origin),
        check("public_site_origins_shape", sql`${t.origin} ~ '^https://[a-z0-9.-]+(:[0-9]+)?$'`),
        check("public_site_origins_len", sql`char_length(${t.origin}) <= 200`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  const publicRateLimits = app
    .table(
      "public_rate_limits",
      {
        orgId: uuid("org_id").notNull(),
        communityId: uuid("community_id").notNull(),
        scope: text("scope").notNull(),
        // A keyed hash of the client address and community, never the address.
        keyHash: bytea("key_hash").notNull(),
        windowStart: tz("window_start").notNull(),
        count: integer("count").notNull(),
      },
      (t) => [
        primaryKey({
          columns: [t.orgId, t.communityId, t.scope, t.keyHash, t.windowStart],
        }),
        check("public_rate_limits_key_hash_len", sql`octet_length(${t.keyHash}) = 32`),
        check("public_rate_limits_count", sql`${t.count} >= 1`),
        pgPolicy("community_isolation", {
          for: "all",
          using: communityPredicate(t.orgId, t.communityId),
          withCheck: communityPredicate(t.orgId, t.communityId),
        }),
      ],
    )
    .enableRLS();

  return {
    forms,
    formVersions,
    formSubmissions,
    formSubmissionKeys,
    formSubmissionFiles,
    formRecipients,
    publicSiteOrigins,
    publicRateLimits,
  };
}
