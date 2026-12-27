CREATE TABLE "app"."event_pictures" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"role" text NOT NULL,
	"position" integer NOT NULL,
	"file_id" uuid NOT NULL,
	"alt" text,
	"public_object_key" text,
	"no_children_confirmed_at" timestamp with time zone,
	"no_children_confirmed_by_user_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "event_pictures_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "event_pictures_file_id_unique" UNIQUE("file_id"),
	CONSTRAINT "event_pictures_role" CHECK ("app"."event_pictures"."role" in ('banner', 'gallery')),
	CONSTRAINT "event_pictures_position" CHECK ("app"."event_pictures"."position" between 0 and 11),
	CONSTRAINT "event_pictures_alt_len" CHECK ("app"."event_pictures"."alt" is null or char_length("app"."event_pictures"."alt") between 1 and 200),
	CONSTRAINT "event_pictures_confirmation_pair" CHECK (("app"."event_pictures"."no_children_confirmed_at" is null) = ("app"."event_pictures"."no_children_confirmed_by_user_id" is null)),
	CONSTRAINT "event_pictures_public_needs_confirmation" CHECK ("app"."event_pictures"."public_object_key" is null or "app"."event_pictures"."no_children_confirmed_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."event_pictures" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."event_pictures" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose_content_type";--> statement-breakpoint
-- Validating these keys reads the referenced tables, whose policies cast the tenant settings to uuid. The new table is empty, so a nil scope for these statements lets the checks run (precedent: 0061).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);--> statement-breakpoint
ALTER TABLE "app"."event_pictures" ADD CONSTRAINT "event_pictures_event_fk" FOREIGN KEY ("org_id","community_id","event_id") REFERENCES "app"."events"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."event_pictures" ADD CONSTRAINT "event_pictures_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);--> statement-breakpoint
CREATE UNIQUE INDEX "event_pictures_one_banner" ON "app"."event_pictures" USING btree ("org_id","event_id") WHERE "app"."event_pictures"."role" = 'banner';--> statement-breakpoint
CREATE INDEX "event_pictures_event_idx" ON "app"."event_pictures" USING btree ("org_id","community_id","event_id");--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo', 'mobile_home_picture', 'event_picture', 'certificate_pdf', 'form_attachment'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" in ('bulletin_pdf', 'certificate_pdf') and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" in ('community_logo', 'mobile_home_picture') and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')) or ("app"."files"."purpose" = 'event_picture' and "app"."files"."content_type" = 'image/jpeg') or ("app"."files"."purpose" = 'form_attachment' and "app"."files"."content_type" in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv')));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."event_pictures" AS PERMISSIVE FOR ALL TO public USING ("app"."event_pictures"."org_id" = current_setting('app.org_id')::uuid and "app"."event_pictures"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."event_pictures"."org_id" = current_setting('app.org_id')::uuid and "app"."event_pictures"."community_id" = current_setting('app.community_id')::uuid);
-- Recovery note: expand only. The table is new and unused by the code deployed before this change. Deploy the previous build: it ignores the table and the widened checks. Before that, move every event with a picture to drafts, which removes the public copies. Re-creating files_purpose and files_purpose_content_type without event_picture undoes the file change, and only after deleting every files row that uses it. A later migration drops the table only after its rows are deleted and their files released.
