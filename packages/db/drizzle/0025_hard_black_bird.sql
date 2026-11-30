CREATE TABLE "identity"."support_reset_records" (
	"operator_event_id" uuid PRIMARY KEY NOT NULL,
	"audit_row_count" integer DEFAULT 0 NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" DROP CONSTRAINT "second_factor_events_event";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD COLUMN "target_user_id" uuid;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD COLUMN "ticket_reference" text;--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD COLUMN "actor_user_id" uuid;--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD COLUMN "operator_event_id" uuid;--> statement-breakpoint
ALTER TABLE "identity"."support_reset_records" ADD CONSTRAINT "support_reset_records_operator_event_id_operator_events_id_fk" FOREIGN KEY ("operator_event_id") REFERENCES "identity"."operator_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_user_id_users_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "identity"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD CONSTRAINT "second_factor_events_operator_event_id_operator_events_id_fk" FOREIGN KEY ("operator_event_id") REFERENCES "identity"."operator_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target" CHECK (("identity"."operator_events"."target_user_id" is not null) = ("identity"."operator_events"."action" = 'second_factor_reset'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" = 'second_factor_reset')) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset'));--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD CONSTRAINT "second_factor_events_actor_user_id" CHECK (("identity"."second_factor_events"."actor_user_id" is not null) = ("identity"."second_factor_events"."event" in ('reset_by_admin', 'reset_by_support')));--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD CONSTRAINT "second_factor_events_operator_event_id" CHECK (("identity"."second_factor_events"."operator_event_id" is not null) = ("identity"."second_factor_events"."event" = 'reset_by_support'));--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD CONSTRAINT "second_factor_events_event" CHECK ("identity"."second_factor_events"."event" in ('totp_enrolled', 'totp_removed', 'passkey_enrolled', 'passkey_removed', 'backup_codes_generated', 'backup_code_used', 'verify_failed', 'reset_by_admin', 'reset_by_support'));
--> statement-breakpoint
REVOKE ALL ON TABLE identity.support_reset_records FROM identity, PUBLIC;
--> statement-breakpoint
CREATE POLICY "organisation_members_definer_read" ON "app"."organisation_members" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.user_in_other_organisation(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_org_text text;
  v_org_id uuid;
BEGIN
  v_org_text := nullif(current_setting('app.org_id', true), '');
  IF v_org_text IS NULL THEN
    RAISE EXCEPTION 'app.org_id is not set';
  END IF;

  v_org_id := v_org_text::uuid;

  IF p_user_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM app.organisation_members om
    WHERE om.org_id = v_org_id
      AND om.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'user is not a member';
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM app.organisation_members om
    WHERE om.user_id = p_user_id
      AND om.org_id <> v_org_id
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.user_in_other_organisation(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.user_in_other_organisation(uuid) TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.record_support_factor_reset(
  p_user_id uuid,
  p_operator_event_id uuid,
  p_request_id uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_actor_id uuid;
  v_org_ids uuid[];
  v_org_id uuid;
  v_community_ids uuid[];
  v_community_id uuid;
  v_grant_ids uuid[];
  v_grant_id uuid;
  v_written integer := 0;
  v_attempts integer;
  v_constraint text;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> '' THEN
    RAISE EXCEPTION 'app.org_id is set';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('ops.reset:' || p_operator_event_id::text, 0));

  SELECT oe.user_id
  INTO v_actor_id
  FROM identity.operator_events oe
  WHERE oe.id = p_operator_event_id
    AND oe.action = 'second_factor_reset'
    AND oe.target_user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'operator event not found';
  END IF;

  BEGIN
    INSERT INTO identity.support_reset_records (operator_event_id)
    VALUES (p_operator_event_id);
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'operator event already recorded';
  END;

  SELECT coalesce(array_agg(om.org_id ORDER BY om.org_id), '{}')
  INTO v_org_ids
  FROM app.organisation_members om
  WHERE om.user_id = p_user_id;

  FOREACH v_org_id IN ARRAY v_org_ids LOOP
    PERFORM set_config('app.org_id', v_org_id::text, true);
    PERFORM set_config('app.community_id', '', true);
    PERFORM pg_advisory_xact_lock(
      hashtextextended('access.org:' || current_setting('app.org_id'), 0)
    );

    v_attempts := 0;
    LOOP
      v_attempts := v_attempts + 1;
      BEGIN
        INSERT INTO app.audit_events (
          id, actor_kind, actor_id, action, target_ids, purpose, request_id
        ) VALUES (
          gen_random_uuid(),
          'support',
          v_actor_id,
          'access.second_factor.reset_started_by_support',
          ARRAY[p_user_id, p_operator_event_id],
          'access.second_factor.reset_started_by_support',
          p_request_id
        );
        EXIT;
      EXCEPTION
        WHEN unique_violation THEN
          GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
          IF v_constraint = 'audit_events_org_id_seq_unique' AND v_attempts < 5 THEN
            CONTINUE;
          END IF;
          RAISE;
      END;
    END LOOP;
    v_written := v_written + 1;

    SELECT coalesce(array_agg(c.id ORDER BY c.id), '{}')
    INTO v_community_ids
    FROM platform.communities c
    WHERE c.organisation_id = v_org_id;

    FOREACH v_community_id IN ARRAY v_community_ids LOOP
      PERFORM set_config('app.community_id', v_community_id::text, true);

      SELECT coalesce(array_agg(crg.id ORDER BY crg.id), '{}')
      INTO v_grant_ids
      FROM app.community_role_grants crg
      WHERE crg.org_id = v_org_id
        AND crg.community_id = v_community_id
        AND crg.user_id = p_user_id
        AND crg.role_key = 'community_admin';

      FOREACH v_grant_id IN ARRAY v_grant_ids LOOP
        DELETE FROM app.community_role_grants crg
        WHERE crg.org_id = v_org_id
          AND crg.community_id = v_community_id
          AND crg.id = v_grant_id;

        v_attempts := 0;
        LOOP
          v_attempts := v_attempts + 1;
          BEGIN
            INSERT INTO app.audit_events (
              id, actor_kind, actor_id, action, target_ids, purpose, request_id
            ) VALUES (
              gen_random_uuid(),
              'support',
              v_actor_id,
              'access.role.revoked_by_support',
              ARRAY[v_grant_id, p_user_id, p_operator_event_id],
              'access.role.revoked_by_support',
              p_request_id
            );
            EXIT;
          EXCEPTION
            WHEN unique_violation THEN
              GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
              IF v_constraint = 'audit_events_org_id_seq_unique' AND v_attempts < 5 THEN
                CONTINUE;
              END IF;
              RAISE;
          END;
        END LOOP;
        v_written := v_written + 1;
      END LOOP;
    END LOOP;
  END LOOP;

  UPDATE identity.support_reset_records
  SET audit_row_count = v_written
  WHERE operator_event_id = p_operator_event_id;

  PERFORM set_config('app.org_id', '', true);
  PERFORM set_config('app.community_id', '', true);

  RETURN v_written;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.record_support_factor_reset(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.record_support_factor_reset(uuid, uuid, uuid) TO app;
