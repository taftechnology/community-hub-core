CREATE TABLE "app"."notices" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"title" text NOT NULL,
	"body_html" text NOT NULL,
	"link" text,
	"category" text NOT NULL,
	"priority" text NOT NULL,
	"publish_date" date NOT NULL,
	"expiry_date" date,
	"is_active" boolean NOT NULL,
	"approval_status" text NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"reject_reason" text,
	"pinned_at" timestamp with time zone,
	"author_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"views" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "notices_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "notices_title_len" CHECK (char_length("app"."notices"."title") between 1 and 30),
	CONSTRAINT "notices_body_html_len" CHECK (char_length("app"."notices"."body_html") between 1 and 20000),
	CONSTRAINT "notices_link_https" CHECK ("app"."notices"."link" is null or "app"."notices"."link" like 'https://%'),
	CONSTRAINT "notices_link_len" CHECK ("app"."notices"."link" is null or char_length("app"."notices"."link") <= 2048),
	CONSTRAINT "notices_category" CHECK ("app"."notices"."category" in ('announcement', 'ministry', 'facility', 'event', 'general', 'emergency')),
	CONSTRAINT "notices_priority" CHECK ("app"."notices"."priority" in ('high', 'medium', 'low')),
	CONSTRAINT "notices_approval_status" CHECK ("app"."notices"."approval_status" in ('pending', 'approved', 'rejected')),
	CONSTRAINT "notices_expiry_after_publish" CHECK ("app"."notices"."expiry_date" is null or "app"."notices"."expiry_date" >= "app"."notices"."publish_date"),
	CONSTRAINT "notices_approved_by" CHECK (("app"."notices"."approval_status" = 'approved') = ("app"."notices"."approved_by" is not null)),
	CONSTRAINT "notices_approved_stamp" CHECK (("app"."notices"."approved_by" is null) = ("app"."notices"."approved_at" is null)),
	CONSTRAINT "notices_reject_reason" CHECK ("app"."notices"."reject_reason" is null or "app"."notices"."approval_status" = 'rejected'),
	CONSTRAINT "notices_reject_reason_len" CHECK ("app"."notices"."reject_reason" is null or char_length("app"."notices"."reject_reason") between 1 and 500),
	CONSTRAINT "notices_views" CHECK ("app"."notices"."views" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."notices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
CREATE INDEX "notices_list_idx" ON "app"."notices" USING btree ("org_id","community_id","publish_date" DESC NULLS FIRST,"id");--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve'));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."notices" AS PERMISSIVE FOR ALL TO public USING ("app"."notices"."org_id" = current_setting('app.org_id')::uuid and "app"."notices"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."notices"."org_id" = current_setting('app.org_id')::uuid and "app"."notices"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
ALTER TABLE "app"."notices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Recovery note: expand only. Re-creating custom_role_permissions_permission without 'notices.manage' and 'notices.approve' undoes the permission change, and only after deleting any custom_role_permissions rows that hold them. The notices table is new and unused by the code that is deployed before this change: a later migration drops it, only after the code that uses it is gone.
