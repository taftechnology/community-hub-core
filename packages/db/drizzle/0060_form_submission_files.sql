CREATE TABLE "app"."form_submission_files" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"form_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"field_key" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"submission_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone,
	CONSTRAINT "form_submission_files_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "form_submission_files_file_unique" UNIQUE("org_id","file_id"),
	CONSTRAINT "form_submission_files_claimed" CHECK ("app"."form_submission_files"."submission_id" is null or "app"."form_submission_files"."claimed_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."form_submission_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."form_submission_files" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_content_type";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose_content_type";--> statement-breakpoint
ALTER TABLE "app"."files" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
-- Validating these keys reads the referenced tables, whose policies cast the tenant settings to uuid. The new table is empty, so a nil scope for these statements lets the checks run (precedent: 0049, 0051, 0056).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);--> statement-breakpoint
ALTER TABLE "app"."form_submission_files" ADD CONSTRAINT "form_submission_files_form_fk" FOREIGN KEY ("org_id","community_id","form_id") REFERENCES "app"."forms"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."form_submission_files" ADD CONSTRAINT "form_submission_files_version_fk" FOREIGN KEY ("org_id","community_id","version_id") REFERENCES "app"."form_versions"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."form_submission_files" ADD CONSTRAINT "form_submission_files_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Hand edit: the set null names only submission_id. A plain SET NULL would also try to null org_id,
-- which is part of the primary key and not null (spec, Data; catalogue test on confdelsetcols).
ALTER TABLE "app"."form_submission_files" ADD CONSTRAINT "form_submission_files_submission_fk" FOREIGN KEY ("org_id","community_id","submission_id") REFERENCES "app"."form_submissions"("org_id","community_id","id") ON DELETE set null ("submission_id") ON UPDATE no action;--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);--> statement-breakpoint
CREATE UNIQUE INDEX "form_submission_files_one_per_field" ON "app"."form_submission_files" USING btree ("org_id","submission_id","field_key") WHERE "app"."form_submission_files"."submission_id" is not null;--> statement-breakpoint
CREATE INDEX "form_submission_files_submission_idx" ON "app"."form_submission_files" USING btree ("org_id","community_id","submission_id");--> statement-breakpoint
CREATE INDEX "form_submission_files_unclaimed_idx" ON "app"."form_submission_files" USING btree ("org_id","community_id","created_at") WHERE "app"."form_submission_files"."submission_id" is null;--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_created_by" CHECK ("app"."files"."created_by" is not null or "app"."files"."purpose" = 'form_attachment');--> statement-breakpoint
-- Re-created from the files CHECKs on main at 0056 (certificate_pdf), with form_attachment and the seven new types (spec, Data).
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo', 'mobile_home_picture', 'certificate_pdf', 'form_attachment'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_content_type" CHECK ("app"."files"."content_type" in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" in ('bulletin_pdf', 'certificate_pdf') and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" in ('community_logo', 'mobile_home_picture') and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')) or ("app"."files"."purpose" = 'form_attachment' and "app"."files"."content_type" in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv')));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."form_submission_files" AS PERMISSIVE FOR ALL TO public USING ("app"."form_submission_files"."org_id" = current_setting('app.org_id')::uuid and "app"."form_submission_files"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."form_submission_files"."org_id" = current_setting('app.org_id')::uuid and "app"."form_submission_files"."community_id" = current_setting('app.community_id')::uuid);
-- Recovery note: expand only. The table is new and unused by the code deployed before this change. Deploy the previous build: it ignores the table, the new files columns and the widened checks. A later migration drops the table only after its rows are deleted and their files released (releaseFiles, or the objects removed by hand). NOT NULL on files.created_by cannot be restored while visitor uploads exist (purpose form_attachment, created_by null); that is a later contract step after those rows are deleted. Re-creating files_purpose, files_content_type and files_purpose_content_type without form_attachment and the seven new types undoes the file change, and only after deleting every files row that uses them.
