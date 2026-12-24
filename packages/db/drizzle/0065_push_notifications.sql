-- Push notifications and the app inbox (spec docs/specs/2026-12-24-push-and-inbox.md, ADR 0048, plan task 1). Expand only.
--
-- Two new tables, each with org_id, community_id, RLS and FORCE RLS: app.push_devices and app.push_recipients. app.broadcasts gains channel, and app.announcements allows the channel 'push'. Existing broadcasts read as email, and the code deployed before this change writes the same. app.claim_due_broadcasts (latest body in 0062_broadcasts.sql) now takes email rows only. Two new SECURITY DEFINER functions the push sender and the hourly purge call outside a scope. app.self_delete_member and app.purge_deleted_persons (latest bodies in 0063_announcement_email.sql) each gain one delete of the person's phones.
--> statement-breakpoint
CREATE TABLE "app"."push_devices" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"app_key" text NOT NULL,
	"platform" text NOT NULL,
	"token" text NOT NULL,
	"person_id" uuid,
	"opted_in_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "push_devices_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "push_devices_token_unique" UNIQUE("org_id","community_id","app_key","platform","token"),
	CONSTRAINT "push_devices_platform" CHECK ("app"."push_devices"."platform" in ('ios', 'android')),
	CONSTRAINT "push_devices_token_len" CHECK (char_length("app"."push_devices"."token") between 1 and 1024)
);
--> statement-breakpoint
ALTER TABLE "app"."push_devices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."push_recipients" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"broadcast_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"status" text NOT NULL,
	"retry_at" timestamp with time zone,
	CONSTRAINT "push_recipients_org_id_broadcast_id_device_id_pk" PRIMARY KEY("org_id","broadcast_id","device_id"),
	CONSTRAINT "push_recipients_status" CHECK ("app"."push_recipients"."status" in ('pending', 'sending', 'sent', 'failed', 'unsure', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "app"."push_recipients" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."announcements" DROP CONSTRAINT "announcements_channel";--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD COLUMN "channel" text DEFAULT 'email' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."push_recipients" ADD CONSTRAINT "push_recipients_broadcast_fk" FOREIGN KEY ("org_id","community_id","broadcast_id") REFERENCES "app"."broadcasts"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "push_devices_person_idx" ON "app"."push_devices" USING btree ("org_id","community_id","person_id") WHERE "app"."push_devices"."person_id" is not null;--> statement-breakpoint
ALTER TABLE "app"."announcements" ADD CONSTRAINT "announcements_channel" CHECK ("app"."announcements"."channel" in ('email', 'push'));--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_channel" CHECK ("app"."broadcasts"."channel" in ('email', 'push') and ("app"."broadcasts"."channel" = 'email' or "app"."broadcasts"."kind" = 'announcement'));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."push_devices" AS PERMISSIVE FOR ALL TO public USING ("app"."push_devices"."org_id" = current_setting('app.org_id')::uuid and "app"."push_devices"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."push_devices"."org_id" = current_setting('app.org_id')::uuid and "app"."push_devices"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."push_recipients" AS PERMISSIVE FOR ALL TO public USING ("app"."push_recipients"."org_id" = current_setting('app.org_id')::uuid and "app"."push_recipients"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."push_recipients"."org_id" = current_setting('app.org_id')::uuid and "app"."push_recipients"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
ALTER TABLE "app"."push_devices" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."push_recipients" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE UPDATE, TRUNCATE ON TABLE app.push_devices FROM app;
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.push_recipients FROM app;
--> statement-breakpoint
-- A new token, the link to a contact, and that the phone is still in use.
GRANT UPDATE (token, person_id, last_seen_at) ON app.push_devices TO app;
--> statement-breakpoint
GRANT UPDATE (status, retry_at) ON app.push_recipients TO app;
--> statement-breakpoint
CREATE POLICY "push_devices_definer_read" ON "app"."push_devices" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "push_devices_definer_delete" ON "app"."push_devices" AS PERMISSIVE FOR DELETE TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "push_recipients_definer_read" ON "app"."push_recipients" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "push_recipients_definer_delete" ON "app"."push_recipients" AS PERMISSIVE FOR DELETE TO migrator USING (true);
--> statement-breakpoint
-- A task still running the code deployed before this change must not take a push and email it.
CREATE OR REPLACE FUNCTION app.claim_due_broadcasts(p_limit integer)
RETURNS TABLE(org_id uuid, community_id uuid, broadcast_id uuid, lease_token uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
    RAISE EXCEPTION 'limit must be between 1 and 50';
  END IF;

  RETURN QUERY
  WITH due AS (
    SELECT b.org_id, b.id
    FROM app.broadcasts b
    WHERE b.status IN ('scheduled', 'sending')
      AND b.deleted_at IS NULL
      AND b.channel = 'email'
      AND b.scheduled_at <= now()
      AND b.next_attempt_at <= now()
      AND (b.lease_until IS NULL OR b.lease_until <= now())
    ORDER BY b.next_attempt_at, b.id
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE app.broadcasts t
  SET lease_token = gen_random_uuid(),
      lease_until = now() + interval '2 minutes'
  FROM due
  WHERE t.org_id = due.org_id
    AND t.id = due.id
  RETURNING t.org_id, t.community_id, t.id, t.lease_token;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.claim_due_pushes(p_limit integer)
RETURNS TABLE(org_id uuid, community_id uuid, broadcast_id uuid, lease_token uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
    RAISE EXCEPTION 'limit must be between 1 and 50';
  END IF;

  RETURN QUERY
  WITH due AS (
    SELECT b.org_id, b.id
    FROM app.broadcasts b
    WHERE b.status IN ('scheduled', 'sending')
      AND b.deleted_at IS NULL
      AND b.channel = 'push'
      AND b.scheduled_at <= now()
      AND b.next_attempt_at <= now()
      AND (b.lease_until IS NULL OR b.lease_until <= now())
    ORDER BY b.next_attempt_at, b.id
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE app.broadcasts t
  SET lease_token = gen_random_uuid(),
      lease_until = now() + interval '2 minutes'
  FROM due
  WHERE t.org_id = due.org_id
    AND t.id = due.id
  RETURNING t.org_id, t.community_id, t.id, t.lease_token;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.claim_due_pushes(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.claim_due_pushes(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.claim_due_pushes(integer) TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.purge_push(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_devices integer;
  v_recipients integer;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'limit must be between 1 and 10000';
  END IF;

  -- A phone that has not opened the community for a year.
  DELETE FROM app.push_devices d
  USING (
    SELECT p.org_id, p.id
    FROM app.push_devices p
    WHERE p.last_seen_at < now() - interval '1 year'
    LIMIT p_limit
  ) old
  WHERE d.org_id = old.org_id
    AND d.id = old.id
    -- Checked again on the row itself, so a yes that lands meanwhile keeps the phone.
    AND d.last_seen_at < now() - interval '1 year';

  GET DIAGNOSTICS v_devices = ROW_COUNT;

  -- Recipient rows of a notification finished 30 days ago. The counts stay on app.broadcasts.
  DELETE FROM app.push_recipients d
  USING (
    SELECT r.org_id, r.broadcast_id, r.device_id
    FROM app.push_recipients r
    JOIN app.broadcasts b
      ON b.org_id = r.org_id
     AND b.id = r.broadcast_id
    WHERE b.finished_at < now() - interval '30 days'
    LIMIT p_limit
  ) old
  WHERE d.org_id = old.org_id
    AND d.broadcast_id = old.broadcast_id
    AND d.device_id = old.device_id;

  GET DIAGNOSTICS v_recipients = ROW_COUNT;
  RETURN v_devices + v_recipients;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.purge_push(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_push(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_push(integer) TO app;
--> statement-breakpoint
-- A deleted contact's phones go with the contact. Each body is the one before plus this delete; owner, search path and grants are unchanged.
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

  DELETE FROM app.push_devices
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

    DELETE FROM app.life_events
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

  DELETE FROM app.push_devices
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
-- Recovery note: expand only. The code deployed before this change uses neither new table nor the two new functions, its inserts take broadcasts.channel's default, and the claim and deletion functions work with it because the tables stay. A later migration drops app.claim_due_pushes and app.purge_push, then app.push_recipients and app.push_devices, only after app.claim_due_broadcasts is replaced again with its body from 0062_broadcasts.sql and app.self_delete_member and app.purge_deleted_persons with their bodies from 0063_announcement_email.sql. broadcasts.channel goes, and announcements_channel returns to its 0063 form, only after push rows are deleted from app.announcements and app.broadcasts.
