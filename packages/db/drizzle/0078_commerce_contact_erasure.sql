-- Shop orders and a contact that goes (spec docs/specs/2026-12-28-commerce.md, plan task 2). Expand only: app.self_delete_member and app.purge_deleted_persons are replaced with their bodies from 0075_membership_contact_erasure.sql and one block for shop orders. Same signatures, owner and grants.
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

  -- Volunteers (ADR 0051): every document of these contacts' volunteers is marked discarded and its row deleted. A volunteer with no check goes. One with a check keeps the checks, the role, the ministry areas and the status dates, is no longer linked to a contact and becomes archived. The volunteers reference the contact with RESTRICT, so this has to run before the contact is deleted.
  UPDATE app.files
  SET status = 'discarded',
      updated_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id IN (
      SELECT d.file_id
      FROM app.volunteer_documents d
      JOIN app.volunteers v
        ON v.org_id = d.org_id
       AND v.community_id = d.community_id
       AND v.id = d.volunteer_id
      WHERE d.org_id = v_org_uuid
        AND d.community_id = v_community_uuid
        AND v.org_id = v_org_uuid
        AND v.community_id = v_community_uuid
        AND v.person_id = ANY(v_all)
    );

  DELETE FROM app.volunteer_documents d
  USING app.volunteers v
  WHERE d.org_id = v_org_uuid
    AND d.community_id = v_community_uuid
    AND v.org_id = d.org_id
    AND v.community_id = d.community_id
    AND v.id = d.volunteer_id
    AND v.person_id = ANY(v_all);

  DELETE FROM app.volunteers v
  WHERE v.org_id = v_org_uuid
    AND v.community_id = v_community_uuid
    AND v.person_id = ANY(v_all)
    AND NOT EXISTS (
      SELECT 1
      FROM app.volunteer_checks c
      WHERE c.org_id = v.org_id
        AND c.community_id = v.community_id
        AND c.volunteer_id = v.id
    );

  UPDATE app.volunteers
  SET person_id = null,
      birth_date = null,
      details = null,
      identity_checked_at = null,
      identity_checked_by = null,
      status_changed_at = CASE WHEN status = 'archived' THEN status_changed_at ELSE now() END,
      status_changed_by = CASE WHEN status = 'archived' THEN status_changed_by ELSE null END,
      status = 'archived',
      version = version + 1,
      updated_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  -- Memberships: the emails, then the terms, then the memberships of these contacts are deleted. The memberships reference the contact with RESTRICT, so this has to run before the contact is deleted.
  DELETE FROM app.membership_emails e
  USING app.memberships m
  WHERE e.org_id = v_org_uuid
    AND e.community_id = v_community_uuid
    AND m.org_id = e.org_id
    AND m.community_id = e.community_id
    AND m.id = e.membership_id
    AND m.person_id = ANY(v_all);

  DELETE FROM app.membership_terms t
  USING app.memberships m
  WHERE t.org_id = v_org_uuid
    AND t.community_id = v_community_uuid
    AND m.org_id = t.org_id
    AND m.community_id = t.community_id
    AND m.id = t.membership_id
    AND m.person_id = ANY(v_all);

  DELETE FROM app.memberships
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

  -- Shop: an order of these contacts (linked only once paid, shop_orders_person_paid) is unlinked, and its phone and note are erased; its name and email stay with the record for the 7 years.
  UPDATE app.shop_orders
  SET person_id = null,
      phone = null,
      note = null,
      version = version + 1,
      updated_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_all);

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

  -- Volunteers (ADR 0051): every document of these contacts' volunteers is marked discarded and its row deleted. A volunteer with no check goes. One with a check keeps the checks, the role, the ministry areas and the status dates, is no longer linked to a contact and becomes archived. The volunteers reference the contact with RESTRICT, so this has to run before the contact is deleted.
  UPDATE app.files
  SET status = 'discarded',
      updated_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id IN (
      SELECT d.file_id
      FROM app.volunteer_documents d
      JOIN app.volunteers v
        ON v.org_id = d.org_id
       AND v.community_id = d.community_id
       AND v.id = d.volunteer_id
      WHERE d.org_id = v_org_uuid
        AND d.community_id = v_community_uuid
        AND v.org_id = v_org_uuid
        AND v.community_id = v_community_uuid
        AND v.person_id = ANY(v_target_ids)
    );

  DELETE FROM app.volunteer_documents d
  USING app.volunteers v
  WHERE d.org_id = v_org_uuid
    AND d.community_id = v_community_uuid
    AND v.org_id = d.org_id
    AND v.community_id = d.community_id
    AND v.id = d.volunteer_id
    AND v.person_id = ANY(v_target_ids);

  DELETE FROM app.volunteers v
  WHERE v.org_id = v_org_uuid
    AND v.community_id = v_community_uuid
    AND v.person_id = ANY(v_target_ids)
    AND NOT EXISTS (
      SELECT 1
      FROM app.volunteer_checks c
      WHERE c.org_id = v.org_id
        AND c.community_id = v.community_id
        AND c.volunteer_id = v.id
    );

  UPDATE app.volunteers
  SET person_id = null,
      birth_date = null,
      details = null,
      identity_checked_at = null,
      identity_checked_by = null,
      status_changed_at = CASE WHEN status = 'archived' THEN status_changed_at ELSE now() END,
      status_changed_by = CASE WHEN status = 'archived' THEN status_changed_by ELSE null END,
      status = 'archived',
      version = version + 1,
      updated_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  -- Memberships: the emails, then the terms, then the memberships of these contacts are deleted. The memberships reference the contact with RESTRICT, so this has to run before the contact is deleted.
  DELETE FROM app.membership_emails e
  USING app.memberships m
  WHERE e.org_id = v_org_uuid
    AND e.community_id = v_community_uuid
    AND m.org_id = e.org_id
    AND m.community_id = e.community_id
    AND m.id = e.membership_id
    AND m.person_id = ANY(v_target_ids);

  DELETE FROM app.membership_terms t
  USING app.memberships m
  WHERE t.org_id = v_org_uuid
    AND t.community_id = v_community_uuid
    AND m.org_id = t.org_id
    AND m.community_id = t.community_id
    AND m.id = t.membership_id
    AND m.person_id = ANY(v_target_ids);

  DELETE FROM app.memberships
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

  -- Shop: an order of these contacts (linked only once paid, shop_orders_person_paid) is unlinked, and its phone and note are erased; its name and email stay with the record for the 7 years.
  UPDATE app.shop_orders
  SET person_id = null,
      phone = null,
      note = null,
      version = version + 1,
      updated_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = ANY(v_target_ids);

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
-- Recovery note: expand only. To go back, replace both functions with their bodies from 0075_membership_contact_erasure.sql. The old bodies still work, since app.shop_orders unlinks the contact by itself (ON DELETE SET NULL), but they leave the phone and note of a paid order in place.
