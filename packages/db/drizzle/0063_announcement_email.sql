-- Announcement email and the newsletter (spec docs/specs/2026-12-23-announcement-email.md, ADR 0047, plan task 1). Expand only.
--
-- Two new tables, each with org_id, community_id, RLS and FORCE RLS: app.announcements and app.newsletter_sign_ups. app.broadcasts gains kind, item_type, item_id, audience and audience_ids, app.email_unsubscribes gains lifted_at, and a contact may have the source 'newsletter'. Existing broadcasts become messages for everyone, and the code deployed before this change writes the same. Three SECURITY DEFINER functions the timer, the confirmation page and the purge call outside a scope. app.self_delete_member and app.purge_deleted_persons (latest bodies in 0062_broadcasts.sql) each gain one delete of the person's newsletter rows; a block stays.
--> statement-breakpoint
CREATE TABLE "app"."announcements" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"item_type" text NOT NULL,
	"item_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"enabled" boolean NOT NULL,
	"audience" text NOT NULL,
	"audience_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"outcome" text,
	"broadcast_id" uuid,
	"set_by" uuid NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "announcements_org_id_item_type_item_id_channel_pk" PRIMARY KEY("org_id","item_type","item_id","channel"),
	CONSTRAINT "announcements_item_type" CHECK ("app"."announcements"."item_type" in ('bulletin', 'notice', 'event')),
	CONSTRAINT "announcements_channel" CHECK ("app"."announcements"."channel" in ('email')),
	CONSTRAINT "announcements_audience" CHECK ("app"."announcements"."audience" in ('everyone', 'contacts', 'all_groups', 'groups')),
	CONSTRAINT "announcements_audience_ids" CHECK (array_position("app"."announcements"."audience_ids", null) is null and case "app"."announcements"."audience" when 'contacts' then cardinality("app"."announcements"."audience_ids") between 1 and 500 when 'groups' then cardinality("app"."announcements"."audience_ids") between 1 and 100 when 'event_rsvps' then cardinality("app"."announcements"."audience_ids") = 1 else cardinality("app"."announcements"."audience_ids") = 0 end),
	CONSTRAINT "announcements_outcome" CHECK ("app"."announcements"."outcome" in ('queued', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "app"."announcements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."newsletter_sign_ups" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"email" "bytea",
	"given_name" "bytea",
	"family_name" "bytea",
	"email_bidx" "bytea",
	"token_hash" "bytea" NOT NULL,
	"person_id" uuid,
	"wording_version" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	CONSTRAINT "newsletter_sign_ups_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "newsletter_sign_ups_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "newsletter_sign_ups_state" CHECK (case when "app"."newsletter_sign_ups"."confirmed_at" is null then "email" is not null and "given_name" is not null and "family_name" is not null and "app"."newsletter_sign_ups"."person_id" is null and "app"."newsletter_sign_ups"."ended_at" is null else "email" is null and "given_name" is null and "family_name" is null and "app"."newsletter_sign_ups"."person_id" is not null end),
	CONSTRAINT "newsletter_sign_ups_email_bidx" CHECK ("email_bidx" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."newsletter_sign_ups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."broadcasts" DROP CONSTRAINT "broadcasts_text_deleted";--> statement-breakpoint
ALTER TABLE "app"."persons" DROP CONSTRAINT "persons_source_check";--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD COLUMN "kind" text DEFAULT 'message' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD COLUMN "item_type" text;--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD COLUMN "item_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD COLUMN "audience" text DEFAULT 'everyone' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD COLUMN "audience_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."email_unsubscribes" ADD COLUMN "lifted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."announcements" ADD CONSTRAINT "announcements_broadcast_fk" FOREIGN KEY ("org_id","community_id","broadcast_id") REFERENCES "app"."broadcasts"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "newsletter_sign_ups_address_idx" ON "app"."newsletter_sign_ups" USING btree ("org_id","community_id","email_bidx","created_at");--> statement-breakpoint
CREATE INDEX "newsletter_sign_ups_created_idx" ON "app"."newsletter_sign_ups" USING btree ("org_id","community_id","created_at");--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_kind" CHECK ("app"."broadcasts"."kind" in ('message', 'announcement'));--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_item_type" CHECK ("app"."broadcasts"."item_type" in ('bulletin', 'notice', 'event'));--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_item" CHECK (("app"."broadcasts"."kind" = 'announcement') = ("app"."broadcasts"."item_type" is not null) and ("app"."broadcasts"."item_type" is null) = ("app"."broadcasts"."item_id" is null));--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_audience" CHECK ("app"."broadcasts"."audience" in ('everyone', 'contacts', 'all_groups', 'groups', 'event_rsvps') and ("app"."broadcasts"."kind" = 'message' or "app"."broadcasts"."audience" <> 'event_rsvps'));--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_audience_ids" CHECK (array_position("app"."broadcasts"."audience_ids", null) is null and case "app"."broadcasts"."audience" when 'contacts' then cardinality("app"."broadcasts"."audience_ids") between 1 and 500 when 'groups' then cardinality("app"."broadcasts"."audience_ids") between 1 and 100 when 'event_rsvps' then cardinality("app"."broadcasts"."audience_ids") = 1 else cardinality("app"."broadcasts"."audience_ids") = 0 end);--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_text_deleted" CHECK (case when "app"."broadcasts"."kind" = 'announcement' then "subject" is null and "body" is null else ("subject" is null) = ("app"."broadcasts"."deleted_at" is not null) and ("body" is null) = ("app"."broadcasts"."deleted_at" is not null) end);--> statement-breakpoint
ALTER TABLE "app"."persons" ADD CONSTRAINT "persons_source_check" CHECK ("app"."persons"."source" in ('manual', 'family_records', 'website', 'form', 'donation', 'event_rsvp', 'event_booking', 'volunteer_application', 'mobile_app', 'mobile_app_family', 'newsletter', 'auto'));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."announcements" AS PERMISSIVE FOR ALL TO public USING ("app"."announcements"."org_id" = current_setting('app.org_id')::uuid and "app"."announcements"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."announcements"."org_id" = current_setting('app.org_id')::uuid and "app"."announcements"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."newsletter_sign_ups" AS PERMISSIVE FOR ALL TO public USING ("app"."newsletter_sign_ups"."org_id" = current_setting('app.org_id')::uuid and "app"."newsletter_sign_ups"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."newsletter_sign_ups"."org_id" = current_setting('app.org_id')::uuid and "app"."newsletter_sign_ups"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
ALTER TABLE "app"."announcements" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."newsletter_sign_ups" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.announcements, app.newsletter_sign_ups FROM app;
--> statement-breakpoint
GRANT UPDATE (enabled, audience, audience_ids, outcome, broadcast_id, set_by, updated_at) ON app.announcements TO app;
--> statement-breakpoint
GRANT UPDATE (email, given_name, family_name, person_id, confirmed_at, ended_at) ON app.newsletter_sign_ups TO app;
--> statement-breakpoint
-- To move a waiting announcement: the queue waits for scheduled_at and next_attempt_at together.
GRANT UPDATE (scheduled_at) ON app.broadcasts TO app;
--> statement-breakpoint
-- To lift a block, and to set it again.
GRANT UPDATE (lifted_at, created_at) ON app.email_unsubscribes TO app;
--> statement-breakpoint
CREATE POLICY "bulletins_definer_read" ON "app"."bulletins" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "newsletter_sign_ups_definer_read" ON "app"."newsletter_sign_ups" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "newsletter_sign_ups_definer_delete" ON "app"."newsletter_sign_ups" AS PERMISSIVE FOR DELETE TO migrator USING (true);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.due_bulletin_communities(p_limit integer)
RETURNS TABLE(org_id uuid, community_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'limit must be between 1 and 500';
  END IF;

  -- The longest overdue first.
  RETURN QUERY
  SELECT b.org_id, b.community_id
  FROM app.bulletins b
  WHERE b.status = 'scheduled'
    AND b.publish_at <= now()
  GROUP BY b.org_id, b.community_id
  ORDER BY min(b.publish_at), b.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.due_bulletin_communities(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.due_bulletin_communities(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.due_bulletin_communities(integer) TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.resolve_newsletter_token(p_token_hash bytea)
RETURNS TABLE(org_id uuid, community_id uuid, sign_up_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_token_hash IS NULL THEN
    RAISE EXCEPTION 'p_token_hash is required';
  END IF;

  -- A link works for 7 days, whether or not the purge has reached its row.
  RETURN QUERY
  SELECT s.org_id, s.community_id, s.id
  FROM app.newsletter_sign_ups s
  WHERE s.token_hash = p_token_hash
    AND s.created_at > now() - interval '7 days';
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.resolve_newsletter_token(bytea) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.resolve_newsletter_token(bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.resolve_newsletter_token(bytea) TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.purge_newsletter_sign_ups(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'limit must be between 1 and 10000';
  END IF;

  -- A confirmed row is the consent record: it stays until 1 year after it ends.
  DELETE FROM app.newsletter_sign_ups d
  USING (
    SELECT s.org_id, s.id
    FROM app.newsletter_sign_ups s
    WHERE (s.confirmed_at IS NULL AND s.created_at < now() - interval '7 days')
      OR (s.confirmed_at IS NOT NULL AND s.ended_at < now() - interval '1 year')
    LIMIT p_limit
  ) old
  WHERE d.org_id = old.org_id
    AND d.id = old.id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.purge_newsletter_sign_ups(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_newsletter_sign_ups(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_newsletter_sign_ups(integer) TO app;
--> statement-breakpoint
-- A deleted contact's newsletter rows go with the contact. Each body is the one before plus this delete; owner, search path and grants are unchanged.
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
  v_seen_household uuid;
  v_attempt integer := 0;
  v_pass integer;
  v_children uuid[] := '{}';
  v_adults uuid[] := '{}';
  v_all uuid[];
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

  -- The family, then the caller.
  LOOP
    v_attempt := v_attempt + 1;

    SELECT p.household_id
    INTO v_seen_household
    FROM app.persons p
    WHERE p.org_id = v_org_uuid
      AND p.community_id = v_community_uuid
      AND p.id = v_person;

    IF v_seen_household IS NOT NULL THEN
      PERFORM 1
      FROM app.households h
      WHERE h.org_id = v_org_uuid
        AND h.community_id = v_community_uuid
        AND h.id = v_seen_household
      FOR UPDATE;
    END IF;

    SELECT p.household_id
    INTO v_household
    FROM app.persons p
    WHERE p.org_id = v_org_uuid
      AND p.community_id = v_community_uuid
      AND p.id = v_person
    FOR UPDATE;

    EXIT WHEN v_household IS NOT DISTINCT FROM v_seen_household;

    IF v_attempt >= 3 THEN
      RAISE EXCEPTION 'family_changed';
    END IF;
  END LOOP;

  -- The family members this parishioner added in the app. Pass 1 collects them and locks them in id order; pass 2 collects them again under the lock, so a row the purge deleted in between is no longer in the list.
  FOR v_pass IN 1..2 LOOP
    -- Children: added by the caller, in the caller's family, guarded by the caller, and by nobody else who is visible. A hidden child is included.
    SELECT coalesce(array_agg(c.id ORDER BY c.id), '{}')
    INTO v_children
    FROM app.persons c
    WHERE c.org_id = v_org_uuid
      AND c.community_id = v_community_uuid
      AND c.added_by_person_id = v_person
      AND c.is_minor = true
      AND v_household IS NOT NULL
      AND c.household_id = v_household
      AND EXISTS (
        SELECT 1
        FROM app.guardian_links gl
        WHERE gl.org_id = v_org_uuid
          AND gl.community_id = v_community_uuid
          AND gl.guardian_person_id = v_person
          AND gl.child_person_id = c.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM app.guardian_links other_gl
        JOIN app.persons other_g
          ON other_g.org_id = other_gl.org_id
         AND other_g.id = other_gl.guardian_person_id
        WHERE other_gl.org_id = v_org_uuid
          AND other_gl.community_id = v_community_uuid
          AND other_gl.child_person_id = c.id
          AND other_gl.guardian_person_id <> v_person
          AND other_g.deleted_at IS NULL
      );

    -- Adults: added by the caller, still in the caller's family, with no sign-in of their own, and nobody's guardian.
    SELECT coalesce(array_agg(a.id ORDER BY a.id), '{}')
    INTO v_adults
    FROM app.persons a
    WHERE a.org_id = v_org_uuid
      AND a.community_id = v_community_uuid
      AND a.added_by_person_id = v_person
      AND a.is_minor = false
      AND a.id <> v_person
      AND v_household IS NOT NULL
      AND a.household_id = v_household
      AND NOT EXISTS (
        SELECT 1
        FROM app.user_links ul
        WHERE ul.org_id = v_org_uuid
          AND ul.person_id = a.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM app.guardian_links gl
        WHERE gl.org_id = v_org_uuid
          AND gl.community_id = v_community_uuid
          AND gl.guardian_person_id = a.id
      );

    IF v_pass = 1 THEN
      PERFORM 1
      FROM app.persons l
      WHERE l.org_id = v_org_uuid
        AND l.community_id = v_community_uuid
        AND l.id = ANY(v_children || v_adults)
      ORDER BY l.id
      FOR UPDATE;
    END IF;
  END LOOP;

  v_all := ARRAY[v_person] || v_children || v_adults;

  -- Every other child the caller guards, alone, still refuses the deletion.
  IF EXISTS (
    SELECT 1
    FROM app.guardian_links gl
    JOIN app.persons child
      ON child.org_id = gl.org_id
     AND child.id = gl.child_person_id
    WHERE gl.org_id = v_org_uuid
      AND gl.community_id = v_community_uuid
      AND gl.guardian_person_id = v_person
      AND gl.child_person_id <> ALL(v_children)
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
        AND cr.contact_id = ANY(v_all)
        AND cr.file_id IS NOT NULL
    );

  DELETE FROM app.certificate_requests
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND contact_id = ANY(v_all);

  DELETE FROM app.group_members
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  DELETE FROM app.guardian_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND (guardian_person_id = ANY(v_all) OR child_person_id = ANY(v_all));

  DELETE FROM app.person_tag_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  DELETE FROM app.person_activity
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  DELETE FROM app.life_events
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  DELETE FROM app.event_rsvps
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  DELETE FROM app.form_submissions
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  DELETE FROM app.broadcast_recipients
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  DELETE FROM app.newsletter_sign_ups
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  UPDATE app.invitations
  SET status = 'void',
      person_id = null,
      closed_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all)
    AND status = 'pending';

  UPDATE app.invitations
  SET person_id = null
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all)
    AND status IN ('accepted', 'revoked', 'void');

  DELETE FROM app.user_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND user_id = p_user;

  DELETE FROM app.persons
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id = ANY(v_all);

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

  DELETE FROM app.broadcast_recipients
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  DELETE FROM app.newsletter_sign_ups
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
-- Recovery note: expand only. The code deployed before this change uses none of the new tables, columns or functions, its broadcast insert takes the new columns' defaults, and the two deletion functions work with it because the tables stay. It does read a lifted block as a block, which is the safe side. A later migration drops the three functions and the policy bulletins_definer_read, then app.announcements and app.newsletter_sign_ups, only after app.self_delete_member and app.purge_deleted_persons are replaced again with their bodies from 0062_broadcasts.sql. app.newsletter_sign_ups holds the consent records, so export it first. The new broadcasts columns go, and broadcasts_text_deleted and persons_source_check return to their 0062 and 0021 forms, only after announcement rows are deleted and no contact has the source 'newsletter'.
