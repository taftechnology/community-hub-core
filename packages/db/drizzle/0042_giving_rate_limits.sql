CREATE TABLE "app"."giving_rate_limits" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"key_hash" "bytea" NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "giving_rate_limits_org_id_community_id_key_hash_window_start_pk" PRIMARY KEY("org_id","community_id","key_hash","window_start"),
	CONSTRAINT "giving_rate_limits_key_hash_len" CHECK (octet_length("app"."giving_rate_limits"."key_hash") = 32),
	CONSTRAINT "giving_rate_limits_count" CHECK ("app"."giving_rate_limits"."count" >= 1)
);
--> statement-breakpoint
ALTER TABLE "app"."giving_rate_limits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."giving_rate_limits" AS PERMISSIVE FOR ALL TO public USING ("app"."giving_rate_limits"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_rate_limits"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."giving_rate_limits"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_rate_limits"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
ALTER TABLE "app"."giving_rate_limits" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Recovery note: expand only. The table is new and unused by the code that is deployed before this change: a later migration drops it, only after the code that uses it is gone. Its rows live two minutes, so dropping it loses nothing.
