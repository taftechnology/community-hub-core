CREATE TABLE "app"."bulletins" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"body_html" text,
	"file_id" uuid,
	"status" text NOT NULL,
	"publish_date" date NOT NULL,
	"publish_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"public_object_key" text,
	"views" integer DEFAULT 0 NOT NULL,
	"downloads" integer DEFAULT 0 NOT NULL,
	"author_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "bulletins_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "bulletins_file_id_unique" UNIQUE("file_id"),
	CONSTRAINT "bulletins_title_len" CHECK (char_length("app"."bulletins"."title") between 1 and 255),
	CONSTRAINT "bulletins_kind" CHECK ("app"."bulletins"."kind" in ('pdf', 'text')),
	CONSTRAINT "bulletins_status" CHECK ("app"."bulletins"."status" in ('draft', 'scheduled', 'published', 'archived')),
	CONSTRAINT "bulletins_views" CHECK ("app"."bulletins"."views" >= 0),
	CONSTRAINT "bulletins_downloads" CHECK ("app"."bulletins"."downloads" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."bulletins" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."files" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"status" text NOT NULL,
	"etag" text,
	"object_key" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "files_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "files_org_id_community_id_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf')),
	CONSTRAINT "files_content_type" CHECK ("app"."files"."content_type" in ('application/pdf')),
	CONSTRAINT "files_size_bytes" CHECK ("app"."files"."size_bytes" between 1 and 52428800),
	CONSTRAINT "files_status" CHECK ("app"."files"."status" in ('pending', 'checked', 'ready', 'discarded'))
);
--> statement-breakpoint
ALTER TABLE "app"."files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."public_file_removals" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"object_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"not_before" timestamp with time zone,
	CONSTRAINT "public_file_removals_community_id_object_key_pk" PRIMARY KEY("community_id","object_key")
);
--> statement-breakpoint
ALTER TABLE "app"."public_file_removals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."bulletins" ADD CONSTRAINT "bulletins_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage'));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."bulletins" AS PERMISSIVE FOR ALL TO public USING ("app"."bulletins"."org_id" = current_setting('app.org_id')::uuid and "app"."bulletins"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."bulletins"."org_id" = current_setting('app.org_id')::uuid and "app"."bulletins"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."files" AS PERMISSIVE FOR ALL TO public USING ("app"."files"."org_id" = current_setting('app.org_id')::uuid and "app"."files"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."files"."org_id" = current_setting('app.org_id')::uuid and "app"."files"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."public_file_removals" AS PERMISSIVE FOR ALL TO public USING ("app"."public_file_removals"."org_id" = current_setting('app.org_id')::uuid and "app"."public_file_removals"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."public_file_removals"."org_id" = current_setting('app.org_id')::uuid and "app"."public_file_removals"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
ALTER TABLE "app"."bulletins" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."files" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."public_file_removals" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Recovery note: expand only. Re-creating custom_role_permissions_permission without 'bulletins.manage' undoes the permission change. The three tables are new: a later migration drops bulletins, then files, then public_file_removals, only after the code that uses them is gone.
