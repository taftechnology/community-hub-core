ALTER TABLE "app"."custom_roles" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "app"."custom_roles" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "app"."organisation_members" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "custom_roles_community_name_unique" ON "app"."custom_roles" USING btree ("org_id","community_id",lower("name")) WHERE "app"."custom_roles"."name" is not null;--> statement-breakpoint
ALTER TABLE "app"."custom_roles" ADD CONSTRAINT "custom_roles_name" CHECK ("app"."custom_roles"."name" is null or char_length("app"."custom_roles"."name") between 1 and 100);--> statement-breakpoint
ALTER TABLE "app"."custom_roles" ADD CONSTRAINT "custom_roles_description" CHECK ("app"."custom_roles"."description" is null or char_length("app"."custom_roles"."description") between 1 and 500);--> statement-breakpoint
ALTER TABLE "app"."organisation_members" ADD CONSTRAINT "organisation_members_status" CHECK ("app"."organisation_members"."status" in ('active', 'deactivated'));
--> statement-breakpoint
GRANT UPDATE (status) ON app.organisation_members TO app;
--> statement-breakpoint
GRANT UPDATE (name, description) ON app.custom_roles TO app;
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
  JOIN app.organisation_members om
    ON om.org_id = crg.org_id
   AND om.user_id = p_user_id
   AND om.status = 'active'
  WHERE crg.user_id = p_user_id
  UNION
  SELECT c.id AS community_id, c.slug
  FROM app.organisation_role_grants org
  JOIN platform.communities c
    ON c.organisation_id = org.org_id
  JOIN app.organisation_members om
    ON om.org_id = org.org_id
   AND om.user_id = p_user_id
   AND om.status = 'active'
  WHERE org.user_id = p_user_id;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.user_role_communities(uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.user_role_communities(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.user_role_communities(uuid) TO app;
--> statement-breakpoint
CREATE POLICY "user_links_definer_read" ON "app"."user_links" AS PERMISSIVE FOR SELECT TO migrator USING (org_id = current_setting('app.org_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_role_grants_definer_delete" ON "app"."community_role_grants" AS PERMISSIVE FOR DELETE TO migrator USING (org_id = current_setting('app.org_id')::uuid);
--> statement-breakpoint
CREATE POLICY "user_links_definer_delete" ON "app"."user_links" AS PERMISSIVE FOR DELETE TO migrator USING (org_id = current_setting('app.org_id')::uuid);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.remove_organisation_member(p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') = ''
    OR coalesce(current_setting('app.community_id', true), '') = '' THEN
    RAISE EXCEPTION 'remove_organisation_member needs a tenant scope';
  END IF;

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required';
  END IF;

  DELETE FROM app.community_role_grants
  WHERE org_id = current_setting('app.org_id')::uuid
    AND user_id = p_user_id;

  DELETE FROM app.user_links
  WHERE org_id = current_setting('app.org_id')::uuid
    AND user_id = p_user_id;

  DELETE FROM app.organisation_role_grants
  WHERE org_id = current_setting('app.org_id')::uuid
    AND user_id = p_user_id;

  DELETE FROM app.organisation_members
  WHERE org_id = current_setting('app.org_id')::uuid
    AND user_id = p_user_id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.remove_organisation_member(uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.remove_organisation_member(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.remove_organisation_member(uuid) TO app;
