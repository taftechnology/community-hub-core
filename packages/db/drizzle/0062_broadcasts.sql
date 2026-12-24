-- Broadcast messages and the send queue (spec docs/specs/2026-12-23-broadcast-messages.md, ADR 0046, plan task 1). Expand only.
--
-- Three new tables, each with org_id, community_id, RLS and FORCE RLS: app.broadcasts, app.broadcast_recipients and app.email_unsubscribes. Three SECURITY DEFINER functions the sender and the unsubscribe page call outside a scope. app.self_delete_member (latest body in 0058_mobile_family_members.sql) and app.purge_deleted_persons (latest body in 0056_certifications.sql) each gain one delete of the person's recipient rows; a block stays.
--> statement-breakpoint
CREATE TABLE "app"."broadcast_recipients" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"broadcast_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"status" text NOT NULL,
	"attempted_at" timestamp with time zone,
	"token_hash" "bytea",
	CONSTRAINT "broadcast_recipients_org_id_broadcast_id_person_id_pk" PRIMARY KEY("org_id","broadcast_id","person_id"),
	CONSTRAINT "broadcast_recipients_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "broadcast_recipients_status" CHECK ("app"."broadcast_recipients"."status" in ('pending', 'sending', 'sent', 'failed', 'unsure', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "app"."broadcast_recipients" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."broadcasts" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"client_key" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"status" text NOT NULL,
	"stop_reason" text,
	"subject" "bytea",
	"body" "bytea",
	"scheduled_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"people_count" integer DEFAULT 0 NOT NULL,
	"sent_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"unsure_count" integer DEFAULT 0 NOT NULL,
	"not_sent_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "broadcasts_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "broadcasts_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "broadcasts_client_key_unique" UNIQUE("org_id","community_id","client_key"),
	CONSTRAINT "broadcasts_status" CHECK ("app"."broadcasts"."status" in ('scheduled', 'sending', 'sent', 'stopped')),
	CONSTRAINT "broadcasts_text_deleted" CHECK (("subject" is null) = ("app"."broadcasts"."deleted_at" is not null) and ("body" is null) = ("app"."broadcasts"."deleted_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."email_unsubscribes" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"email_bidx" "bytea",
	"person_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "email_unsubscribes_unique" UNIQUE NULLS NOT DISTINCT("org_id","community_id","email_bidx","person_id")
);
--> statement-breakpoint
ALTER TABLE "app"."email_unsubscribes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."broadcast_recipients" ADD CONSTRAINT "broadcast_recipients_broadcast_fk" FOREIGN KEY ("org_id","community_id","broadcast_id") REFERENCES "app"."broadcasts"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "broadcasts_due_idx" ON "app"."broadcasts" USING btree ("next_attempt_at","id") WHERE "app"."broadcasts"."status" in ('scheduled', 'sending') and "app"."broadcasts"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage', 'certifications.manage', 'broadcasts.send'));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."broadcast_recipients" AS PERMISSIVE FOR ALL TO public USING ("app"."broadcast_recipients"."org_id" = current_setting('app.org_id')::uuid and "app"."broadcast_recipients"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."broadcast_recipients"."org_id" = current_setting('app.org_id')::uuid and "app"."broadcast_recipients"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."broadcasts" AS PERMISSIVE FOR ALL TO public USING ("app"."broadcasts"."org_id" = current_setting('app.org_id')::uuid and "app"."broadcasts"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."broadcasts"."org_id" = current_setting('app.org_id')::uuid and "app"."broadcasts"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."email_unsubscribes" AS PERMISSIVE FOR ALL TO public USING ("app"."email_unsubscribes"."org_id" = current_setting('app.org_id')::uuid and "app"."email_unsubscribes"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."email_unsubscribes"."org_id" = current_setting('app.org_id')::uuid and "app"."email_unsubscribes"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
ALTER TABLE "app"."broadcasts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."broadcast_recipients" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."email_unsubscribes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.broadcasts, app.broadcast_recipients, app.email_unsubscribes FROM app;
--> statement-breakpoint
GRANT UPDATE (status, stop_reason, subject, body, started_at, finished_at, deleted_at, next_attempt_at, lease_token, lease_until, people_count, sent_count, failed_count, unsure_count, not_sent_count) ON app.broadcasts TO app;
--> statement-breakpoint
GRANT UPDATE (status, attempted_at, token_hash) ON app.broadcast_recipients TO app;
--> statement-breakpoint
CREATE POLICY "broadcasts_definer_read" ON "app"."broadcasts" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "broadcasts_definer_update" ON "app"."broadcasts" AS PERMISSIVE FOR UPDATE TO migrator USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY "broadcast_recipients_definer_read" ON "app"."broadcast_recipients" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "broadcast_recipients_definer_delete" ON "app"."broadcast_recipients" AS PERMISSIVE FOR DELETE TO migrator USING (true);
--> statement-breakpoint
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
ALTER FUNCTION app.claim_due_broadcasts(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.claim_due_broadcasts(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.claim_due_broadcasts(integer) TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.resolve_unsubscribe(p_token_hash bytea)
RETURNS TABLE(org_id uuid, community_id uuid, broadcast_id uuid)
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

  -- A link works for 1 year, whether or not the purge has reached its row.
  RETURN QUERY
  SELECT r.org_id, r.community_id, r.broadcast_id
  FROM app.broadcast_recipients r
  WHERE r.token_hash = p_token_hash
    AND r.attempted_at > now() - interval '1 year';
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.resolve_unsubscribe(bytea) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.resolve_unsubscribe(bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.resolve_unsubscribe(bytea) TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.purge_broadcast_recipients(p_limit integer)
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

  -- A row never attempted ages from its message's start.
  DELETE FROM app.broadcast_recipients d
  USING (
    SELECT r.org_id, r.broadcast_id, r.person_id
    FROM app.broadcast_recipients r
    JOIN app.broadcasts b
      ON b.org_id = r.org_id
     AND b.id = r.broadcast_id
    WHERE coalesce(r.attempted_at, b.started_at, b.scheduled_at) < now() - interval '1 year'
    LIMIT p_limit
  ) old
  WHERE d.org_id = old.org_id
    AND d.broadcast_id = old.broadcast_id
    AND d.person_id = old.person_id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.purge_broadcast_recipients(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_broadcast_recipients(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_broadcast_recipients(integer) TO app;
--> statement-breakpoint
-- A deleted contact's recipient rows go with the contact. Each body is the one before plus this delete; owner, search path and grants are unchanged.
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
-- Recovery note: expand only. The three tables are new and unused by the code deployed before this change, and the two deletion functions work with that code because the tables stay. A later migration drops the three functions, then app.broadcast_recipients and app.broadcasts, only after app.self_delete_member and app.purge_deleted_persons are replaced again with their bodies from 0058_mobile_family_members.sql and 0056_certifications.sql. Dropping app.email_unsubscribes would email people who unsubscribed, so export it first. Re-create custom_role_permissions_permission without 'broadcasts.send' only after deleting custom_role_permissions rows that hold it.
