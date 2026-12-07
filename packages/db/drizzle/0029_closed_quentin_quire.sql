CREATE TABLE "identity"."session_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"action" text NOT NULL,
	"method" text,
	"refresh_family" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "session_events_action" CHECK ("identity"."session_events"."action" in ('signed_in', 'signed_out', 'family_revoked')),
	CONSTRAINT "session_events_method" CHECK ("identity"."session_events"."method" is null or "identity"."session_events"."method" in ('passkey', 'totp', 'backup_code', 'factor_setup')),
	CONSTRAINT "session_events_method_action" CHECK (("identity"."session_events"."method" is not null) = ("identity"."session_events"."action" = 'signed_in'))
);
--> statement-breakpoint
ALTER TABLE "identity"."session_events" ADD CONSTRAINT "session_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_events_user_id_occurred_at_idx" ON "identity"."session_events" USING btree ("user_id","occurred_at");
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON identity.session_events FROM identity, PUBLIC;
--> statement-breakpoint
REVOKE ALL ON identity.session_events FROM app, platform, PUBLIC;
--> statement-breakpoint
CREATE POLICY "community_role_grants_definer_read" ON "app"."community_role_grants" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "organisation_role_grants_definer_read" ON "app"."organisation_role_grants" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.user_role_communities(p_user_id uuid)
RETURNS TABLE(community_id uuid, slug text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required';
  END IF;

  RETURN QUERY
  SELECT c.id AS community_id, c.slug
  FROM app.community_role_grants crg
  JOIN platform.communities c
    ON c.id = crg.community_id
   AND c.organisation_id = crg.org_id
  WHERE crg.user_id = p_user_id
  UNION
  SELECT c.id AS community_id, c.slug
  FROM app.organisation_role_grants org
  JOIN platform.communities c
    ON c.organisation_id = org.org_id
  WHERE org.user_id = p_user_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.user_role_communities(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.user_role_communities(uuid) TO app;
