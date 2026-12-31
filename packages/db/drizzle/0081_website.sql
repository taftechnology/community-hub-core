-- A website for each parish (spec docs/specs/2026-12-31-jellycube-host-adapter.md, plan task 2). Expand only.
--
-- One new table, app.websites, one row for a community, with org_id, community_id, RLS and FORCE RLS. The custom-role permission check gains website.manage and website.edit, and one SECURITY DEFINER function lists the communities whose website the timer has to look at.
--> statement-breakpoint
CREATE TABLE "app"."websites" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"site_id" text NOT NULL,
	"address" text NOT NULL,
	"state" text DEFAULT 'ready' NOT NULL,
	"first_published_at" timestamp with time zone,
	"last_published_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "websites_org_id_community_id_pk" PRIMARY KEY("org_id","community_id"),
	CONSTRAINT "websites_state" CHECK ("app"."websites"."state" in ('ready', 'suspended')),
	CONSTRAINT "websites_address" CHECK ("app"."websites"."address" ~ '^https://[^/]+$' and char_length("app"."websites"."address") <= 300),
	CONSTRAINT "websites_published_pair" CHECK (("app"."websites"."first_published_at" is null) = ("app"."websites"."last_published_at" is null))
);
--> statement-breakpoint
ALTER TABLE "app"."websites" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."websites" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
CREATE UNIQUE INDEX "websites_site_id_unique" ON "app"."websites" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "websites_checked_idx" ON "app"."websites" USING btree ("checked_at");--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage', 'certifications.manage', 'broadcasts.send', 'records.manage', 'volunteers.manage', 'membership.manage', 'commerce.manage', 'people.pastoral_notes', 'website.manage', 'website.edit'));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."websites" AS PERMISSIVE FOR ALL TO public USING ("app"."websites"."org_id" = current_setting('app.org_id')::uuid and "app"."websites"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."websites"."org_id" = current_setting('app.org_id')::uuid and "app"."websites"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
-- The default privileges give app a full UPDATE and DELETE. Who a row belongs to and when it was made never change. A row goes when its website is gone at Jellycube.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.websites FROM app;
--> statement-breakpoint
GRANT UPDATE (address, state, first_published_at, last_published_at, updated_at, checked_at) ON app.websites TO app;
--> statement-breakpoint
GRANT DELETE ON TABLE app.websites TO app;
--> statement-breakpoint
CREATE POLICY "websites_definer_read" ON "app"."websites" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
-- The communities whose website the timer has to look at, the longest waiting first. It answers ids only. A website is looked at every 15 minutes.
CREATE FUNCTION app.due_website_communities(p_limit integer)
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

  RETURN QUERY
  SELECT w.org_id, w.community_id
  FROM app.websites w
  WHERE w.checked_at < now() - interval '15 minutes'
  ORDER BY w.checked_at, w.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.due_website_communities(integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.due_website_communities(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.due_website_communities(integer) TO app;
-- Recovery note: expand only. The table is new and unused by the code deployed before this change. Deploy the previous build: it ignores the table and the function. The older service cannot edit a custom role that holds website.manage or website.edit (it still reads it): take the two permissions off such roles first.
