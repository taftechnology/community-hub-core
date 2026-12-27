CREATE TABLE "app"."life_event_photos" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"file_id" uuid NOT NULL,
	"no_children_confirmed_at" timestamp with time zone NOT NULL,
	"no_children_confirmed_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "life_event_photos_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "life_event_photos_file_id_unique" UNIQUE("file_id"),
	CONSTRAINT "life_event_photos_position" CHECK ("app"."life_event_photos"."position" between 0 and 11)
);
--> statement-breakpoint
ALTER TABLE "app"."life_event_photos" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."life_event_photos" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";
--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose_content_type";
--> statement-breakpoint
ALTER TABLE "app"."life_events" ADD CONSTRAINT "life_events_org_community_id_unique" UNIQUE("org_id","community_id","id");
--> statement-breakpoint
-- Validating these keys reads the referenced tables, whose policies cast the tenant settings to uuid. The new table is empty, so a nil scope for these statements lets the checks run (precedent: 0061).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);
--> statement-breakpoint
ALTER TABLE "app"."life_event_photos" ADD CONSTRAINT "life_event_photos_event_fk" FOREIGN KEY ("org_id","community_id","event_id") REFERENCES "app"."life_events"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."life_event_photos" ADD CONSTRAINT "life_event_photos_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);
--> statement-breakpoint
CREATE INDEX "life_event_photos_event_idx" ON "app"."life_event_photos" USING btree ("org_id","community_id","event_id");
--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo', 'mobile_home_picture', 'event_picture', 'certificate_pdf', 'form_attachment', 'life_event_photo'));
--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" in ('bulletin_pdf', 'certificate_pdf') and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" in ('community_logo', 'mobile_home_picture') and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')) or ("app"."files"."purpose" in ('event_picture', 'life_event_photo') and "app"."files"."content_type" = 'image/jpeg') or ("app"."files"."purpose" = 'form_attachment' and "app"."files"."content_type" in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv')));
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."life_event_photos" AS PERMISSIVE FOR ALL TO public USING ("app"."life_event_photos"."org_id" = current_setting('app.org_id')::uuid and "app"."life_event_photos"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."life_event_photos"."org_id" = current_setting('app.org_id')::uuid and "app"."life_event_photos"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
-- The default privileges give app a full UPDATE; a save only moves a photo.
REVOKE UPDATE ON app.life_event_photos FROM app;
--> statement-breakpoint
GRANT UPDATE (position) ON app.life_event_photos TO app;
--> statement-breakpoint
-- No photo on a child's event, whatever the code does (spec 2026-12-26-life-event-photos). A family event has no person, so it passes. A person cannot become a minor later: app has no UPDATE on persons.is_minor.
CREATE FUNCTION app.life_event_photos_adult_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM app.life_events e
    JOIN app.persons p
      ON p.org_id = e.org_id
     AND p.community_id = e.community_id
     AND p.id = e.person_id
    WHERE e.org_id = NEW.org_id
      AND e.community_id = NEW.community_id
      AND e.id = NEW.event_id
      AND p.is_minor
  ) THEN
    RAISE EXCEPTION 'no photo on a minor''s life event'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'life_event_photos_adult_only';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.life_event_photos_adult_only() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.life_event_photos_adult_only() TO app;
--> statement-breakpoint
CREATE TRIGGER life_event_photos_adult_only
  BEFORE INSERT ON app.life_event_photos
  FOR EACH ROW
  EXECUTE FUNCTION app.life_event_photos_adult_only();
--> statement-breakpoint
-- However a photo row goes (a save, or the cascade from the four functions that erase life events), its file is marked for the files sweep.
CREATE FUNCTION app.life_event_photos_discard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  UPDATE app.files
  SET status = 'discarded',
      updated_at = now()
  WHERE org_id = OLD.org_id
    AND community_id = OLD.community_id
    AND id = OLD.file_id
    AND status <> 'discarded';
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.life_event_photos_discard() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.life_event_photos_discard() TO app;
--> statement-breakpoint
CREATE TRIGGER life_event_photos_discard
  AFTER DELETE ON app.life_event_photos
  FOR EACH ROW
  EXECUTE FUNCTION app.life_event_photos_discard();
-- Recovery note: expand only. The table is new and unused by the code deployed before this change. Deploy the previous build: it ignores the table, the unique key on life_events and the widened checks, and the delete trigger still marks files when an event is erased. Re-creating files_purpose and files_purpose_content_type without life_event_photo undoes the file change, and only after deleting every files row that uses it. A later migration drops the table only after its rows are deleted and their files released.
