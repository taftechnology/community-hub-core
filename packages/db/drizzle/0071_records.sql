-- Records (spec docs/specs/2026-12-27-records.md, plan task 1). Expand only.
--
-- Two new tables, app.records and app.record_documents, each with org_id, community_id, RLS and FORCE RLS. The files purpose checks gain record_document, the custom-role permission check gains records.manage, and one SECURITY DEFINER function lists the communities the reminder timer has to look at.
--> statement-breakpoint
CREATE TABLE "app"."record_documents" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"name" "bytea" NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "record_documents_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "record_documents_file_id_unique" UNIQUE("file_id")
);
--> statement-breakpoint
ALTER TABLE "app"."record_documents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."record_documents" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."records" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"due_date" date NOT NULL,
	"notify_before_days" integer NOT NULL,
	"remind_on" date GENERATED ALWAYS AS (due_date - notify_before_days) STORED,
	"auto_renewal" boolean NOT NULL,
	"closed_as" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"reminded_at" timestamp with time zone,
	"reminder_next_at" timestamp with time zone,
	"reminder_attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "records_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "records_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "records_title" CHECK (char_length("app"."records"."title") between 1 and 255),
	CONSTRAINT "records_notify_before_days" CHECK ("app"."records"."notify_before_days" between 0 and 365),
	CONSTRAINT "records_closed_as" CHECK ("app"."records"."closed_as" in ('completed', 'renewed')),
	CONSTRAINT "records_reminder_attempts" CHECK ("app"."records"."reminder_attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose_content_type";--> statement-breakpoint
-- Validating these keys reads the referenced tables, whose policies cast the tenant settings to uuid. Both new tables are empty, so a nil scope for these statements lets the checks run (precedent: 0061).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);
--> statement-breakpoint
ALTER TABLE "app"."record_documents" ADD CONSTRAINT "record_documents_record_fk" FOREIGN KEY ("org_id","community_id","record_id") REFERENCES "app"."records"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."record_documents" ADD CONSTRAINT "record_documents_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);
--> statement-breakpoint
CREATE INDEX "record_documents_record_idx" ON "app"."record_documents" USING btree ("org_id","community_id","record_id");--> statement-breakpoint
CREATE INDEX "record_documents_newest_idx" ON "app"."record_documents" USING btree ("org_id","community_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "records_newest_idx" ON "app"."records" USING btree ("org_id","community_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage', 'certifications.manage', 'broadcasts.send', 'records.manage'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo', 'mobile_home_picture', 'event_picture', 'certificate_pdf', 'form_attachment', 'life_event_photo', 'record_document'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" in ('bulletin_pdf', 'certificate_pdf') and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" in ('community_logo', 'mobile_home_picture') and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')) or ("app"."files"."purpose" in ('event_picture', 'life_event_photo') and "app"."files"."content_type" = 'image/jpeg') or ("app"."files"."purpose" = 'form_attachment' and "app"."files"."content_type" in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv')) or ("app"."files"."purpose" = 'record_document' and "app"."files"."content_type" in ('application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'image/jpeg', 'image/png')));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."record_documents" AS PERMISSIVE FOR ALL TO public USING ("app"."record_documents"."org_id" = current_setting('app.org_id')::uuid and "app"."record_documents"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."record_documents"."org_id" = current_setting('app.org_id')::uuid and "app"."record_documents"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."records" AS PERMISSIVE FOR ALL TO public USING ("app"."records"."org_id" = current_setting('app.org_id')::uuid and "app"."records"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."records"."org_id" = current_setting('app.org_id')::uuid and "app"."records"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
-- The app role reads, inserts and deletes. It updates only a record's editable fields and the reminder's state; a document is never updated.
REVOKE UPDATE, TRUNCATE ON TABLE app.records, app.record_documents FROM app;
--> statement-breakpoint
GRANT UPDATE (version, title, due_date, notify_before_days, auto_renewal, closed_as, updated_at, reminded_at, reminder_next_at, reminder_attempts) ON app.records TO app;
--> statement-breakpoint
GRANT DELETE ON TABLE app.records, app.record_documents TO app;
--> statement-breakpoint
CREATE POLICY "records_definer_read" ON "app"."records" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
-- The communities the reminder timer looks at, by id after p_after. It answers ids only. The dates are a day wide on each side of UTC today, so the service decides by the community's own day and hour.
CREATE FUNCTION app.due_record_communities(p_limit integer, p_after uuid)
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
  SELECT DISTINCT r.org_id, r.community_id
  FROM app.records r
  WHERE r.closed_as IS NULL
    AND r.reminded_at IS NULL
    AND r.reminder_attempts < 5
    AND (r.reminder_next_at IS NULL OR r.reminder_next_at <= now())
    AND r.remind_on <= v_today + 1
    AND r.due_date >= v_today - 1
    AND (p_after IS NULL OR r.community_id > p_after)
  ORDER BY r.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.due_record_communities(integer, uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.due_record_communities(integer, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.due_record_communities(integer, uuid) TO app;
-- Recovery note: expand only. The two tables are new and unused by the code deployed before this change. Deploy the previous build: it ignores the tables and the function, opens no record document and sends no reminder. The older service cannot edit a custom role that holds records.manage (it still reads it): take the permission off such roles first. Re-create custom_role_permissions_permission without 'records.manage' only after deleting custom_role_permissions rows that hold it. Re-create files_purpose and files_purpose_content_type without 'record_document' only after no files row has that purpose. A later migration drops the function, then app.record_documents and app.records, only after their rows are deleted and their files released.
