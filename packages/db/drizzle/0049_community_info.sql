CREATE TABLE "app"."community_profiles" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"site_title" text NOT NULL,
	"site_description" text,
	"denomination" text,
	"mission_statement" text,
	"description" text,
	"physical_address" text,
	"mailing_address" text,
	"phone" text,
	"emergency_phone" text,
	"fax" text,
	"general_email" text,
	"website" text,
	"time_zone" text NOT NULL,
	"logo_file_id" uuid,
	"logo_public_key" text,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by_user_id" uuid NOT NULL,
	CONSTRAINT "community_profiles_org_id_community_id_pk" PRIMARY KEY("org_id","community_id"),
	CONSTRAINT "community_profiles_community_id_unique" UNIQUE("community_id"),
	CONSTRAINT "community_profiles_site_title_len" CHECK (char_length("app"."community_profiles"."site_title") between 1 and 120),
	CONSTRAINT "community_profiles_site_description_len" CHECK ("app"."community_profiles"."site_description" is null or char_length("app"."community_profiles"."site_description") <= 500),
	CONSTRAINT "community_profiles_denomination" CHECK ("app"."community_profiles"."denomination" is null or "app"."community_profiles"."denomination" in ('Catholic', 'Protestant', 'Orthodox', 'Baptist', 'Methodist', 'Lutheran', 'Presbyterian', 'Episcopal', 'Other')),
	CONSTRAINT "community_profiles_mission_statement_len" CHECK ("app"."community_profiles"."mission_statement" is null or char_length("app"."community_profiles"."mission_statement") <= 1000),
	CONSTRAINT "community_profiles_description_len" CHECK ("app"."community_profiles"."description" is null or char_length("app"."community_profiles"."description") <= 5000),
	CONSTRAINT "community_profiles_physical_address_len" CHECK ("app"."community_profiles"."physical_address" is null or char_length("app"."community_profiles"."physical_address") <= 300),
	CONSTRAINT "community_profiles_mailing_address_len" CHECK ("app"."community_profiles"."mailing_address" is null or char_length("app"."community_profiles"."mailing_address") <= 300),
	CONSTRAINT "community_profiles_phone_shape" CHECK ("app"."community_profiles"."phone" is null or (char_length("app"."community_profiles"."phone") <= 40 and "app"."community_profiles"."phone" ~ '^[0-9 +()-]*$')),
	CONSTRAINT "community_profiles_emergency_phone_shape" CHECK ("app"."community_profiles"."emergency_phone" is null or (char_length("app"."community_profiles"."emergency_phone") <= 40 and "app"."community_profiles"."emergency_phone" ~ '^[0-9 +()-]*$')),
	CONSTRAINT "community_profiles_fax_shape" CHECK ("app"."community_profiles"."fax" is null or (char_length("app"."community_profiles"."fax") <= 40 and "app"."community_profiles"."fax" ~ '^[0-9 +()-]*$')),
	CONSTRAINT "community_profiles_general_email_shape" CHECK ("app"."community_profiles"."general_email" is null or (char_length("app"."community_profiles"."general_email") <= 254 and "app"."community_profiles"."general_email" ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$')),
	CONSTRAINT "community_profiles_website_shape" CHECK ("app"."community_profiles"."website" is null or (char_length("app"."community_profiles"."website") <= 300 and "app"."community_profiles"."website" ~ '^https?://[^[:space:]]+$')),
	CONSTRAINT "community_profiles_time_zone_len" CHECK (char_length("app"."community_profiles"."time_zone") between 1 and 64),
	CONSTRAINT "community_profiles_version" CHECK ("app"."community_profiles"."version" >= 1),
	CONSTRAINT "community_profiles_logo_pair" CHECK ("app"."community_profiles"."logo_public_key" is null or "app"."community_profiles"."logo_file_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."community_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_content_type";--> statement-breakpoint
-- Validating the key reads app.files, whose policy casts the tenant settings to uuid. The new table is empty, so a nil scope for this one statement lets the check run.
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);--> statement-breakpoint
ALTER TABLE "app"."community_profiles" ADD CONSTRAINT "community_profiles_logo_file_fk" FOREIGN KEY ("org_id","community_id","logo_file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_content_type" CHECK ("app"."files"."content_type" in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" = 'bulletin_pdf' and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" = 'community_logo' and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."community_profiles" AS PERMISSIVE FOR ALL TO public USING ("app"."community_profiles"."org_id" = current_setting('app.org_id')::uuid and "app"."community_profiles"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."community_profiles"."org_id" = current_setting('app.org_id')::uuid and "app"."community_profiles"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
ALTER TABLE "app"."community_profiles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "community_profiles_definer_read" ON "app"."community_profiles" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
DROP FUNCTION app.user_role_communities(uuid);
--> statement-breakpoint
CREATE FUNCTION app.user_role_communities(p_user_id uuid)
RETURNS TABLE(community_id uuid, slug text, site_title text, name text)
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
  SELECT g.community_id, g.slug, p.site_title, g.name
  FROM (
    SELECT c.id AS community_id, c.organisation_id AS org_id, c.slug, c.name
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
    SELECT c.id AS community_id, c.organisation_id AS org_id, c.slug, c.name
    FROM app.organisation_role_grants org
    JOIN platform.communities c
      ON c.organisation_id = org.org_id
    JOIN app.organisation_members om
      ON om.org_id = org.org_id
     AND om.user_id = p_user_id
     AND om.status = 'active'
    WHERE org.user_id = p_user_id
  ) g
  LEFT JOIN app.community_profiles p
    ON p.community_id = g.community_id
   AND p.org_id = g.org_id;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.user_role_communities(uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.user_role_communities(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.user_role_communities(uuid) TO app;
--> statement-breakpoint
-- Recovery note: expand only. The table is new and unused by the code deployed before this change; a later migration drops it once the code that uses it is gone and its rows are deleted. Re-creating custom_role_permissions_permission without 'settings.manage' undoes the permission change, and only after deleting any custom_role_permissions rows that hold it. Re-creating files_purpose and files_content_type without 'community_logo' and the three image types undoes the file change, and only after deleting any files rows that use them. To restore the old function, DROP app.user_role_communities(uuid) and CREATE it from 0033_fresh_lake.sql, then REVOKE ALL FROM PUBLIC and GRANT EXECUTE TO app as that file does; old code selects only community_id and slug, which stay first, so a revert of the code needs no database change.
