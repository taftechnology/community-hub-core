-- Family members in the app (spec docs/specs/2026-12-20-mobile-family-members.md, plan task 1). Expand only.
--
-- Recovery note: before going back to the code that came before this migration, give a full date of birth to every child whose age_basis is 'birth_year', or delete that child: the old code cannot read such a row. Then restore the old body of app.persons_before_update() from 0055_family_records_children.sql and the old body of app.self_delete_member(uuid) from 0056_certifications.sql, re-create the check persons_age_basis without 'birth_year' and drop the check persons_age_basis_birth_year. After that, set relationship to null for every child (UPDATE app.persons SET relationship = NULL WHERE is_minor = true): the old trigger lets a child move to another family without re-sealing relationship, which would leave it sealed under the old family's key and unreadable after a later roll-forward. That loses the child's relationship only; the guardian link stays. The columns birth_year, relationship and added_by_person_id may stay: nothing reads them. Dropping them loses what they hold, so that is a later migration, after the code that writes them is gone.
--
-- Three nullable columns on app.persons (which already has org_id, community_id, RLS and FORCE RLS):
--   birth_year          bytea, restricted: a child's year of birth when no full date is held, sealed under the household key (label people.birth_year). Never set for an adult.
--   relationship        bytea, confidential: one of seven values, sealed under the household key for a child and the community key for an adult (label people.relationship).
--   added_by_person_id  uuid, internal: the contact who added this person in the app. Set at insert, never updated (app has no UPDATE on it). No foreign key: it may outlive that contact.
-- SQL filters only on added_by_person_id (clear). Nothing in SQL reads birth_year or relationship.
--
-- The two function bodies below are copied from their latest versions (app.persons_before_update from 0055_family_records_children.sql, app.self_delete_member from 0056_certifications.sql) with only the changes the plan names. Owner, search path and grants are unchanged. app.purge_deleted_persons is not touched: the new columns go with the row.
--> statement-breakpoint
ALTER TABLE "app"."persons" DROP CONSTRAINT "persons_age_basis";--> statement-breakpoint
ALTER TABLE "app"."persons" ADD COLUMN "birth_year" "bytea";--> statement-breakpoint
ALTER TABLE "app"."persons" ADD COLUMN "relationship" "bytea";--> statement-breakpoint
ALTER TABLE "app"."persons" ADD COLUMN "added_by_person_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."persons" ADD CONSTRAINT "persons_age_basis_birth_year" CHECK (("app"."persons"."age_basis" = 'birth_year') = ("app"."persons"."birth_year" is not null) and ("app"."persons"."birth_year" is null or "app"."persons"."is_minor" = true));--> statement-breakpoint
ALTER TABLE "app"."persons" ADD CONSTRAINT "persons_age_basis" CHECK ("app"."persons"."age_basis" in ('date_of_birth', 'birth_year', 'declared_adult', 'unknown'));
--> statement-breakpoint
GRANT UPDATE (birth_year, relationship) ON app.persons TO app;
--> statement-breakpoint
-- A child's move re-seals both new columns as it does every other sealed column: they join the re-sealed test, the distinct check and the header check.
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
      OR NEW.address IS DISTINCT FROM OLD.address
      OR NEW.birth_year IS DISTINCT FROM OLD.birth_year
      OR NEW.relationship IS DISTINCT FROM OLD.relationship;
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
      OR (NEW.birth_year IS NOT NULL AND NEW.birth_year IS NOT DISTINCT FROM OLD.birth_year)
      OR (NEW.relationship IS NOT NULL AND NEW.relationship IS NOT DISTINCT FROM OLD.relationship)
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
      OR (NEW.birth_year IS NOT NULL AND substring(NEW.birth_year from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
      OR (NEW.relationship IS NOT NULL AND substring(NEW.relationship from 2 for 16) IS DISTINCT FROM uuid_send(v_key_id))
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
-- A parishioner's deletion also deletes the family members they added in the app (ADR 0044 point 7).
-- Lock order: the family first (FOR UPDATE), then the caller, then the people deleted with them, so that an add (which holds the family FOR SHARE and then the caller) and a deletion never cross. A caller with no family is only locked itself. The family is read without a lock, locked, then the caller is locked and the family read again: if it changed, start again, at most three times.
-- A family staff have deleted is locked and read like any other, so deleting an account still works there.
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
