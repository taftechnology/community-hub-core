CREATE TABLE "platform"."app_listings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"app_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"featured" boolean DEFAULT false NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"suburb" text,
	"state" text,
	"postcode" text,
	"street_address" text,
	"latitude" numeric(5, 2),
	"longitude" numeric(5, 2),
	"verified" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by_operator_id" uuid,
	CONSTRAINT "app_listings_app_community_unique" UNIQUE("app_id","community_id"),
	CONSTRAINT "app_listings_status" CHECK ("platform"."app_listings"."status" in ('draft', 'live', 'hidden')),
	CONSTRAINT "app_listings_sort_order" CHECK ("platform"."app_listings"."sort_order" between 0 and 9999),
	CONSTRAINT "app_listings_suburb_len" CHECK ("platform"."app_listings"."suburb" is null or char_length("platform"."app_listings"."suburb") between 1 and 80),
	CONSTRAINT "app_listings_state" CHECK ("platform"."app_listings"."state" is null or "platform"."app_listings"."state" in ('ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA')),
	CONSTRAINT "app_listings_postcode" CHECK ("platform"."app_listings"."postcode" is null or "platform"."app_listings"."postcode" ~ '^[0-9]{4}$'),
	CONSTRAINT "app_listings_street_address_len" CHECK ("platform"."app_listings"."street_address" is null or char_length("platform"."app_listings"."street_address") between 1 and 200),
	CONSTRAINT "app_listings_latitude" CHECK ("platform"."app_listings"."latitude" is null or "platform"."app_listings"."latitude" between -90 and 90),
	CONSTRAINT "app_listings_longitude" CHECK ("platform"."app_listings"."longitude" is null or "platform"."app_listings"."longitude" between -180 and 180),
	CONSTRAINT "app_listings_live_location" CHECK ("platform"."app_listings"."status" <> 'live' or ("platform"."app_listings"."suburb" is not null and "platform"."app_listings"."state" is not null and "platform"."app_listings"."latitude" is not null and "platform"."app_listings"."longitude" is not null)),
	CONSTRAINT "app_listings_version" CHECK ("platform"."app_listings"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "platform"."mobile_apps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"name" text NOT NULL,
	"mode" text DEFAULT 'directory' NOT NULL,
	"region" text DEFAULT 'au' NOT NULL,
	"community_types" text[] NOT NULL,
	"vertical" text NOT NULL,
	"bundle_ids" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"push_app_id" text,
	"min_supported_version" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mobile_apps_key_unique" UNIQUE("key"),
	CONSTRAINT "mobile_apps_key" CHECK ("platform"."mobile_apps"."key" ~ '^[a-z0-9-]{3,40}$'),
	CONSTRAINT "mobile_apps_aliases" CHECK (cardinality("platform"."mobile_apps"."aliases") <= 10 and array_to_string("platform"."mobile_apps"."aliases", ',') ~ '^([a-z0-9-]{3,40}(,[a-z0-9-]{3,40})*)?$'),
	CONSTRAINT "mobile_apps_name_len" CHECK (char_length("platform"."mobile_apps"."name") between 1 and 60),
	CONSTRAINT "mobile_apps_mode" CHECK ("platform"."mobile_apps"."mode" = 'directory'),
	CONSTRAINT "mobile_apps_region" CHECK ("platform"."mobile_apps"."region" = 'au'),
	CONSTRAINT "mobile_apps_community_types" CHECK (cardinality("platform"."mobile_apps"."community_types") between 1 and 10 and array_to_string("platform"."mobile_apps"."community_types", ',') ~ '^[a-z][a-z0-9-]{1,31}(,[a-z][a-z0-9-]{1,31})*$'),
	CONSTRAINT "mobile_apps_vertical" CHECK ("platform"."mobile_apps"."vertical" ~ '^[a-z][a-z0-9-]{1,31}$'),
	CONSTRAINT "mobile_apps_bundle_ids" CHECK (jsonb_typeof("platform"."mobile_apps"."bundle_ids") = 'object'),
	CONSTRAINT "mobile_apps_push_app_id_len" CHECK ("platform"."mobile_apps"."push_app_id" is null or char_length("platform"."mobile_apps"."push_app_id") between 1 and 64),
	CONSTRAINT "mobile_apps_min_supported_version" CHECK ("platform"."mobile_apps"."min_supported_version" ~ '^[0-9]{1,4}[.][0-9]{1,4}[.][0-9]{1,4}$'),
	CONSTRAINT "mobile_apps_version" CHECK ("platform"."mobile_apps"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_target_community";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD COLUMN "target_app_id" uuid;--> statement-breakpoint
ALTER TABLE "platform"."app_listings" ADD CONSTRAINT "app_listings_app_id_mobile_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "platform"."mobile_apps"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."app_listings" ADD CONSTRAINT "app_listings_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "platform"."communities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_listings_community_id_idx" ON "platform"."app_listings" USING btree ("community_id");--> statement-breakpoint
CREATE INDEX "app_listings_app_status_idx" ON "platform"."app_listings" USING btree ("app_id","status");--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_app" CHECK (("identity"."operator_events"."target_app_id" is not null) = ("identity"."operator_events"."action" in ('app_create', 'app_update', 'app_listing_set')));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue', 'community_create', 'organisation_update', 'community_update', 'community_type_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'admin_session_ended', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run', 'enrolment_link_sent', 'app_create', 'app_update', 'app_listing_set'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue', 'community_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run', 'enrolment_link_sent', 'app_create', 'app_update', 'app_listing_set') or ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant') and "identity"."operator_events"."actor_user_id" is not null))) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_community" CHECK (("identity"."operator_events"."target_community_id" is not null) = ("identity"."operator_events"."action" in ('community_create', 'community_update', 'community_suspend', 'community_unsuspend', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_stripe_emails_off', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'admin_session_started', 'admin_session_ended', 'app_listing_set')));
--> statement-breakpoint
-- The launch app. Existing Parish Hub builds keep the alias `parish-hub`. The bundle IDs are the store's public identifiers.
INSERT INTO "platform"."mobile_apps" ("id", "key", "aliases", "name", "mode", "region", "community_types", "vertical", "bundle_ids", "push_app_id", "min_supported_version", "version", "created_at", "updated_at") VALUES (gen_random_uuid(), 'parish-hub-au', ARRAY['parish-hub'], 'Parish Hub', 'directory', 'au', ARRAY['church'], 'faith-church', '{"ios": "org.cybernetworks.parishHub", "android": "org.cybernetworks.parishHub"}'::jsonb, NULL, '1.0.0', 1, now(), now()) ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
-- The public directory reads the site title, description and logo key of communities that have a live listing, across organisations, from a route that has no tenant in scope.
-- Like app.user_role_communities (migrations 0030 and 0049) it runs with the table owner's rights, raises when a tenant scope is set or the argument is null or too long, and returns only these four columns.
-- It answers only for a community the directory would list: a live listing on an app of the community's region and type, and the community not suspended. These are the same rules as listLiveListings; the entitlement check stays in the app layer.
CREATE FUNCTION app.app_directory_profiles(community_ids uuid[])
RETURNS TABLE(community_id uuid, site_title text, site_description text, logo_public_key text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
#variable_conflict use_column
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF community_ids IS NULL THEN
    RAISE EXCEPTION 'community_ids is required';
  END IF;

  IF cardinality(community_ids) > 1000 THEN
    RAISE EXCEPTION 'too many community ids';
  END IF;

  RETURN QUERY
  SELECT p.community_id, p.site_title, p.site_description, p.logo_public_key
  FROM app.community_profiles p
  WHERE p.community_id = ANY (community_ids)
    AND EXISTS (
      SELECT 1
      FROM platform.app_listings l
      JOIN platform.mobile_apps a ON a.id = l.app_id
      JOIN platform.communities c ON c.id = l.community_id
      WHERE l.community_id = p.community_id
        AND l.status = 'live'
        AND c.suspended_at IS NULL
        AND c.region = a.region
        AND c.type_key = ANY (a.community_types)
    );
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.app_directory_profiles(uuid[]) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.app_directory_profiles(uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.app_directory_profiles(uuid[]) TO app;
--> statement-breakpoint
-- Recovery note: expand only. The two tables, the function and the audit column are new and unused by the code deployed before this change. A hand rollback drops app.app_directory_profiles(uuid[]), then platform.app_listings, then platform.mobile_apps. The audit column target_app_id and the widened operator_events checks stay: operator events are append-only and old code accepts the wider values. Re-creating operator_events_action, operator_events_ticket and operator_events_target_community without the three app actions undoes the check change, and only after no row holds them.
