-- Volunteers (spec docs/specs/2026-12-27-volunteers.md, ADR 0051, plan task 1). Expand only.
--
-- Three new tables, app.volunteers, app.volunteer_checks and app.volunteer_documents, each with org_id, community_id, RLS and FORCE RLS. The files purpose checks gain volunteer_document, the custom-role permission check gains volunteers.manage, the person_activity kind check gains four volunteer kinds, and one SECURITY DEFINER function lists the communities the reminder timer has to look at.
--> statement-breakpoint
CREATE TABLE "app"."volunteer_checks" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"volunteer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"state" text,
	"number" "bytea",
	"checked_person" "bytea" NOT NULL,
	"result" text NOT NULL,
	"checked_on" date NOT NULL,
	"expires_on" date,
	"recorded_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"soon_reminded_at" timestamp with time zone,
	"expired_reminded_at" timestamp with time zone,
	"reminder_next_at" timestamp with time zone,
	"reminder_attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "volunteer_checks_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "volunteer_checks_kind" CHECK ("app"."volunteer_checks"."kind" in ('working_with_children', 'blue_card', 'ochre_card', 'vulnerable_people', 'police', 'other')),
	CONSTRAINT "volunteer_checks_state" CHECK (("app"."volunteer_checks"."state" is null and "app"."volunteer_checks"."kind" = 'police') or ("app"."volunteer_checks"."state" is not null and "app"."volunteer_checks"."state" in ('ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA'))),
	CONSTRAINT "volunteer_checks_result" CHECK ("app"."volunteer_checks"."result" in ('cleared', 'in_progress', 'not_cleared', 'not_found')),
	CONSTRAINT "volunteer_checks_expiry" CHECK (case when "app"."volunteer_checks"."kind" = 'police' then "app"."volunteer_checks"."expires_on" is null when "app"."volunteer_checks"."result" = 'cleared' and "app"."volunteer_checks"."kind" <> 'other' then "app"."volunteer_checks"."expires_on" is not null else true end),
	CONSTRAINT "volunteer_checks_reminder_attempts" CHECK ("app"."volunteer_checks"."reminder_attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."volunteer_checks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."volunteer_checks" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."volunteer_documents" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"volunteer_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"name" "bytea" NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "volunteer_documents_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "volunteer_documents_file_id_unique" UNIQUE("file_id")
);
--> statement-breakpoint
ALTER TABLE "app"."volunteer_documents" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."volunteer_documents" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."volunteers" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"version" integer NOT NULL,
	"person_id" uuid,
	"birth_date" "bytea",
	"details" "bytea",
	"role_title" "bytea" NOT NULL,
	"ministry_areas" text[] NOT NULL,
	"works_with_children" boolean NOT NULL,
	"status" text NOT NULL,
	"status_changed_at" timestamp with time zone,
	"status_changed_by" uuid,
	"identity_checked_at" timestamp with time zone,
	"identity_checked_by" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "volunteers_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "volunteers_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "volunteers_person_unique" UNIQUE("org_id","community_id","person_id"),
	CONSTRAINT "volunteers_version" CHECK ("app"."volunteers"."version" >= 1),
	CONSTRAINT "volunteers_status" CHECK ("app"."volunteers"."status" in ('pending_review', 'approved', 'rejected', 'archived')),
	CONSTRAINT "volunteers_ministry_areas" CHECK (cardinality("app"."volunteers"."ministry_areas") >= 1 and "app"."volunteers"."ministry_areas" <@ array['childrens_ministry', 'youth_young_adults', 'choir_music', 'pastoral_care', 'hospitality', 'finance', 'safety', 'facilities', 'other']::text[])
);
--> statement-breakpoint
ALTER TABLE "app"."volunteers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."volunteers" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";
--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";
--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose_content_type";
--> statement-breakpoint
ALTER TABLE "app"."person_activity" DROP CONSTRAINT "person_activity_kind";
--> statement-breakpoint
-- Validating these keys reads the referenced tables, whose policies cast the tenant settings to uuid. The three new tables are empty, so a nil scope for these statements lets the checks run (precedent: 0071).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);
--> statement-breakpoint
ALTER TABLE "app"."volunteer_checks" ADD CONSTRAINT "volunteer_checks_volunteer_fk" FOREIGN KEY ("org_id","community_id","volunteer_id") REFERENCES "app"."volunteers"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."volunteer_documents" ADD CONSTRAINT "volunteer_documents_volunteer_fk" FOREIGN KEY ("org_id","community_id","volunteer_id") REFERENCES "app"."volunteers"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."volunteer_documents" ADD CONSTRAINT "volunteer_documents_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."volunteers" ADD CONSTRAINT "volunteers_person_fk" FOREIGN KEY ("org_id","person_id") REFERENCES "app"."persons"("org_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);
--> statement-breakpoint
CREATE INDEX "volunteer_checks_volunteer_idx" ON "app"."volunteer_checks" USING btree ("org_id","community_id","volunteer_id");
--> statement-breakpoint
CREATE INDEX "volunteer_documents_volunteer_idx" ON "app"."volunteer_documents" USING btree ("org_id","community_id","volunteer_id");
--> statement-breakpoint
CREATE INDEX "volunteer_documents_newest_idx" ON "app"."volunteer_documents" USING btree ("org_id","community_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "volunteers_newest_idx" ON "app"."volunteers" USING btree ("org_id","community_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage', 'certifications.manage', 'broadcasts.send', 'records.manage', 'volunteers.manage'));
--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo', 'mobile_home_picture', 'event_picture', 'certificate_pdf', 'form_attachment', 'life_event_photo', 'record_document', 'volunteer_document'));
--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" in ('bulletin_pdf', 'certificate_pdf') and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" in ('community_logo', 'mobile_home_picture') and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')) or ("app"."files"."purpose" in ('event_picture', 'life_event_photo') and "app"."files"."content_type" = 'image/jpeg') or ("app"."files"."purpose" = 'form_attachment' and "app"."files"."content_type" in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv')) or ("app"."files"."purpose" = 'record_document' and "app"."files"."content_type" in ('application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'image/jpeg', 'image/png')) or ("app"."files"."purpose" = 'volunteer_document' and "app"."files"."content_type" in ('application/pdf', 'image/jpeg', 'image/png')));
--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD CONSTRAINT "person_activity_kind" CHECK ("app"."person_activity"."kind" in ('created', 'tagged', 'untagged', 'guardian_linked', 'guardian_unlinked', 'updated', 'group_added', 'group_removed', 'group_role_changed', 'household_joined', 'household_left', 'life_event_added', 'life_event_updated', 'status_changed', 'event_rsvp', 'life_event_deleted', 'life_event_restored', 'form_submission', 'newsletter_signed_up', 'volunteer_added', 'volunteer_approved', 'volunteer_rejected', 'volunteer_archived')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "app"."person_activity" VALIDATE CONSTRAINT "person_activity_kind";
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."volunteer_checks" AS PERMISSIVE FOR ALL TO public USING ("app"."volunteer_checks"."org_id" = current_setting('app.org_id')::uuid and "app"."volunteer_checks"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."volunteer_checks"."org_id" = current_setting('app.org_id')::uuid and "app"."volunteer_checks"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."volunteer_documents" AS PERMISSIVE FOR ALL TO public USING ("app"."volunteer_documents"."org_id" = current_setting('app.org_id')::uuid and "app"."volunteer_documents"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."volunteer_documents"."org_id" = current_setting('app.org_id')::uuid and "app"."volunteer_documents"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."volunteers" AS PERMISSIVE FOR ALL TO public USING ("app"."volunteers"."org_id" = current_setting('app.org_id')::uuid and "app"."volunteers"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."volunteers"."org_id" = current_setting('app.org_id')::uuid and "app"."volunteers"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
-- The default privileges give app a full UPDATE. It updates only what a save, a status change or an identity check writes, and a check's reminder state. A document is never updated.
REVOKE UPDATE, TRUNCATE ON TABLE app.volunteers, app.volunteer_checks, app.volunteer_documents FROM app;
--> statement-breakpoint
GRANT UPDATE (version, birth_date, details, role_title, ministry_areas, works_with_children, status, status_changed_at, status_changed_by, identity_checked_at, identity_checked_by, updated_at) ON app.volunteers TO app;
--> statement-breakpoint
GRANT UPDATE (soon_reminded_at, expired_reminded_at, reminder_next_at, reminder_attempts) ON app.volunteer_checks TO app;
--> statement-breakpoint
GRANT DELETE ON TABLE app.volunteers, app.volunteer_checks, app.volunteer_documents TO app;
--> statement-breakpoint
-- A new volunteer is an adult contact of the same community that is not hidden, whatever the code does (spec 2026-12-27-volunteers, V2). A person cannot become a minor later: app has no UPDATE on persons.is_minor.
CREATE FUNCTION app.volunteers_visible_adult()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM app.persons p
    WHERE p.org_id = NEW.org_id
      AND p.community_id = NEW.community_id
      AND p.id = NEW.person_id
      AND p.is_minor = false
      AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'a volunteer needs a visible adult contact'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'volunteers_visible_adult';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.volunteers_visible_adult() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.volunteers_visible_adult() TO app;
--> statement-breakpoint
CREATE TRIGGER volunteers_visible_adult
  BEFORE INSERT ON app.volunteers
  FOR EACH ROW
  EXECUTE FUNCTION app.volunteers_visible_adult();
--> statement-breakpoint
CREATE POLICY "volunteers_definer_read" ON "app"."volunteers" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "volunteer_checks_definer_read" ON "app"."volunteer_checks" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
-- The communities the reminder timer looks at, by id after p_after. It answers ids only. It is wider than the emails: a covering, cleared check of an approved volunteer who works with children, within 31 days of its end by UTC, with an email still to send. The service decides by the community's own day and hour, which check counts, and the retries.
CREATE FUNCTION app.due_volunteer_communities(p_limit integer, p_after uuid)
RETURNS TABLE(org_id uuid, community_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'limit must be between 1 and 500';
  END IF;

  RETURN QUERY
  SELECT DISTINCT c.org_id, c.community_id
  FROM app.volunteer_checks c
  JOIN app.volunteers v
    ON v.org_id = c.org_id
   AND v.community_id = c.community_id
   AND v.id = c.volunteer_id
  WHERE v.status = 'approved'
    AND v.works_with_children
    AND v.person_id IS NOT NULL
    AND c.kind IN ('working_with_children', 'blue_card', 'ochre_card', 'vulnerable_people')
    AND c.result = 'cleared'
    AND c.expires_on <= v_today + 31
    AND c.expired_reminded_at IS NULL
    AND (c.soon_reminded_at IS NULL OR c.expires_on <= v_today)
    AND (p_after IS NULL OR c.community_id > p_after)
  ORDER BY c.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.due_volunteer_communities(integer, uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.due_volunteer_communities(integer, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.due_volunteer_communities(integer, uuid) TO app;
-- Recovery note: expand only. The three tables are new and unused by the code deployed before this change. Deploy the previous build: it ignores the tables and the functions, and reads a volunteer activity line as a line without detail. The older service cannot edit a custom role that holds volunteers.manage (it still reads it): take the permission off such roles first. Re-create custom_role_permissions_permission, files_purpose, files_purpose_content_type and person_activity_kind without the new values only after no row holds them. A later migration drops the trigger and functions, then app.volunteer_documents, app.volunteer_checks and app.volunteers, only after their rows are deleted and their files released.
