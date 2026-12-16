DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN SELECT id, organisation_id FROM platform.communities LOOP
    PERFORM set_config('app.org_id', c.organisation_id::text, true);
    PERFORM set_config('app.community_id', c.id::text, true);

    IF EXISTS (SELECT 1 FROM app.forms WHERE org_id = c.organisation_id AND community_id = c.id AND slug = 'system-event-rsvp') THEN
      RAISE EXCEPTION 'migration 0047 refused: a form already holds the reserved slug system-event-rsvp; rename or delete it, then run the migration again';
    END IF;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
  PERFORM set_config('app.community_id', '', true);
END $$;--> statement-breakpoint
ALTER TABLE "app"."person_activity" DROP CONSTRAINT "person_activity_kind";--> statement-breakpoint
ALTER TABLE "app"."event_rsvps" ALTER COLUMN "added_by_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."forms" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."event_rsvps" ADD COLUMN "source" text DEFAULT 'staff' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."forms" ADD COLUMN "system_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "forms_system_key_unique" ON "app"."forms" USING btree ("org_id","community_id","system_key");--> statement-breakpoint
ALTER TABLE "app"."event_rsvps" ADD CONSTRAINT "event_rsvps_source" CHECK ("app"."event_rsvps"."source" in ('staff', 'public'));--> statement-breakpoint
ALTER TABLE "app"."event_rsvps" ADD CONSTRAINT "event_rsvps_source_actor" CHECK (("app"."event_rsvps"."source" = 'staff') = ("app"."event_rsvps"."added_by_user_id" is not null));--> statement-breakpoint
ALTER TABLE "app"."forms" ADD CONSTRAINT "forms_system_key" CHECK ("app"."forms"."system_key" in ('event_rsvp'));--> statement-breakpoint
ALTER TABLE "app"."forms" ADD CONSTRAINT "forms_system_key_creator" CHECK (("app"."forms"."system_key" is null) = ("app"."forms"."created_by" is not null));--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD CONSTRAINT "person_activity_kind" CHECK ("app"."person_activity"."kind" in ('created', 'tagged', 'untagged', 'guardian_linked', 'guardian_unlinked', 'updated', 'group_added', 'group_removed', 'group_role_changed', 'household_joined', 'household_left', 'life_event_added', 'life_event_updated', 'status_changed', 'event_rsvp')) NOT VALID;--> statement-breakpoint
ALTER TABLE "app"."person_activity" VALIDATE CONSTRAINT "person_activity_kind";--> statement-breakpoint
-- Recovery note: expand only. The deployed service ignores the new columns: event_rsvps.source has a default, and the widened NOT NULLs accept every existing insert. To roll back, deploy the previous build; the columns, the index and the checks stay and are ignored. Re-adding NOT NULL to app.event_rsvps.added_by_user_id or app.forms.created_by is a later contract step, and only after the public RSVPs (source = 'public') and the system forms (system_key is not null) are deleted or re-owned, because those rows hold a null there. Removing 'event_rsvp' from person_activity_kind needs the event_rsvp activity rows deleted first. The runner applies pending migrations in one transaction, so the ACCESS EXCLUSIVE locks on person_activity, event_rsvps and forms are held, scans included, until commit. NOT VALID then VALIDATE does not shorten that here.
