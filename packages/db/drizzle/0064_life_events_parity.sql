-- Life events parity (spec docs/specs/2026-12-23-life-events-parity.md, plan task 1). Expand only: life_events gains a title, a family subject (household_id) and the hidden state (deleted_at, deleted_by); person_id may be null.
-- Recovery note: a code revert leaves this migration in place. The recovery migration, before or with the revert:
--   1. set title to null on children's events (the old minor-move.ts does not re-seal title, so the recreated trigger would refuse to move a child with a titled event);
--   2. purge hidden events, or accept that they reappear (the old code does not read deleted_at, so hidden events, children's included, would list again and count toward caps);
--   3. restore the body of app.life_events_before_update_minor() and the column list of its trigger from 0055_family_records_children.sql;
--   4. drop the triggers life_events_guard_deleted_insert and life_events_guard_deleted_update, app.life_events_guard_deleted() and app.purge_deleted_life_events(integer).
-- The old code cannot list family events (no person), so they stay invisible until purged with their family. The two widened function bodies (app.purge_deleted_households, app.self_delete_member) are safe with the old code and stay.
ALTER TABLE "app"."person_activity" DROP CONSTRAINT "person_activity_kind";
--> statement-breakpoint
ALTER TABLE "app"."life_events" ALTER COLUMN "person_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "app"."life_events" ADD COLUMN "household_id" uuid;
--> statement-breakpoint
ALTER TABLE "app"."life_events" ADD COLUMN "title" "bytea";
--> statement-breakpoint
ALTER TABLE "app"."life_events" ADD COLUMN "deleted_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "app"."life_events" ADD COLUMN "deleted_by" uuid;
--> statement-breakpoint
-- Left NOT VALID, as life_events_person_fk (0017): validating would read under forced row security with no tenant scope. The column is new, so every existing row is null, and every new write is checked.
ALTER TABLE "app"."life_events" ADD CONSTRAINT "life_events_household_fk" FOREIGN KEY ("org_id","household_id") REFERENCES "app"."households"("org_id","id") ON DELETE restrict ON UPDATE no action NOT VALID;
--> statement-breakpoint
CREATE INDEX "life_events_household_idx" ON "app"."life_events" USING btree ("org_id","household_id");
--> statement-breakpoint
ALTER TABLE "app"."life_events" ADD CONSTRAINT "life_events_subject_one" CHECK (num_nonnulls("app"."life_events"."person_id", "app"."life_events"."household_id") = 1) NOT VALID;
--> statement-breakpoint
ALTER TABLE "app"."life_events" VALIDATE CONSTRAINT "life_events_subject_one";
--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD CONSTRAINT "person_activity_kind" CHECK ("app"."person_activity"."kind" in ('created', 'tagged', 'untagged', 'guardian_linked', 'guardian_unlinked', 'updated', 'group_added', 'group_removed', 'group_role_changed', 'household_joined', 'household_left', 'life_event_added', 'life_event_updated', 'status_changed', 'event_rsvp', 'life_event_deleted', 'life_event_restored')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "app"."person_activity" VALIDATE CONSTRAINT "person_activity_kind";
--> statement-breakpoint
GRANT UPDATE (title, deleted_at, deleted_by) ON app.life_events TO app;
--> statement-breakpoint
-- The function body is copied from 0055_family_records_children.sql with title added; the trigger's column list gains title. A family event has no person, so it passes through.
DROP TRIGGER life_events_before_update_minor ON app.life_events;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.life_events_before_update_minor()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_is_minor boolean;
  v_household_id uuid;
  v_key_id uuid;
BEGIN
  SELECT p.is_minor, p.household_id
  INTO v_is_minor, v_household_id
  FROM app.persons p
  WHERE p.org_id = NEW.org_id
    AND p.community_id = NEW.community_id
    AND p.id = NEW.person_id;

  IF NOT FOUND OR NOT v_is_minor THEN
    RETURN NEW;
  END IF;

  SELECT hk.id INTO v_key_id
  FROM app.household_keys hk
  WHERE hk.org_id = NEW.org_id
    AND hk.community_id = NEW.community_id
    AND hk.household_id = v_household_id;

  IF (substring(NEW.event_type from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
    OR (NEW.event_date IS NOT NULL AND substring(NEW.event_date from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
    OR (NEW.place IS NOT NULL AND substring(NEW.place from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
    OR (NEW.notes IS NOT NULL AND substring(NEW.notes from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
    OR (NEW.title IS NOT NULL AND substring(NEW.title from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
  THEN
    RAISE EXCEPTION 'minor life event: wrong household key';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER life_events_before_update_minor
  BEFORE UPDATE OF event_type, event_date, place, notes, title ON app.life_events
  FOR EACH ROW
  EXECUTE FUNCTION app.life_events_before_update_minor();
--> statement-breakpoint
-- An event's hidden state, for all three subjects (as app.persons_before_update does for persons, ADR 0020 point 1).
CREATE FUNCTION app.life_events_guard_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NOT NULL OR NEW.deleted_by IS NOT NULL THEN
      RAISE EXCEPTION 'a life event cannot be inserted hidden';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    IF NEW.deleted_at <> now() THEN
      RAISE EXCEPTION 'deleted_at must be set to now()';
    END IF;
    IF NEW.deleted_by IS NULL THEN
      RAISE EXCEPTION 'deleted_by must be set when deleted_at is set';
    END IF;
  ELSIF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    IF NEW.deleted_by IS NOT NULL THEN
      RAISE EXCEPTION 'deleted_by must be null when deleted_at is cleared';
    END IF;
  ELSIF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NOT NULL THEN
    IF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
      RAISE EXCEPTION 'cannot change deleted_at from one time to another';
    END IF;
    IF NEW.deleted_by IS DISTINCT FROM OLD.deleted_by THEN
      RAISE EXCEPTION 'cannot change deleted_by on a deleted life event';
    END IF;
  ELSIF NEW.deleted_by IS NOT NULL THEN
    RAISE EXCEPTION 'cannot set deleted_by when deleted_at is null';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.life_events_guard_deleted() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.life_events_guard_deleted() TO app;
--> statement-breakpoint
CREATE TRIGGER life_events_guard_deleted_insert
  BEFORE INSERT ON app.life_events
  FOR EACH ROW
  EXECUTE FUNCTION app.life_events_guard_deleted();
--> statement-breakpoint
CREATE TRIGGER life_events_guard_deleted_update
  BEFORE UPDATE OF deleted_at, deleted_by ON app.life_events
  FOR EACH ROW
  EXECUTE FUNCTION app.life_events_guard_deleted();
--> statement-breakpoint
-- A family's own events go with the family: the new foreign key does not cascade. Each body below is copied from its latest version (app.purge_deleted_households from 0023_peaceful_the_hunter.sql, app.self_delete_member from 0063_announcement_email.sql) with that one delete added. Owner, search path and grants are unchanged.
CREATE OR REPLACE FUNCTION app.purge_deleted_households(p_limit integer)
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

  SELECT coalesce(array_agg(h.id ORDER BY h.deleted_at ASC, h.id ASC), '{}')
  INTO v_target_ids
  FROM (
    SELECT h.id, h.deleted_at
    FROM app.households h
    WHERE h.org_id = v_org_uuid
      AND h.community_id = v_community_uuid
      AND h.deleted_at <= now() - interval '720 hours'
      AND NOT EXISTS (
        SELECT 1
        FROM app.persons p
        WHERE p.org_id = v_org_uuid
          AND p.community_id = v_community_uuid
          AND p.household_id = h.id
          AND p.is_minor = true
      )
    ORDER BY h.deleted_at ASC, h.id ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  ) h;

  IF cardinality(v_target_ids) = 0 THEN
    RETURN;
  END IF;

  -- Recheck for minors among locked households (defence in depth)
  SELECT coalesce(array_agg(h_id), '{}')
  INTO v_target_ids
  FROM unnest(v_target_ids) AS h_id
  WHERE NOT EXISTS (
    SELECT 1
    FROM app.persons p
    WHERE p.org_id = v_org_uuid
      AND p.community_id = v_community_uuid
      AND p.household_id = h_id
      AND p.is_minor = true
  );

  IF cardinality(v_target_ids) = 0 THEN
    RETURN;
  END IF;

  UPDATE app.persons
  SET household_id = null,
      version = version + 1
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND household_id = ANY(v_target_ids);

  DELETE FROM app.guardian_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND household_id = ANY(v_target_ids);

  DELETE FROM app.household_keys
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND household_id = ANY(v_target_ids);

  DELETE FROM app.life_events
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND household_id = ANY(v_target_ids);

  DELETE FROM app.households
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id = ANY(v_target_ids);

  RETURN QUERY
  SELECT unnest(v_target_ids);
END;
$$;
--> statement-breakpoint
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
-- Events hidden for more than 720 hours are erased (ADR 0020 and 0021 pattern). SECURITY DEFINER because app has no DELETE on life_events; row security is forced, so the deletes stay in the caller's tenant scope.
CREATE FUNCTION app.purge_deleted_life_events(p_limit integer)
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

  SELECT coalesce(array_agg(e.id), '{}')
  INTO v_target_ids
  FROM (
    SELECT le.id
    FROM app.life_events le
    WHERE le.org_id = v_org_uuid
      AND le.community_id = v_community_uuid
      AND le.deleted_at < now() - interval '720 hours'
    ORDER BY le.deleted_at ASC, le.id ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  ) e;

  DELETE FROM app.life_events
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id = ANY(v_target_ids);

  RETURN QUERY
  SELECT unnest(v_target_ids);
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.purge_deleted_life_events(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_deleted_life_events(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_deleted_life_events(integer) TO app;
