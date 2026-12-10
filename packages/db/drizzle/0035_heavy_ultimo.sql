CREATE TABLE "identity"."email_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"new_email" "bytea",
	"new_email_bidx" "bytea",
	"code_hash" "bytea" NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "email_changes_attempts" CHECK ("identity"."email_changes"."attempts" >= 0 and "identity"."email_changes"."attempts" <= 5)
);
--> statement-breakpoint
ALTER TABLE "identity"."users" ADD COLUMN "name" "bytea";--> statement-breakpoint
ALTER TABLE "identity"."email_changes" ADD CONSTRAINT "email_changes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "email_changes_live_user" ON "identity"."email_changes" USING btree ("user_id") WHERE "identity"."email_changes"."consumed_at" is null;--> statement-breakpoint
CREATE INDEX "email_changes_user_id_created_at_idx" ON "identity"."email_changes" USING btree ("user_id","created_at");
--> statement-breakpoint
REVOKE DELETE, TRUNCATE ON identity.email_changes FROM identity;
--> statement-breakpoint
REVOKE ALL ON identity.email_changes FROM app, platform, PUBLIC;
