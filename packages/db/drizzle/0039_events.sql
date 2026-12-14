CREATE TABLE "app"."event_rsvps" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"status" text NOT NULL,
	"added_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "event_rsvps_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "event_rsvps_status" CHECK ("app"."event_rsvps"."status" in ('attending', 'maybe', 'pending', 'declined'))
);
--> statement-breakpoint
ALTER TABLE "app"."event_rsvps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."events" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"categories" text[] DEFAULT '{}' NOT NULL,
	"tags" text[] DEFAULT '{}' NOT NULL,
	"start_date" date,
	"start_time" time,
	"end_date" date,
	"end_time" time,
	"location_type" text DEFAULT 'physical' NOT NULL,
	"address" text,
	"city" text,
	"state" text,
	"postcode" text,
	"online_platform" text,
	"meeting_link" text,
	"capacity" integer,
	"require_rsvp" boolean DEFAULT true NOT NULL,
	"external_ticketing_url" text,
	"video_url" text,
	"status" text NOT NULL,
	"publish_at" timestamp with time zone,
	"views" integer DEFAULT 0 NOT NULL,
	"author_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "events_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "events_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "events_title_len" CHECK (char_length("app"."events"."title") between 1 and 255),
	CONSTRAINT "events_description_len" CHECK ("app"."events"."description" is null or char_length("app"."events"."description") <= 5000),
	CONSTRAINT "events_categories_len" CHECK (cardinality("app"."events"."categories") <= 20),
	CONSTRAINT "events_tags_len" CHECK (cardinality("app"."events"."tags") <= 20),
	CONSTRAINT "events_end_after_start" CHECK ("app"."events"."start_date" is null or "app"."events"."end_date" is null or "app"."events"."end_date" >= "app"."events"."start_date"),
	CONSTRAINT "events_location_type" CHECK ("app"."events"."location_type" in ('physical', 'online', 'hybrid')),
	CONSTRAINT "events_address_len" CHECK ("app"."events"."address" is null or char_length("app"."events"."address") <= 255),
	CONSTRAINT "events_city_len" CHECK ("app"."events"."city" is null or char_length("app"."events"."city") <= 255),
	CONSTRAINT "events_state_len" CHECK ("app"."events"."state" is null or char_length("app"."events"."state") <= 255),
	CONSTRAINT "events_postcode_len" CHECK ("app"."events"."postcode" is null or char_length("app"."events"."postcode") <= 20),
	CONSTRAINT "events_online_platform_len" CHECK ("app"."events"."online_platform" is null or char_length("app"."events"."online_platform") <= 255),
	CONSTRAINT "events_meeting_link_https" CHECK ("app"."events"."meeting_link" is null or "app"."events"."meeting_link" like 'https://%'),
	CONSTRAINT "events_meeting_link_len" CHECK ("app"."events"."meeting_link" is null or char_length("app"."events"."meeting_link") <= 2048),
	CONSTRAINT "events_capacity" CHECK ("app"."events"."capacity" is null or "app"."events"."capacity" between 1 and 100000),
	CONSTRAINT "events_external_ticketing_url_https" CHECK ("app"."events"."external_ticketing_url" is null or "app"."events"."external_ticketing_url" like 'https://%'),
	CONSTRAINT "events_external_ticketing_url_len" CHECK ("app"."events"."external_ticketing_url" is null or char_length("app"."events"."external_ticketing_url") <= 2048),
	CONSTRAINT "events_video_url_https" CHECK ("app"."events"."video_url" is null or "app"."events"."video_url" like 'https://%'),
	CONSTRAINT "events_video_url_len" CHECK ("app"."events"."video_url" is null or char_length("app"."events"."video_url") <= 2048),
	CONSTRAINT "events_status" CHECK ("app"."events"."status" in ('draft', 'published')),
	CONSTRAINT "events_publish_at" CHECK (("app"."events"."status" = 'published') = ("app"."events"."publish_at" is not null)),
	CONSTRAINT "events_published_complete" CHECK ("app"."events"."status" = 'draft' or ("app"."events"."start_date" is not null and "app"."events"."end_date" is not null and "app"."events"."description" is not null and cardinality("app"."events"."categories") >= 1)),
	CONSTRAINT "events_views" CHECK ("app"."events"."views" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."event_rsvps" ADD CONSTRAINT "event_rsvps_event_fk" FOREIGN KEY ("org_id","community_id","event_id") REFERENCES "app"."events"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."event_rsvps" ADD CONSTRAINT "event_rsvps_person_fk" FOREIGN KEY ("org_id","person_id") REFERENCES "app"."persons"("org_id","id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
CREATE UNIQUE INDEX "event_rsvps_event_person_unique" ON "app"."event_rsvps" USING btree ("org_id","event_id","person_id");--> statement-breakpoint
CREATE INDEX "event_rsvps_event_status_idx" ON "app"."event_rsvps" USING btree ("org_id","community_id","event_id","status");--> statement-breakpoint
CREATE INDEX "events_list_idx" ON "app"."events" USING btree ("org_id","community_id","start_date" DESC NULLS FIRST,"id");--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage'));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."event_rsvps" AS PERMISSIVE FOR ALL TO public USING ("app"."event_rsvps"."org_id" = current_setting('app.org_id')::uuid and "app"."event_rsvps"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."event_rsvps"."org_id" = current_setting('app.org_id')::uuid and "app"."event_rsvps"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."events" AS PERMISSIVE FOR ALL TO public USING ("app"."events"."org_id" = current_setting('app.org_id')::uuid and "app"."events"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."events"."org_id" = current_setting('app.org_id')::uuid and "app"."events"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
ALTER TABLE "app"."events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."event_rsvps" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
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
-- Recovery note: expand only. Re-creating custom_role_permissions_permission without 'events.manage' undoes the permission change, and only after deleting any custom_role_permissions rows that hold it. To restore the old body of app.purge_deleted_persons, CREATE OR REPLACE it from 0022_next_micromacro.sql (only once app.event_rsvps rows for contacts are gone or the table is dropped, because the old body would fail on a contact that still has an RSVP). Both events and event_rsvps are new and unused by the old code: a later migration drops event_rsvps and then events, only after the code that uses them is gone.