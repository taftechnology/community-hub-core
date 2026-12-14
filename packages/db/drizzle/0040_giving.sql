CREATE TABLE "app"."donations" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"frequency" text NOT NULL,
	"recurring_id" uuid,
	"splits" jsonb,
	"anonymous" boolean DEFAULT false NOT NULL,
	"donor_name" "bytea",
	"donor_email" "bytea",
	"donor_email_bidx" "bytea",
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	CONSTRAINT "donations_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "donations_payment_unique" UNIQUE("org_id","payment_id"),
	CONSTRAINT "donations_frequency" CHECK ("app"."donations"."frequency" in ('once', 'week', 'month', 'year')),
	CONSTRAINT "donations_recurring_frequency" CHECK ("app"."donations"."frequency" <> 'once' or "app"."donations"."recurring_id" is null),
	CONSTRAINT "donations_email_pair" CHECK (("donor_email" is null) = ("app"."donations"."donor_email_bidx" is null)),
	CONSTRAINT "donations_email_bidx_len" CHECK ("app"."donations"."donor_email_bidx" is null or octet_length("app"."donations"."donor_email_bidx") = 32),
	CONSTRAINT "donations_deleted" CHECK (("app"."donations"."deleted_at" is null) = ("app"."donations"."deleted_by" is null))
);
--> statement-breakpoint
ALTER TABLE "app"."donations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "platform"."giving_accounts" (
	"provider_account_id" text PRIMARY KEY NOT NULL,
	"community_id" uuid NOT NULL,
	"stripe_emails_off_confirmed_at" timestamp with time zone,
	"stripe_emails_off_confirmed_by" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "giving_accounts_community_unique" UNIQUE("community_id"),
	CONSTRAINT "giving_accounts_account_id" CHECK ("platform"."giving_accounts"."provider_account_id" ~ '^[A-Za-z0-9_]{1,64}$'),
	CONSTRAINT "giving_accounts_stripe_emails_pair" CHECK (("platform"."giving_accounts"."stripe_emails_off_confirmed_at" is null) = ("platform"."giving_accounts"."stripe_emails_off_confirmed_by" is null))
);
--> statement-breakpoint
CREATE TABLE "app"."giving_campaigns" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"slug" text NOT NULL,
	"status" text NOT NULL,
	"goal_cents" integer,
	"start_date" date,
	"end_date" date,
	"preset_amounts_cents" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"allow_recurring" boolean DEFAULT false NOT NULL,
	"show_goal" boolean DEFAULT false NOT NULL,
	"show_raised" boolean DEFAULT false NOT NULL,
	"splits" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"author_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "giving_campaigns_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "giving_campaigns_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "giving_campaigns_title_len" CHECK (char_length("app"."giving_campaigns"."title") between 1 and 120),
	CONSTRAINT "giving_campaigns_title_no_personal_data" CHECK ("app"."giving_campaigns"."title" !~ '@' and "app"."giving_campaigns"."title" !~ '://' and "app"."giving_campaigns"."title" !~ '[0-9]{7}'),
	CONSTRAINT "giving_campaigns_description_len" CHECK (char_length("app"."giving_campaigns"."description") between 1 and 10000),
	CONSTRAINT "giving_campaigns_slug_format" CHECK ("app"."giving_campaigns"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length("app"."giving_campaigns"."slug") <= 120),
	CONSTRAINT "giving_campaigns_status" CHECK ("app"."giving_campaigns"."status" in ('active', 'inactive')),
	CONSTRAINT "giving_campaigns_goal" CHECK ("app"."giving_campaigns"."goal_cents" is null or "app"."giving_campaigns"."goal_cents" between 100 and 1000000000),
	CONSTRAINT "giving_campaigns_dates" CHECK ("app"."giving_campaigns"."start_date" is null or "app"."giving_campaigns"."end_date" is null or "app"."giving_campaigns"."end_date" >= "app"."giving_campaigns"."start_date"),
	CONSTRAINT "giving_campaigns_presets" CHECK (cardinality("app"."giving_campaigns"."preset_amounts_cents") <= 8 and 100 <= all("app"."giving_campaigns"."preset_amounts_cents") and 10000000 >= all("app"."giving_campaigns"."preset_amounts_cents")),
	CONSTRAINT "giving_campaigns_splits" CHECK (jsonb_typeof("app"."giving_campaigns"."splits") = 'array' and jsonb_array_length("app"."giving_campaigns"."splits") <= 8)
);
--> statement-breakpoint
ALTER TABLE "app"."giving_campaigns" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "platform"."giving_receipt_default" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"wording" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" uuid NOT NULL,
	CONSTRAINT "giving_receipt_default_singleton" CHECK ("platform"."giving_receipt_default"."singleton"),
	CONSTRAINT "giving_receipt_default_wording_len" CHECK (char_length("platform"."giving_receipt_default"."wording") between 1 and 2000)
);
--> statement-breakpoint
CREATE TABLE "app"."giving_receipts" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"number" text NOT NULL,
	"status" text NOT NULL,
	"sent_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "giving_receipts_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "giving_receipts_payment_unique" UNIQUE("org_id","payment_id"),
	CONSTRAINT "giving_receipts_number_unique" UNIQUE("community_id","number"),
	CONSTRAINT "giving_receipts_number_len" CHECK (char_length("app"."giving_receipts"."number") between 1 and 40),
	CONSTRAINT "giving_receipts_status" CHECK ("app"."giving_receipts"."status" in ('pending', 'sent', 'failed')),
	CONSTRAINT "giving_receipts_sent_at" CHECK (("app"."giving_receipts"."status" = 'sent') = ("app"."giving_receipts"."sent_at" is not null)),
	CONSTRAINT "giving_receipts_attempts" CHECK ("app"."giving_receipts"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."giving_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."giving_recurring" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"provider_subscription_id" text,
	"interval" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" text NOT NULL,
	"next_payment_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "giving_recurring_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "giving_recurring_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "giving_recurring_interval" CHECK ("app"."giving_recurring"."interval" in ('week', 'month', 'year')),
	CONSTRAINT "giving_recurring_amount" CHECK ("app"."giving_recurring"."amount_cents" between 100 and 10000000),
	CONSTRAINT "giving_recurring_status" CHECK ("app"."giving_recurring"."status" in ('pending', 'active', 'past_due', 'cancelled')),
	CONSTRAINT "giving_recurring_cancelled_at" CHECK (("app"."giving_recurring"."status" = 'cancelled') = ("app"."giving_recurring"."cancelled_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."giving_recurring" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."giving_settings" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"provider_account_id" text,
	"account_status" text DEFAULT 'not_set_up' NOT NULL,
	"requirements_due" integer DEFAULT 0 NOT NULL,
	"status_checked_at" timestamp with time zone,
	"legal_name" text,
	"abn" text,
	"is_dgr" boolean DEFAULT false NOT NULL,
	"receipt_prefix" text DEFAULT 'R' NOT NULL,
	"receipt_next_number" integer DEFAULT 1 NOT NULL,
	"wording" text,
	"use_default_wording" boolean DEFAULT true NOT NULL,
	CONSTRAINT "giving_settings_org_id_community_id_pk" PRIMARY KEY("org_id","community_id"),
	CONSTRAINT "giving_settings_account_status" CHECK ("app"."giving_settings"."account_status" in ('not_set_up', 'in_progress', 'ready', 'restricted')),
	CONSTRAINT "giving_settings_requirements_due" CHECK ("app"."giving_settings"."requirements_due" >= 0),
	CONSTRAINT "giving_settings_legal_name_len" CHECK ("app"."giving_settings"."legal_name" is null or char_length("app"."giving_settings"."legal_name") between 1 and 120),
	CONSTRAINT "giving_settings_abn" CHECK ("app"."giving_settings"."abn" is null or "app"."giving_settings"."abn" ~ '^[0-9]{11}$'),
	CONSTRAINT "giving_settings_dgr_needs_abn" CHECK (not "app"."giving_settings"."is_dgr" or "app"."giving_settings"."abn" is not null),
	CONSTRAINT "giving_settings_receipt_prefix" CHECK ("app"."giving_settings"."receipt_prefix" ~ '^[A-Za-z0-9]{1,10}$'),
	CONSTRAINT "giving_settings_receipt_next_number" CHECK ("app"."giving_settings"."receipt_next_number" >= 1),
	CONSTRAINT "giving_settings_wording_len" CHECK ("app"."giving_settings"."wording" is null or char_length("app"."giving_settings"."wording") between 1 and 2000),
	CONSTRAINT "giving_settings_wording_chosen" CHECK ("app"."giving_settings"."use_default_wording" or "app"."giving_settings"."wording" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."giving_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."payment_events" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"payment_id" uuid,
	"provider_event_id" text NOT NULL,
	"type" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "payment_events_org_id_provider_event_id_pk" PRIMARY KEY("org_id","provider_event_id"),
	CONSTRAINT "payment_events_provider_event_id_len" CHECK (char_length("app"."payment_events"."provider_event_id") between 1 and 255),
	CONSTRAINT "payment_events_type_len" CHECK (char_length("app"."payment_events"."type") between 1 and 100)
);
--> statement-breakpoint
ALTER TABLE "app"."payment_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."payment_refunds" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" text NOT NULL,
	"provider_refund_id" text,
	"requested_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "payment_refunds_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "payment_refunds_amount" CHECK ("app"."payment_refunds"."amount_cents" between 1 and 10000000),
	CONSTRAINT "payment_refunds_status" CHECK ("app"."payment_refunds"."status" in ('pending', 'done', 'failed')),
	CONSTRAINT "payment_refunds_done" CHECK ("app"."payment_refunds"."status" <> 'done' or "app"."payment_refunds"."provider_refund_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."payment_refunds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."payments" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"reference" text NOT NULL,
	"purpose" text NOT NULL,
	"purpose_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	"currency" text DEFAULT 'aud' NOT NULL,
	"provider" text DEFAULT 'givingjar' NOT NULL,
	"provider_account_id" text NOT NULL,
	"checkout_session_id" text,
	"payment_intent_id" text,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	"refunded_cents" integer DEFAULT 0 NOT NULL,
	"review_reason" text,
	CONSTRAINT "payments_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "payments_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "payments_reference_unique" UNIQUE("org_id","reference"),
	CONSTRAINT "payments_reference_len" CHECK (char_length("app"."payments"."reference") between 8 and 64),
	CONSTRAINT "payments_purpose" CHECK ("app"."payments"."purpose" = 'donation'),
	CONSTRAINT "payments_amount" CHECK ("app"."payments"."amount_cents" between 100 and 10000000),
	CONSTRAINT "payments_currency" CHECK ("app"."payments"."currency" = 'aud'),
	CONSTRAINT "payments_provider" CHECK ("app"."payments"."provider" = 'givingjar'),
	CONSTRAINT "payments_status" CHECK ("app"."payments"."status" in ('pending', 'paid', 'failed', 'expired', 'review', 'disputed', 'dispute_lost')),
	CONSTRAINT "payments_refunded" CHECK ("app"."payments"."refunded_cents" >= 0 and "app"."payments"."refunded_cents" <= "app"."payments"."amount_cents"),
	CONSTRAINT "payments_review_reason" CHECK (("app"."payments"."status" = 'review') = ("app"."payments"."review_reason" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."donations" ADD CONSTRAINT "donations_campaign_fk" FOREIGN KEY ("org_id","community_id","campaign_id") REFERENCES "app"."giving_campaigns"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."donations" ADD CONSTRAINT "donations_payment_fk" FOREIGN KEY ("org_id","community_id","payment_id") REFERENCES "app"."payments"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."donations" ADD CONSTRAINT "donations_recurring_fk" FOREIGN KEY ("org_id","community_id","recurring_id") REFERENCES "app"."giving_recurring"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."giving_accounts" ADD CONSTRAINT "giving_accounts_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "platform"."communities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."giving_receipts" ADD CONSTRAINT "giving_receipts_payment_fk" FOREIGN KEY ("org_id","community_id","payment_id") REFERENCES "app"."payments"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."giving_recurring" ADD CONSTRAINT "giving_recurring_campaign_fk" FOREIGN KEY ("org_id","community_id","campaign_id") REFERENCES "app"."giving_campaigns"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."payment_events" ADD CONSTRAINT "payment_events_payment_fk" FOREIGN KEY ("org_id","community_id","payment_id") REFERENCES "app"."payments"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."payment_refunds" ADD CONSTRAINT "payment_refunds_payment_fk" FOREIGN KEY ("org_id","community_id","payment_id") REFERENCES "app"."payments"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "donations_campaign_idx" ON "app"."donations" USING btree ("org_id","community_id","campaign_id");--> statement-breakpoint
CREATE INDEX "donations_email_idx" ON "app"."donations" USING btree ("org_id","community_id","donor_email_bidx") WHERE "app"."donations"."donor_email_bidx" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "giving_campaigns_slug_unique" ON "app"."giving_campaigns" USING btree ("org_id","community_id","slug") WHERE "app"."giving_campaigns"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "giving_campaigns_list_idx" ON "app"."giving_campaigns" USING btree ("org_id","community_id","created_at" DESC NULLS FIRST,"id");--> statement-breakpoint
CREATE UNIQUE INDEX "giving_recurring_subscription_unique" ON "app"."giving_recurring" USING btree ("org_id","provider_subscription_id") WHERE "app"."giving_recurring"."provider_subscription_id" is not null;--> statement-breakpoint
CREATE INDEX "giving_recurring_campaign_idx" ON "app"."giving_recurring" USING btree ("org_id","community_id","campaign_id","status");--> statement-breakpoint
CREATE INDEX "payment_events_payment_idx" ON "app"."payment_events" USING btree ("org_id","community_id","payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_refunds_one_pending" ON "app"."payment_refunds" USING btree ("org_id","payment_id") WHERE "app"."payment_refunds"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "payment_refunds_payment_idx" ON "app"."payment_refunds" USING btree ("org_id","community_id","payment_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_payment_intent_unique" ON "app"."payments" USING btree ("org_id","payment_intent_id") WHERE "app"."payments"."payment_intent_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payments_checkout_session_unique" ON "app"."payments" USING btree ("org_id","community_id","checkout_session_id") WHERE "app"."payments"."checkout_session_id" is not null;--> statement-breakpoint
CREATE INDEX "payments_list_idx" ON "app"."payments" USING btree ("org_id","community_id","created_at" DESC NULLS FIRST,"id");--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings'));--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."donations" AS PERMISSIVE FOR ALL TO public USING ("app"."donations"."org_id" = current_setting('app.org_id')::uuid and "app"."donations"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."donations"."org_id" = current_setting('app.org_id')::uuid and "app"."donations"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."giving_campaigns" AS PERMISSIVE FOR ALL TO public USING ("app"."giving_campaigns"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_campaigns"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."giving_campaigns"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_campaigns"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."giving_receipts" AS PERMISSIVE FOR ALL TO public USING ("app"."giving_receipts"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_receipts"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."giving_receipts"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_receipts"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."giving_recurring" AS PERMISSIVE FOR ALL TO public USING ("app"."giving_recurring"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_recurring"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."giving_recurring"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_recurring"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."giving_settings" AS PERMISSIVE FOR ALL TO public USING ("app"."giving_settings"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_settings"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."giving_settings"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_settings"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."payment_events" AS PERMISSIVE FOR ALL TO public USING ("app"."payment_events"."org_id" = current_setting('app.org_id')::uuid and "app"."payment_events"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."payment_events"."org_id" = current_setting('app.org_id')::uuid and "app"."payment_events"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."payment_refunds" AS PERMISSIVE FOR ALL TO public USING ("app"."payment_refunds"."org_id" = current_setting('app.org_id')::uuid and "app"."payment_refunds"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."payment_refunds"."org_id" = current_setting('app.org_id')::uuid and "app"."payment_refunds"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."payments" AS PERMISSIVE FOR ALL TO public USING ("app"."payments"."org_id" = current_setting('app.org_id')::uuid and "app"."payments"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."payments"."org_id" = current_setting('app.org_id')::uuid and "app"."payments"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
ALTER TABLE "app"."donations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."giving_campaigns" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."giving_receipts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."giving_recurring" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."giving_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."payment_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."payment_refunds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."payments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- The ledger is append-only for the app role: a payment, a refund, an event, a donation and a receipt are never deleted (a gift is soft-deleted), and an event row is never changed.
REVOKE DELETE ON app.payments FROM app;--> statement-breakpoint
REVOKE DELETE ON app.payment_refunds FROM app;--> statement-breakpoint
REVOKE UPDATE, DELETE ON app.payment_events FROM app;--> statement-breakpoint
REVOKE DELETE ON app.donations FROM app;--> statement-breakpoint
REVOKE DELETE ON app.giving_receipts FROM app;--> statement-breakpoint
-- The two platform tables are written by core/tenancy only: the platform role holds the schema's default privileges and the app role holds none. The account to community mapping and the one default wording row are never deleted.
REVOKE DELETE, TRUNCATE ON platform.giving_accounts FROM platform;--> statement-breakpoint
REVOKE DELETE, TRUNCATE ON platform.giving_receipt_default FROM platform;--> statement-breakpoint
-- Recovery note: expand only. Re-creating custom_role_permissions_permission without the five giving.* permissions undoes the permission change, and only after deleting any custom_role_permissions rows that hold them. The ten tables are new and unused by the code that is deployed before this change: a later migration drops them, only after the code that uses them is gone.
