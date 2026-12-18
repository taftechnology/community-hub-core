ALTER TABLE "identity"."sessions" DROP CONSTRAINT "sessions_kind_v2";--> statement-breakpoint
ALTER TABLE "app"."organisation_members" DROP CONSTRAINT "organisation_members_source";--> statement-breakpoint
ALTER TABLE "identity"."otp_challenges" DROP CONSTRAINT "otp_challenges_purpose";--> statement-breakpoint
ALTER TABLE "identity"."session_events" DROP CONSTRAINT "session_events_method";--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD COLUMN "member_org_id" uuid;--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD COLUMN "member_community_id" uuid;--> statement-breakpoint
ALTER TABLE "identity"."otp_challenges" ADD COLUMN "community_id" uuid;--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD CONSTRAINT "sessions_member_binding" CHECK ((("identity"."sessions"."kind" = 'member') = ("identity"."sessions"."member_org_id" is not null)) and (("identity"."sessions"."kind" = 'member') = ("identity"."sessions"."member_community_id" is not null)));--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD CONSTRAINT "sessions_kind_v2" CHECK ("identity"."sessions"."kind" in ('tenant', 'operator', 'enrolment', 'second_factor', 'support', 'member'));--> statement-breakpoint
ALTER TABLE "app"."organisation_members" ADD CONSTRAINT "organisation_members_source" CHECK ("app"."organisation_members"."source" in ('invitation', 'provision', 'backfill', 'mobile_app'));--> statement-breakpoint
ALTER TABLE "identity"."otp_challenges" ADD CONSTRAINT "otp_challenges_community" CHECK (("identity"."otp_challenges"."purpose" = 'member_sign_in') = ("identity"."otp_challenges"."community_id" is not null));--> statement-breakpoint
ALTER TABLE "identity"."otp_challenges" ADD CONSTRAINT "otp_challenges_purpose" CHECK ("identity"."otp_challenges"."purpose" in ('sign_in', 'operator_enrolment', 'member_sign_in'));--> statement-breakpoint
ALTER TABLE "identity"."session_events" ADD CONSTRAINT "session_events_method" CHECK ("identity"."session_events"."method" is null or "identity"."session_events"."method" in ('passkey', 'totp', 'backup_code', 'factor_setup', 'member_email_code'));
--> statement-breakpoint
-- Whether an account is still used in any organisation: a membership, an organisation role or a community role. It reads across organisations and changes nothing, and it needs no tenant scope. app.self_delete_member ends with it, and the runbook close (apps/api/src/member-close.ts) calls it, so the rule is in one place.
CREATE FUNCTION app.member_account_in_use(p_user uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
  SELECT EXISTS (SELECT 1 FROM app.organisation_members WHERE user_id = p_user)
    OR EXISTS (SELECT 1 FROM app.organisation_role_grants WHERE user_id = p_user)
    OR EXISTS (SELECT 1 FROM app.community_role_grants WHERE user_id = p_user);
$$;
--> statement-breakpoint
ALTER FUNCTION app.member_account_in_use(uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.member_account_in_use(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.member_account_in_use(uuid) TO app;
--> statement-breakpoint
-- A parishioner deletes their own account in one community (ADR 0040). It follows ADR 0026 point 2: the function runs with the owner's rights, in the caller's tenant scope, for the one contact linked to the account.
-- Its delete statements are copied from app.purge_deleted_persons (0045), but without the 720-hour wait and without the skip for a linked contact, and it voids every pending invitation for the contact, live or expired (a live one would otherwise block the delete through its RESTRICT foreign key).
-- It refuses, with these messages: 'tenant scope required', 'p_user is required', 'staff_account' (the account holds a role in the organisation), 'not_linked' (no link in the community) and 'sole_guardian' (the contact is a minor's only visible guardian).
-- It returns app.member_account_in_use(p_user): whether the account still has a membership or a role in any organisation, which is the only cross-organisation fact it reads.
CREATE FUNCTION app.self_delete_member(p_user uuid)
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

  SELECT p.household_id
  INTO v_household
  FROM app.persons p
  WHERE p.org_id = v_org_uuid
    AND p.community_id = v_community_uuid
    AND p.id = v_person
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM app.guardian_links gl
    JOIN app.persons child
      ON child.org_id = gl.org_id
     AND child.id = gl.child_person_id
    WHERE gl.org_id = v_org_uuid
      AND gl.community_id = v_community_uuid
      AND gl.guardian_person_id = v_person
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

  DELETE FROM app.group_members
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.guardian_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND (guardian_person_id = v_person OR child_person_id = v_person);

  DELETE FROM app.person_tag_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.person_activity
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.life_events
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.event_rsvps
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  DELETE FROM app.form_submissions
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person;

  UPDATE app.invitations
  SET status = 'void',
      person_id = null,
      closed_at = now()
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person
    AND status = 'pending';

  UPDATE app.invitations
  SET person_id = null
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND person_id = v_person
    AND status IN ('accepted', 'revoked', 'void');

  DELETE FROM app.user_links
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND user_id = p_user;

  DELETE FROM app.persons
  WHERE org_id = v_org_uuid
    AND community_id = v_community_uuid
    AND id = v_person;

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
ALTER FUNCTION app.self_delete_member(uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.self_delete_member(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.self_delete_member(uuid) TO app;
--> statement-breakpoint
-- Recovery note: expand only. The new session kind, otp purpose, session-event method and membership source values and the three new columns are unused by the code deployed before this change, and app.self_delete_member has one caller. To undo it: DROP FUNCTION app.self_delete_member(uuid); DROP FUNCTION app.member_account_in_use(uuid); delete any identity.sessions rows of kind 'member', any identity.otp_challenges rows of purpose 'member_sign_in' and any identity.session_events rows of method 'member_email_code'; update or delete any app.organisation_members rows of source 'mobile_app' (only after their user_links rows are gone); then re-create sessions_kind_v2, otp_challenges_purpose, session_events_method and organisation_members_source from the migrations that last set them (see the meta snapshot 0051) without the new values, and drop sessions_member_binding, otp_challenges_community and the columns sessions.member_org_id, sessions.member_community_id and otp_challenges.community_id. Closed accounts (a placeholder address, no name) cannot be restored, by design.
