-- Automatic deletion (spec docs/specs/2026-12-31-automatic-deletion.md, plan task 1, ADR 0054). Expand only.
--
-- Two SECURITY DEFINER functions and one grant. app.due_retention_communities names the communities that hold something past its time, ids only. app.purge_closed_support_requests deletes a community's support requests closed for 24 months, because app has no DELETE on those tables and keeps none. The identity role gains DELETE on identity.email_changes (ADR 0030 refused it until a period existed).
--
-- The due function reads across communities, so migrator needs a read policy on the tables it looks at. The policy applies only while app.org_id is the nil organisation, which the function sets for its own read and clears again, so a definer function that runs inside one community goes on seeing that community only (0076). The nil organisation is also what keeps community_isolation from failing on an unset scope.
CREATE POLICY "persons_definer_read" ON "app"."persons" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "households_definer_read" ON "app"."households" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "life_events_definer_read" ON "app"."life_events" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "user_links_retention_read" ON "app"."user_links" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "invitations_definer_read" ON "app"."invitations" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "guardian_links_definer_read" ON "app"."guardian_links" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "form_submissions_definer_read" ON "app"."form_submissions" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "form_submission_files_definer_read" ON "app"."form_submission_files" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "certificate_requests_definer_read" ON "app"."certificate_requests" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "files_definer_read" ON "app"."files" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
-- A community with only what the purges skip (app.purge_deleted_persons and app.purge_deleted_households) is not named. A change to what they skip changes this too.
CREATE FUNCTION app.due_retention_communities(p_limit integer, p_after uuid)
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

  -- The scan scope: the retention read policies apply to it and to nothing else.
  PERFORM set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true),
    set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);

  RETURN QUERY
  SELECT d.org_id, d.community_id
  FROM (
    SELECT p.org_id, p.community_id
    FROM app.persons p
    WHERE p.deleted_at <= now() - interval '720 hours'
      AND NOT EXISTS (
        SELECT 1
        FROM app.user_links ul
        WHERE ul.org_id = p.org_id
          AND ul.community_id = p.community_id
          AND ul.person_id = p.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM app.invitations inv
        WHERE inv.org_id = p.org_id
          AND inv.community_id = p.community_id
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
        WHERE gl.org_id = p.org_id
          AND gl.community_id = p.community_id
          AND gl.guardian_person_id = p.id
          AND child.is_minor = true
          AND NOT EXISTS (
            SELECT 1
            FROM app.guardian_links other_gl
            JOIN app.persons other_g
              ON other_g.org_id = other_gl.org_id
             AND other_g.id = other_gl.guardian_person_id
            WHERE other_gl.org_id = p.org_id
              AND other_gl.community_id = p.community_id
              AND other_gl.child_person_id = gl.child_person_id
              AND other_gl.guardian_person_id <> p.id
              AND other_g.deleted_at IS NULL
          )
      )

    UNION

    SELECT h.org_id, h.community_id
    FROM app.households h
    WHERE h.deleted_at <= now() - interval '720 hours'
      AND NOT EXISTS (
        SELECT 1
        FROM app.persons m
        WHERE m.org_id = h.org_id
          AND m.community_id = h.community_id
          AND m.household_id = h.id
          AND m.is_minor = true
      )

    UNION

    SELECT le.org_id, le.community_id
    FROM app.life_events le
    WHERE le.deleted_at < now() - interval '720 hours'

    UNION

    SELECT s.org_id, s.community_id
    FROM app.form_submissions s
    WHERE s.submitted_at <= now() - interval '24 months'

    UNION

    SELECT r.org_id, r.community_id
    FROM app.support_requests r
    WHERE r.status = 'closed'
      AND r.closed_at <= now() - interval '24 months'

    UNION

    SELECT c.org_id, c.community_id
    FROM app.certificate_requests c
    WHERE c.status IN ('COMPLETED', 'CANCELLED', 'REJECTED')
      AND c.updated_at <= now() - interval '24 months'

    UNION

    SELECT f.org_id, f.community_id
    FROM app.files f
    WHERE f.status = 'discarded'
      OR (f.status IN ('checked', 'pending') AND f.created_at < now() - interval '24 hours')

    UNION

    SELECT a.org_id, a.community_id
    FROM app.form_submission_files a
    WHERE (a.claimed_at IS NOT NULL AND a.submission_id IS NULL)
      OR (a.claimed_at IS NULL AND a.expires_at <= now())
  ) d
  WHERE p_after IS NULL OR d.community_id > p_after
  ORDER BY d.community_id
  LIMIT p_limit;

  PERFORM set_config('app.org_id', '', true), set_config('app.community_id', '', true);
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.due_retention_communities(integer, uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.due_retention_communities(integer, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.due_retention_communities(integer, uuid) TO app;
--> statement-breakpoint
CREATE FUNCTION app.purge_closed_support_requests(p_limit integer)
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

  SELECT coalesce(array_agg(t.id), '{}')
  INTO v_target_ids
  FROM (
    SELECT r.id
    FROM app.support_requests r
    WHERE r.org_id = v_org_uuid
      AND r.community_id = v_community_uuid
      AND r.status = 'closed'
      AND r.closed_at <= now() - interval '24 months'
    ORDER BY r.closed_at ASC, r.id ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  ) t;

  DELETE FROM app.support_request_messages
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND request_id = ANY(v_target_ids);

  DELETE FROM app.support_requests
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id = ANY(v_target_ids);

  RETURN QUERY
  SELECT unnest(v_target_ids);
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.purge_closed_support_requests(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_closed_support_requests(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_closed_support_requests(integer) TO app;
--> statement-breakpoint
GRANT DELETE ON TABLE identity.email_changes TO identity;
-- Recovery note: expand only. The code deployed before this change calls neither function and never deletes an email change. Deploy the previous build. A later migration drops the two functions and the ten policies, and revokes DELETE on identity.email_changes from identity.
