CREATE TABLE "app"."support_request_messages" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"author_kind" text NOT NULL,
	"author_user_id" uuid NOT NULL,
	"body" "bytea" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "support_request_messages_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "support_request_messages_author_kind" CHECK ("app"."support_request_messages"."author_kind" = 'staff'),
	CONSTRAINT "support_request_messages_body_len" CHECK (octet_length("body") <= 20100)
);
--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."support_requests" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"reference" text NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"category" text NOT NULL,
	"status" text NOT NULL,
	"subject" "bytea" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "support_requests_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "support_requests_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "support_requests_reference_unique" UNIQUE("org_id","reference"),
	CONSTRAINT "support_requests_reference_format" CHECK ("app"."support_requests"."reference" ~ '^SR-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$'),
	CONSTRAINT "support_requests_category" CHECK ("app"."support_requests"."category" in ('question', 'problem', 'access', 'billing', 'other')),
	CONSTRAINT "support_requests_status" CHECK ("app"."support_requests"."status" in ('open', 'closed')),
	CONSTRAINT "support_requests_closed_at" CHECK (("app"."support_requests"."status" = 'closed') = ("app"."support_requests"."closed_at" is not null)),
	CONSTRAINT "support_requests_subject_len" CHECK (octet_length("subject") <= 700)
);
--> statement-breakpoint
ALTER TABLE "app"."support_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" ADD CONSTRAINT "support_request_messages_request_fk" FOREIGN KEY ("org_id","community_id","request_id") REFERENCES "app"."support_requests"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_request_messages_thread_idx" ON "app"."support_request_messages" USING btree ("org_id","community_id","request_id","created_at","id");--> statement-breakpoint
CREATE INDEX "support_request_messages_author_idx" ON "app"."support_request_messages" USING btree ("org_id","community_id","author_user_id","created_at");--> statement-breakpoint
CREATE INDEX "support_requests_sender_idx" ON "app"."support_requests" USING btree ("org_id","community_id","created_by_user_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."support_request_messages" AS PERMISSIVE FOR ALL TO public USING ("app"."support_request_messages"."org_id" = current_setting('app.org_id')::uuid and "app"."support_request_messages"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."support_request_messages"."org_id" = current_setting('app.org_id')::uuid and "app"."support_request_messages"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."support_requests" AS PERMISSIVE FOR ALL TO public USING ("app"."support_requests"."org_id" = current_setting('app.org_id')::uuid and "app"."support_requests"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."support_requests"."org_id" = current_setting('app.org_id')::uuid and "app"."support_requests"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
ALTER TABLE "app"."support_requests" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Recovery note: this migration only adds two new tables, their indexes and grants, and nothing else reads them yet. To undo it, drop app.support_request_messages and then app.support_requests; no other object depends on them.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.support_requests FROM app;--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.support_request_messages FROM app;--> statement-breakpoint
GRANT SELECT, INSERT ON app.support_requests TO app;--> statement-breakpoint
GRANT SELECT, INSERT ON app.support_request_messages TO app;--> statement-breakpoint
GRANT UPDATE (status, updated_at, closed_at) ON app.support_requests TO app;
