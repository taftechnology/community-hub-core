-- Family Records: children (spec docs/specs/2026-12-19-family-records-children.md, plan task 1). Expand only: no column is added.
--
-- A child (a minor's row in app.persons) may now move to another family, be hidden (deleted_at) and be erased after 720 hours. Adults keep their rules unchanged.
--
-- Rollback (plan docs/plans/2026-12-19-family-records-children.md, "Rollback"). Before rolling back, restore or purge every hidden child: the old purge skips minors, so a hidden child would never be erased (the 720-hour promise in architecture 12.2 would lapse) and would keep blocking Delete family.
--   1. CREATE OR REPLACE FUNCTION app.persons_before_update() from packages/db/drizzle/0023_peaceful_the_hunter.sql.
--   2. DROP TRIGGER life_events_before_update_minor ON app.life_events; then DROP FUNCTION app.life_events_before_update_minor().
--   3. CREATE OR REPLACE FUNCTION app.purge_deleted_persons(integer) from packages/db/drizzle/0045_forms.sql (the last body).
--   4. REVOKE UPDATE (given_name_restricted, family_name_restricted) ON app.persons FROM app.
--
-- A child's household_id changes only in a move that re-seals the child under the new family's key in the same UPDATE. A plain change is refused with 'cannot change household of a minor'.
--
-- Sealed values start with a header (packages/crypto/src/envelope.ts): byte 0 is the version and bytes 1-16 are the key id. In SQL, substring(col from 2 for 16) is those 16 bytes, and uuid_send(household_keys.id) is the key id in the same form.
--> statement-breakpoint
GRANT UPDATE (given_name_restricted, family_name_restricted) ON app.persons TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.persons_before_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_deleted_at timestamptz;
  v_key_id uuid;
  v_resealed boolean;
BEGIN
  -- A child's plain household change (no sealed or index column changes in the same UPDATE) is refused.
  IF OLD.is_minor AND NEW.household_id IS DISTINCT FROM OLD.household_id THEN
    v_resealed := NEW.given_name_restricted IS DISTINCT FROM OLD.given_name_restricted
      OR NEW.family_name_restricted IS DISTINCT FROM OLD.family_name_restricted
      OR NEW.date_of_birth IS DISTINCT FROM OLD.date_of_birth
      OR NEW.email IS DISTINCT FROM OLD.email
      OR NEW.email_bidx IS DISTINCT FROM OLD.email_bidx
      OR NEW.phone IS DISTINCT FROM OLD.phone
      OR NEW.phone_bidx IS DISTINCT FROM OLD.phone_bidx
      OR NEW.gender IS DISTINCT FROM OLD.gender
      OR NEW.address IS DISTINCT FROM OLD.address;
    IF NEW.household_id IS NULL OR NOT v_resealed THEN
      RAISE EXCEPTION 'cannot change household of a minor';
    END IF;
  END IF;

  IF NEW.household_id IS DISTINCT FROM OLD.household_id AND NEW.household_id IS NOT NULL THEN
    SELECT deleted_at INTO v_deleted_at
    FROM app.households
    WHERE org_id = NEW.org_id
      AND community_id = NEW.community_id
      AND id = NEW.household_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'household not found or not visible';
    END IF;

    IF v_deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'cannot place person in a deleted household';
    END IF;
  END IF;

  IF OLD.is_minor AND NEW.household_id IS DISTINCT FROM OLD.household_id THEN
    -- Distinct check: every non-NULL sealed column and every non-NULL index must change in this UPDATE.
    IF (NEW.given_name_restricted IS NOT NULL AND NEW.given_name_restricted IS NOT DISTINCT FROM OLD.given_name_restricted)
      OR (NEW.family_name_restricted IS NOT NULL AND NEW.family_name_restricted IS NOT DISTINCT FROM OLD.family_name_restricted)
      OR (NEW.date_of_birth IS NOT NULL AND NEW.date_of_birth IS NOT DISTINCT FROM OLD.date_of_birth)
      OR (NEW.email IS NOT NULL AND NEW.email IS NOT DISTINCT FROM OLD.email)
      OR (NEW.email_bidx IS NOT NULL AND NEW.email_bidx IS NOT DISTINCT FROM OLD.email_bidx)
      OR (NEW.phone IS NOT NULL AND NEW.phone IS NOT DISTINCT FROM OLD.phone)
      OR (NEW.phone_bidx IS NOT NULL AND NEW.phone_bidx IS NOT DISTINCT FROM OLD.phone_bidx)
      OR (NEW.gender IS NOT NULL AND NEW.gender IS NOT DISTINCT FROM OLD.gender)
      OR (NEW.address IS NOT NULL AND NEW.address IS NOT DISTINCT FROM OLD.address)
    THEN
      RAISE EXCEPTION 'minor move: column not re-sealed';
    END IF;

    -- Header check: every non-NULL sealed column carries the new family's household key id.
    SELECT hk.id INTO v_key_id
    FROM app.household_keys hk
    WHERE hk.org_id = NEW.org_id
      AND hk.community_id = NEW.community_id
      AND hk.household_id = NEW.household_id;

    IF v_key_id IS NULL
      OR (NEW.given_name_restricted IS NOT NULL AND substring(NEW.given_name_restricted from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
      OR (NEW.family_name_restricted IS NOT NULL AND substring(NEW.family_name_restricted from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
      OR (NEW.date_of_birth IS NOT NULL AND substring(NEW.date_of_birth from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
      OR (NEW.email IS NOT NULL AND substring(NEW.email from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
      OR (NEW.phone IS NOT NULL AND substring(NEW.phone from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
      OR (NEW.gender IS NOT NULL AND substring(NEW.gender from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
      OR (NEW.address IS NOT NULL AND substring(NEW.address from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
    THEN
      RAISE EXCEPTION 'minor move: wrong household key';
    END IF;
  END IF;

  -- A child's deleted_at follows the adult rules (spec Data).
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
      RAISE EXCEPTION 'cannot change deleted_by on a deleted person';
    END IF;
  ELSIF OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL THEN
    IF NEW.deleted_by IS NOT NULL THEN
      RAISE EXCEPTION 'cannot set deleted_by when deleted_at is null';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.persons_before_update() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.persons_before_update() TO app;
--> statement-breakpoint
-- A child's life event re-sealed under a key other than the child's current family key is refused (spec Data). It is a backstop: a move that skips life events is caught by the catalog and open-with-new-key tests.
-- For adults (and any person not found) the trigger returns the row unchanged.
CREATE FUNCTION app.life_events_before_update_minor()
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
  THEN
    RAISE EXCEPTION 'minor life event: wrong household key';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.life_events_before_update_minor() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.life_events_before_update_minor() TO app;
--> statement-breakpoint
CREATE TRIGGER life_events_before_update_minor
  BEFORE UPDATE OF event_type, event_date, place, notes ON app.life_events
  FOR EACH ROW
  EXECUTE FUNCTION app.life_events_before_update_minor();
--> statement-breakpoint
-- Children are purged at 720 hours like adults, with the same deletes. The adult skips stay: a linked contact (user_links) and a contact with a live pending invitation are kept, and so is a sole guardian of a child (a child counts while hidden, so a restore is always safe). The sole-guardian skip reads the child before the child is removed, so a guardian waits one run after the child (spec Purge).
-- FOR UPDATE SKIP LOCKED, the limit and SECURITY DEFINER are unchanged: app has no DELETE on life_events.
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
REVOKE ALL ON FUNCTION app.purge_deleted_persons(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_deleted_persons(integer) TO app;
--> statement-breakpoint
-- Recovery note: expand only. To restore the old body of app.purge_deleted_persons, CREATE OR REPLACE it from 0045_forms.sql, and see the rollback steps at the top of this file. Restore or purge every hidden child first.
