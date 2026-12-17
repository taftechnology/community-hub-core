CREATE TABLE "app"."mobile_home" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"logo_file_id" uuid,
	"logo_public_key" text,
	"welcome_show" boolean DEFAULT true NOT NULL,
	"welcome_style" text DEFAULT 'text' NOT NULL,
	"welcome_title" text,
	"welcome_description" text,
	"welcome_show_tag" boolean DEFAULT true NOT NULL,
	"welcome_picture_file_id" uuid,
	"welcome_picture_public_key" text,
	"tiles" jsonb NOT NULL,
	"navigation" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by_user_id" uuid NOT NULL,
	CONSTRAINT "mobile_home_org_id_community_id_pk" PRIMARY KEY("org_id","community_id"),
	CONSTRAINT "mobile_home_welcome_style" CHECK ("app"."mobile_home"."welcome_style" in ('text', 'picture')),
	CONSTRAINT "mobile_home_welcome_title_len" CHECK ("app"."mobile_home"."welcome_title" is null or char_length("app"."mobile_home"."welcome_title") <= 80),
	CONSTRAINT "mobile_home_welcome_description_len" CHECK ("app"."mobile_home"."welcome_description" is null or char_length("app"."mobile_home"."welcome_description") <= 300),
	CONSTRAINT "mobile_home_tiles_array" CHECK (jsonb_typeof("app"."mobile_home"."tiles") = 'array' and jsonb_array_length("app"."mobile_home"."tiles") <= 40),
	CONSTRAINT "mobile_home_navigation_array" CHECK (jsonb_typeof("app"."mobile_home"."navigation") = 'array' and jsonb_array_length("app"."mobile_home"."navigation") <= 6),
	CONSTRAINT "mobile_home_version" CHECK ("app"."mobile_home"."version" >= 1),
	CONSTRAINT "mobile_home_logo_pair" CHECK ("app"."mobile_home"."logo_public_key" is null or "app"."mobile_home"."logo_file_id" is not null),
	CONSTRAINT "mobile_home_welcome_picture_pair" CHECK ("app"."mobile_home"."welcome_picture_public_key" is null or "app"."mobile_home"."welcome_picture_file_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."mobile_home" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."mobile_home_posts" (
	"id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"picture_file_id" uuid,
	"picture_public_key" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	CONSTRAINT "mobile_home_posts_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "mobile_home_posts_title_len" CHECK (char_length("app"."mobile_home_posts"."title") between 1 and 120),
	CONSTRAINT "mobile_home_posts_text_len" CHECK (char_length("app"."mobile_home_posts"."text") between 1 and 5000),
	CONSTRAINT "mobile_home_posts_picture_pair" CHECK ("app"."mobile_home_posts"."picture_public_key" is null or "app"."mobile_home_posts"."picture_file_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."mobile_home_posts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose_content_type";--> statement-breakpoint
-- Validating a key reads app.files, whose policy casts the tenant settings to uuid. Both new tables are empty, so a nil scope for these statements lets the checks run.
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);--> statement-breakpoint
ALTER TABLE "app"."mobile_home" ADD CONSTRAINT "mobile_home_logo_file_fk" FOREIGN KEY ("org_id","community_id","logo_file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."mobile_home" ADD CONSTRAINT "mobile_home_welcome_picture_file_fk" FOREIGN KEY ("org_id","community_id","welcome_picture_file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."mobile_home_posts" ADD CONSTRAINT "mobile_home_posts_picture_file_fk" FOREIGN KEY ("org_id","community_id","picture_file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);--> statement-breakpoint
CREATE INDEX "mobile_home_posts_newest_idx" ON "app"."mobile_home_posts" USING btree ("community_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo', 'mobile_home_picture'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" = 'bulletin_pdf' and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" in ('community_logo', 'mobile_home_picture') and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."mobile_home" AS PERMISSIVE FOR ALL TO public USING ("app"."mobile_home"."org_id" = current_setting('app.org_id')::uuid and "app"."mobile_home"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."mobile_home"."org_id" = current_setting('app.org_id')::uuid and "app"."mobile_home"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."mobile_home_posts" AS PERMISSIVE FOR ALL TO public USING ("app"."mobile_home_posts"."org_id" = current_setting('app.org_id')::uuid and "app"."mobile_home_posts"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."mobile_home_posts"."org_id" = current_setting('app.org_id')::uuid and "app"."mobile_home_posts"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
ALTER TABLE "app"."mobile_home" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."mobile_home_posts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Recovery note: expand only. The two tables are new and unused by the code deployed before this change; a later migration drops them once the code that uses them is gone and their rows are deleted. Re-creating files_purpose and files_purpose_content_type without 'mobile_home_picture' undoes the file change, and only after deleting any files rows that use that purpose.
