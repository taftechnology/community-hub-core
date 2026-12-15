CREATE TABLE "app"."form_recipients" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"form_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "form_recipients_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "form_recipients_form_user_unique" UNIQUE("org_id","form_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "app"."form_recipients" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."form_submission_keys" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"wrapped" "bytea" NOT NULL,
	"key_version" text NOT NULL,
	"parent_key_id" uuid NOT NULL,
	CONSTRAINT "form_submission_keys_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "form_submission_keys_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "form_submission_keys_submission_unique" UNIQUE("org_id","submission_id"),
	CONSTRAINT "form_submission_keys_key_version" CHECK ("app"."form_submission_keys"."key_version" = '1')
);
--> statement-breakpoint
ALTER TABLE "app"."form_submission_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."form_submissions" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"form_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"token" uuid NOT NULL,
	"is_minor" boolean NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"person_id" uuid,
	"answers" "bytea",
	"answers_restricted" "bytea",
	"child_answers" "bytea",
	"submitter_email_bidx" "bytea",
	"submitter_phone_bidx" "bytea",
	CONSTRAINT "form_submissions_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "form_submissions_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "form_submissions_token_unique" UNIQUE("org_id","form_id","token"),
	CONSTRAINT "form_submissions_reference_unique" UNIQUE("org_id","community_id","reference"),
	CONSTRAINT "form_submissions_child_blob" CHECK ("app"."form_submissions"."is_minor" = ("app"."form_submissions"."child_answers" is not null)),
	CONSTRAINT "form_submissions_minor_clear" CHECK (not "app"."form_submissions"."is_minor" or ("app"."form_submissions"."answers" is null and "app"."form_submissions"."answers_restricted" is null and "app"."form_submissions"."submitter_email_bidx" is null and "app"."form_submissions"."submitter_phone_bidx" is null and "app"."form_submissions"."person_id" is null)),
	CONSTRAINT "form_submissions_adult_answers" CHECK ("app"."form_submissions"."is_minor" or "app"."form_submissions"."answers" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."form_submissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."form_versions" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"form_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"state" text NOT NULL,
	"definition" jsonb NOT NULL,
	"settings" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "form_versions_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "form_versions_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "form_versions_number_unique" UNIQUE("org_id","form_id","number"),
	CONSTRAINT "form_versions_state" CHECK ("app"."form_versions"."state" in ('draft', 'published', 'retired'))
);
--> statement-breakpoint
ALTER TABLE "app"."form_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."forms" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"status" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "forms_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "forms_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "forms_slug_unique" UNIQUE("org_id","community_id","slug"),
	CONSTRAINT "forms_slug_shape" CHECK ("app"."forms"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	CONSTRAINT "forms_slug_len" CHECK (char_length("app"."forms"."slug") between 1 and 80),
	CONSTRAINT "forms_title_len" CHECK (char_length("app"."forms"."title") between 1 and 120),
	CONSTRAINT "forms_description_len" CHECK ("app"."forms"."description" is null or char_length("app"."forms"."description") <= 1000),
	CONSTRAINT "forms_status" CHECK ("app"."forms"."status" in ('draft', 'active', 'inactive', 'archived'))
);
--> statement-breakpoint
ALTER TABLE "app"."forms" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."public_rate_limits" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"key_hash" "bytea" NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "public_rate_limits_org_id_community_id_scope_key_hash_window_start_pk" PRIMARY KEY("org_id","community_id","scope","key_hash","window_start"),
	CONSTRAINT "public_rate_limits_key_hash_len" CHECK (octet_length("app"."public_rate_limits"."key_hash") = 32),
	CONSTRAINT "public_rate_limits_count" CHECK ("app"."public_rate_limits"."count" >= 1)
);
--> statement-breakpoint
ALTER TABLE "app"."public_rate_limits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."public_site_origins" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"origin" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "public_site_origins_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "public_site_origins_origin_unique" UNIQUE("org_id","community_id","origin"),
	CONSTRAINT "public_site_origins_shape" CHECK ("app"."public_site_origins"."origin" ~ '^https://[a-z0-9.-]+(:[0-9]+)?$'),
	CONSTRAINT "public_site_origins_len" CHECK (char_length("app"."public_site_origins"."origin") <= 200)
);
--> statement-breakpoint
ALTER TABLE "app"."public_site_origins" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."form_recipients" ADD CONSTRAINT "form_recipients_form_fk" FOREIGN KEY ("org_id","community_id","form_id") REFERENCES "app"."forms"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."form_submission_keys" ADD CONSTRAINT "form_submission_keys_submission_fk" FOREIGN KEY ("org_id","community_id","submission_id") REFERENCES "app"."form_submissions"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."form_submissions" ADD CONSTRAINT "form_submissions_form_fk" FOREIGN KEY ("org_id","community_id","form_id") REFERENCES "app"."forms"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."form_submissions" ADD CONSTRAINT "form_submissions_version_fk" FOREIGN KEY ("org_id","community_id","version_id") REFERENCES "app"."form_versions"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."form_submissions" ADD CONSTRAINT "form_submissions_person_fk" FOREIGN KEY ("org_id","person_id") REFERENCES "app"."persons"("org_id","id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "app"."form_versions" ADD CONSTRAINT "form_versions_form_fk" FOREIGN KEY ("org_id","community_id","form_id") REFERENCES "app"."forms"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "form_submissions_inbox_idx" ON "app"."form_submissions" USING btree ("org_id","community_id","submitted_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "form_submissions_form_idx" ON "app"."form_submissions" USING btree ("org_id","community_id","form_id","submitted_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "form_submissions_email_idx" ON "app"."form_submissions" USING btree ("org_id","community_id","submitter_email_bidx");--> statement-breakpoint
CREATE INDEX "form_submissions_phone_idx" ON "app"."form_submissions" USING btree ("org_id","community_id","submitter_phone_bidx");--> statement-breakpoint
CREATE UNIQUE INDEX "form_versions_one_per_state" ON "app"."form_versions" USING btree ("org_id","form_id","state") WHERE "app"."form_versions"."state" in ('draft', 'published');--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."form_recipients" AS PERMISSIVE FOR ALL TO public USING ("app"."form_recipients"."org_id" = current_setting('app.org_id')::uuid and "app"."form_recipients"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."form_recipients"."org_id" = current_setting('app.org_id')::uuid and "app"."form_recipients"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."form_submission_keys" AS PERMISSIVE FOR ALL TO public USING ("app"."form_submission_keys"."org_id" = current_setting('app.org_id')::uuid and "app"."form_submission_keys"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."form_submission_keys"."org_id" = current_setting('app.org_id')::uuid and "app"."form_submission_keys"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."form_submissions" AS PERMISSIVE FOR ALL TO public USING ("app"."form_submissions"."org_id" = current_setting('app.org_id')::uuid and "app"."form_submissions"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."form_submissions"."org_id" = current_setting('app.org_id')::uuid and "app"."form_submissions"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."form_versions" AS PERMISSIVE FOR ALL TO public USING ("app"."form_versions"."org_id" = current_setting('app.org_id')::uuid and "app"."form_versions"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."form_versions"."org_id" = current_setting('app.org_id')::uuid and "app"."form_versions"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."forms" AS PERMISSIVE FOR ALL TO public USING ("app"."forms"."org_id" = current_setting('app.org_id')::uuid and "app"."forms"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."forms"."org_id" = current_setting('app.org_id')::uuid and "app"."forms"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."public_rate_limits" AS PERMISSIVE FOR ALL TO public USING ("app"."public_rate_limits"."org_id" = current_setting('app.org_id')::uuid and "app"."public_rate_limits"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."public_rate_limits"."org_id" = current_setting('app.org_id')::uuid and "app"."public_rate_limits"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."public_site_origins" AS PERMISSIVE FOR ALL TO public USING ("app"."public_site_origins"."org_id" = current_setting('app.org_id')::uuid and "app"."public_site_origins"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."public_site_origins"."org_id" = current_setting('app.org_id')::uuid and "app"."public_site_origins"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
ALTER TABLE "app"."forms" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."form_versions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."form_submissions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."form_submission_keys" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."form_recipients" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."public_site_origins" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."public_rate_limits" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export'));--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.purge_deleted_persons(p_limit integer)
RETURNS SETOF uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_org_id text;
  v_community_id text;
  v_org_uuid uuid;
  v_community_uuid uuid;
  v_target_ids uuid[];
BEGIN
  v_org_id := current_setting('app.org_id', true);
  v_community_id := current_setting('app.community_id', true);

  IF v_org_id IS NULL OR v_org_id = '' OR v_community_id IS NULL OR v_community_id = '' THEN
    RAISE EXCEPTION 'tenant scope required';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
    RAISE EXCEPTION 'limit must be between 1 and 50';
  END IF;

  v_org_uuid := v_org_id::uuid;
  v_community_uuid := v_community_id::uuid;

  SELECT coalesce(array_agg(p.id ORDER BY p.deleted_at ASC, p.id ASC), '{}')
  INTO v_target_ids
  FROM (
    SELECT p.id, p.deleted_at
    FROM app.persons p
    WHERE p.org_id = v_org_uuid
      AND p.community_id = v_community_uuid
      AND p.is_minor = false
      AND p.deleted_at <= now() - interval '720 hours'
      AND NOT EXISTS (
        SELECT 1
        FROM app.user_links ul
        WHERE ul.org_id = v_org_uuid
          AND ul.community_id = v_community_uuid
          AND ul.person_id = p.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM app.invitations inv
        WHERE inv.org_id = v_org_uuid
          AND inv.community_id = v_community_uuid
          AND inv.person_id = p.id
          AND inv.status = 'pending'
          AND inv.expires_at > now()
      )
      AND NOT EXISTS (
        SELECT 1
        FROM app.guardian_links gl
        JOIN app.persons child
          ON child.org_id = gl.org_id
         AND child.id = gl.child_person_id
        WHERE gl.org_id = v_org_uuid
          AND gl.community_id = v_community_uuid
          AND gl.guardian_person_id = p.id
          AND child.is_minor = true
          AND NOT EXISTS (
            SELECT 1
            FROM app.guardian_links other_gl
            JOIN app.persons other_g
              ON other_g.org_id = other_gl.org_id
             AND other_g.id = other_gl.guardian_person_id
            WHERE other_gl.org_id = v_org_uuid
              AND other_gl.community_id = v_community_uuid
              AND other_gl.child_person_id = gl.child_person_id
              AND other_gl.guardian_person_id <> p.id
              AND other_g.deleted_at IS NULL
          )
      )
    ORDER BY p.deleted_at ASC, p.id ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  ) p;

  IF cardinality(v_target_ids) = 0 THEN
    RETURN;
  END IF;

  DELETE FROM app.group_members
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  DELETE FROM app.guardian_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND (guardian_person_id = ANY(v_target_ids) OR child_person_id = ANY(v_target_ids));

  DELETE FROM app.person_tag_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  DELETE FROM app.person_activity
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  DELETE FROM app.life_events
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  DELETE FROM app.event_rsvps
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  DELETE FROM app.form_submissions
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  UPDATE app.invitations
  SET status = 'void',
      person_id = null,
      closed_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids)
    AND status = 'pending'
    AND expires_at <= now();

  UPDATE app.invitations
  SET person_id = null
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids)
    AND status IN ('accepted', 'revoked', 'void');

  DELETE FROM app.persons
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id = ANY(v_target_ids);

  RETURN QUERY
  SELECT unnest(v_target_ids);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_deleted_persons(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_deleted_persons(integer) TO app;
--> statement-breakpoint
-- Recovery note: expand only. The seven tables are new and unused by the code that is deployed before this change: a later migration drops them, only after the code that uses them is gone and after their rows are deleted (form_submissions hold personal data: dropping without an export loses them; restore is from backup). Re-creating custom_role_permissions_permission without 'forms.manage', 'enquiries.view' and 'enquiries.export' undoes the permission change, and only after deleting any custom_role_permissions rows that hold them. To restore the old body of app.purge_deleted_persons, CREATE OR REPLACE it from 0039_events.sql, only once app.form_submissions rows for contacts are gone or the table is dropped, because the old body would fail on a contact that still has a submission.
