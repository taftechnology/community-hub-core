CREATE TABLE "app"."certificate_request_keys" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"wrapped" "bytea" NOT NULL,
	"key_version" text NOT NULL,
	"parent_key_id" uuid NOT NULL,
	CONSTRAINT "certificate_request_keys_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "certificate_request_keys_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "certificate_request_keys_request_unique" UNIQUE("org_id","request_id"),
	CONSTRAINT "certificate_request_keys_key_version" CHECK ("app"."certificate_request_keys"."key_version" = '1')
);
--> statement-breakpoint
ALTER TABLE "app"."certificate_request_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."certificate_requests" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"reference_no" text NOT NULL,
	"contact_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"is_child" boolean NOT NULL,
	"document_type" "bytea",
	"details" "bytea",
	"child_details" "bytea",
	"delivery_method" text NOT NULL,
	"status" text NOT NULL,
	"estimated_days" integer NOT NULL,
	"file_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "certificate_requests_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "certificate_requests_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "certificate_requests_reference_unique" UNIQUE("org_id","community_id","reference_no"),
	CONSTRAINT "certificate_requests_file_unique" UNIQUE("org_id","community_id","file_id"),
	CONSTRAINT "certificate_requests_reference_shape" CHECK ("app"."certificate_requests"."reference_no" ~ '^REQ-[A-Z0-9]{6}$'),
	CONSTRAINT "certificate_requests_status" CHECK ("app"."certificate_requests"."status" in ('PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED', 'REJECTED')),
	CONSTRAINT "certificate_requests_delivery" CHECK ("app"."certificate_requests"."delivery_method" in ('EMAIL', 'PICKUP')),
	CONSTRAINT "certificate_requests_estimated_days" CHECK ("app"."certificate_requests"."estimated_days" between 0 and 365),
	CONSTRAINT "certificate_requests_child_shape" CHECK (("app"."certificate_requests"."is_child" = false and "app"."certificate_requests"."document_type" is not null and "app"."certificate_requests"."details" is not null and "app"."certificate_requests"."child_details" is null) or ("app"."certificate_requests"."is_child" = true and "app"."certificate_requests"."child_details" is not null and "app"."certificate_requests"."document_type" is null and "app"."certificate_requests"."details" is null)),
	CONSTRAINT "certificate_requests_completed_file" CHECK ("app"."certificate_requests"."status" <> 'COMPLETED' or "app"."certificate_requests"."file_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."certificate_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose_content_type";--> statement-breakpoint
-- Validating a key reads app.files, whose policy casts the tenant settings to uuid. Both new tables are empty, so a nil scope for these statements lets the checks run.
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);
--> statement-breakpoint
ALTER TABLE "app"."certificate_request_keys" ADD CONSTRAINT "certificate_request_keys_request_fk" FOREIGN KEY ("org_id","community_id","request_id") REFERENCES "app"."certificate_requests"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."certificate_requests" ADD CONSTRAINT "certificate_requests_contact_fk" FOREIGN KEY ("org_id","contact_id") REFERENCES "app"."persons"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."certificate_requests" ADD CONSTRAINT "certificate_requests_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);
--> statement-breakpoint
CREATE INDEX "certificate_requests_newest_idx" ON "app"."certificate_requests" USING btree ("org_id","community_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "certificate_requests_contact_idx" ON "app"."certificate_requests" USING btree ("org_id","community_id","contact_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "certificate_requests_status_idx" ON "app"."certificate_requests" USING btree ("org_id","community_id","status");--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage', 'certifications.manage'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo', 'mobile_home_picture', 'certificate_pdf'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" in ('bulletin_pdf', 'certificate_pdf') and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" in ('community_logo', 'mobile_home_picture') and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."certificate_request_keys" AS PERMISSIVE FOR ALL TO public USING ("app"."certificate_request_keys"."org_id" = current_setting('app.org_id')::uuid and "app"."certificate_request_keys"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."certificate_request_keys"."org_id" = current_setting('app.org_id')::uuid and "app"."certificate_request_keys"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."certificate_requests" AS PERMISSIVE FOR ALL TO public USING ("app"."certificate_requests"."org_id" = current_setting('app.org_id')::uuid and "app"."certificate_requests"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."certificate_requests"."org_id" = current_setting('app.org_id')::uuid and "app"."certificate_requests"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
ALTER TABLE "app"."certificate_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."certificate_request_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The app role reads, inserts and deletes. It updates only the four columns staff change; the sealed columns, the flag, the contact and the account are never updated, and the keys table is never updated.
REVOKE UPDATE, TRUNCATE ON TABLE app.certificate_requests FROM app;
--> statement-breakpoint
GRANT UPDATE (status, estimated_days, file_id, updated_at) ON app.certificate_requests TO app;
--> statement-breakpoint
REVOKE UPDATE, TRUNCATE ON TABLE app.certificate_request_keys FROM app;
--> statement-breakpoint
-- The second wall behind the column grants: even the owner role cannot change what decided who may read a request.
CREATE OR REPLACE FUNCTION app.certificate_requests_sealed_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF NEW.is_child IS DISTINCT FROM OLD.is_child
    OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.document_type IS DISTINCT FROM OLD.document_type
    OR NEW.details IS DISTINCT FROM OLD.details
    OR NEW.child_details IS DISTINCT FROM OLD.child_details THEN
    RAISE EXCEPTION 'a certificate request keeps its requester, its flag and its sealed fields'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.certificate_requests_sealed_guard() OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.certificate_requests_sealed_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER certificate_requests_sealed_guard
BEFORE UPDATE ON app.certificate_requests
FOR EACH ROW EXECUTE FUNCTION app.certificate_requests_sealed_guard();
--> statement-breakpoint
-- A contact's certificate requests go with the contact (ADR 0042 point 6). The two bodies are copied from their latest versions (app.self_delete_member from 0052_member_sign_in.sql, app.purge_deleted_persons from 0055_family_records_children.sql, which also purges hidden children) with one added step before the contact is deleted. Owner, search path and grants are unchanged.
CREATE OR REPLACE FUNCTION app.self_delete_member(p_user uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_org_id text;
  v_community_id text;
  v_org_uuid uuid;
  v_community_uuid uuid;
  v_person uuid;
  v_household uuid;
BEGIN
  v_org_id := current_setting('app.org_id', true);
  v_community_id := current_setting('app.community_id', true);

  IF v_org_id IS NULL OR v_org_id = '' OR v_community_id IS NULL OR v_community_id = '' THEN
    RAISE EXCEPTION 'tenant scope required';
  END IF;

  IF p_user IS NULL THEN
    RAISE EXCEPTION 'p_user is required';
  END IF;

  v_org_uuid := v_org_id::uuid;
  v_community_uuid := v_community_id::uuid;

  IF EXISTS (
    SELECT 1 FROM app.organisation_role_grants g
    WHERE g.org_id = v_org_uuid AND g.user_id = p_user
  ) OR EXISTS (
    SELECT 1 FROM app.community_role_grants g
    WHERE g.org_id = v_org_uuid AND g.user_id = p_user
  ) THEN
    RAISE EXCEPTION 'staff_account';
  END IF;

  SELECT ul.person_id
  INTO v_person
  FROM app.user_links ul
  WHERE ul.org_id = v_org_uuid
    AND ul.community_id = v_community_uuid
    AND ul.user_id = p_user;

  IF v_person IS NULL THEN
    RAISE EXCEPTION 'not_linked';
  END IF;

  SELECT p.household_id
  INTO v_household
  FROM app.persons p
  WHERE p.org_id = v_org_uuid
    AND p.community_id = v_community_uuid
    AND p.id = v_person
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM app.guardian_links gl
    JOIN app.persons child
      ON child.org_id = gl.org_id
     AND child.id = gl.child_person_id
    WHERE gl.org_id = v_org_uuid
      AND gl.community_id = v_community_uuid
      AND gl.guardian_person_id = v_person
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
          AND other_gl.guardian_person_id <> v_person
          AND other_g.deleted_at IS NULL
      )
  ) THEN
    RAISE EXCEPTION 'sole_guardian';
  END IF;

  -- Certificate requests (ADR 0042 point 6): the PDFs are marked discarded for the files sweep, then the requests go, their keys with them (cascade). The requests reference the contact with RESTRICT, so this has to run before the contact is deleted.
  UPDATE app.files
  SET status = 'discarded',
      updated_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id IN (
      SELECT cr.file_id
      FROM app.certificate_requests cr
      WHERE cr.org_id = v_org_uuid
        AND cr.community_id = v_community_uuid
        AND cr.contact_id = v_person
        AND cr.file_id IS NOT NULL
    );

  DELETE FROM app.certificate_requests
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND contact_id = v_person;

  DELETE FROM app.group_members
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.guardian_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND (guardian_person_id = v_person OR child_person_id = v_person);

  DELETE FROM app.person_tag_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.person_activity
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.life_events
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.event_rsvps
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.form_submissions
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  UPDATE app.invitations
  SET status = 'void',
      person_id = null,
      closed_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person
    AND status = 'pending';

  UPDATE app.invitations
  SET person_id = null
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person
    AND status IN ('accepted', 'revoked', 'void');

  DELETE FROM app.user_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND user_id = p_user;

  DELETE FROM app.persons
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id = v_person;

  IF v_household IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM app.persons p
    WHERE p.org_id = v_org_uuid
      AND p.community_id = v_community_uuid
      AND p.household_id = v_household
  ) THEN
    DELETE FROM app.guardian_links
    WHERE org_id = v_org_uuid
      AND community_id = v_community_uuid
      AND household_id = v_household;

    DELETE FROM app.household_keys
    WHERE org_id = v_org_uuid
      AND community_id = v_community_uuid
      AND household_id = v_household;

    DELETE FROM app.households
    WHERE org_id = v_org_uuid
      AND community_id = v_community_uuid
      AND id = v_household;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM app.user_links ul
    WHERE ul.org_id = v_org_uuid
      AND ul.user_id = p_user
  ) THEN
    DELETE FROM app.organisation_members
    WHERE org_id = v_org_uuid
      AND user_id = p_user;
  END IF;

  RETURN app.member_account_in_use(p_user);
END;
$$;
--> statement-breakpoint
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

  -- Certificate requests (ADR 0042 point 6): the PDFs are marked discarded for the files sweep, then the requests go, their keys with them (cascade).
  UPDATE app.files
  SET status = 'discarded',
      updated_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id IN (
      SELECT cr.file_id
      FROM app.certificate_requests cr
      WHERE cr.org_id = v_org_uuid
        AND cr.community_id = v_community_uuid
        AND cr.contact_id = ANY(v_target_ids)
        AND cr.file_id IS NOT NULL
    );

  DELETE FROM app.certificate_requests
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND contact_id = ANY(v_target_ids);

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
-- Recovery note: expand only. The two tables are new and unused by the code deployed before this change; a later migration drops them once the code that uses them is gone and their rows are deleted (they hold personal data, so dropping without an export loses them; restore is from backup). Re-create custom_role_permissions_permission without 'certifications.manage' only after deleting custom_role_permissions rows that hold it. Re-create files_purpose and files_purpose_content_type without 'certificate_pdf' only after no files row has that purpose. To restore the old bodies of app.self_delete_member and app.purge_deleted_persons, CREATE OR REPLACE them from 0052_member_sign_in.sql and 0055_family_records_children.sql (not 0045_forms.sql, which would stop purging hidden children), only once app.certificate_requests rows for contacts are gone or the table is dropped, because the old bodies would fail on a contact that still has a request (RESTRICT). Drop the trigger certificate_requests_sealed_guard and its function with the table.
