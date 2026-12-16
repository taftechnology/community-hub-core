CREATE TABLE "platform"."price_move_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"plan_key" text NOT NULL,
	"to_stripe_price_id" text NOT NULL,
	"ticket_reference" text NOT NULL,
	"created_by" uuid NOT NULL,
	"driven_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "price_move_runs_plan_key" CHECK ("platform"."price_move_runs"."plan_key" in ('starter', 'growth')),
	CONSTRAINT "price_move_runs_ticket" CHECK ("platform"."price_move_runs"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$')
);
--> statement-breakpoint
CREATE TABLE "platform"."price_moves" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organisation_id" uuid NOT NULL,
	"run_id" uuid,
	"plan_key" text NOT NULL,
	"from_stripe_price_id" text NOT NULL,
	"to_stripe_price_id" text NOT NULL,
	"from_amount_minor" integer NOT NULL,
	"to_amount_minor" integer NOT NULL,
	"quantity" integer NOT NULL,
	"state" text NOT NULL,
	"send_claimed_at" timestamp with time zone,
	"failure_code" text,
	"notice_sent_at" timestamp with time zone,
	"notice_recipients" integer,
	"starts_on" date,
	"stripe_schedule_id" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "price_moves_organisation_target_unique" UNIQUE("organisation_id","to_stripe_price_id"),
	CONSTRAINT "price_moves_plan_key" CHECK ("platform"."price_moves"."plan_key" in ('starter', 'growth')),
	CONSTRAINT "price_moves_state" CHECK ("platform"."price_moves"."state" in ('queued', 'noticing', 'noticed', 'scheduled', 'applied', 'cancelled', 'failed')),
	CONSTRAINT "price_moves_amounts" CHECK ("platform"."price_moves"."from_amount_minor" > 0 and "platform"."price_moves"."to_amount_minor" > 0 and "platform"."price_moves"."quantity" >= 1),
	CONSTRAINT "price_moves_notice_pair" CHECK (("platform"."price_moves"."notice_sent_at" is null) = ("platform"."price_moves"."notice_recipients" is null)),
	CONSTRAINT "price_moves_notice_days" CHECK ("platform"."price_moves"."starts_on" is null or "platform"."price_moves"."notice_sent_at" is null or "platform"."price_moves"."starts_on" >= (("platform"."price_moves"."notice_sent_at" at time zone 'Australia/Sydney')::date + 30))
);
--> statement-breakpoint
CREATE TABLE "platform"."special_prices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organisation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"percent_off" integer,
	"amount_minor" integer,
	"plan_key" text NOT NULL,
	"duration" text NOT NULL,
	"duration_months" integer,
	"starts" text NOT NULL,
	"starts_on" date,
	"reason" text NOT NULL,
	"invoice_label" varchar(40) NOT NULL,
	"state" text NOT NULL,
	"failure_code" text,
	"ends_on" date,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"set_notice_sent_at" timestamp with time zone,
	"set_notice_recipients" integer,
	"end_notice_sent_at" timestamp with time zone,
	"end_notice_recipients" integer,
	"end_send_claimed_at" timestamp with time zone,
	"stripe_coupon_id" text,
	"stripe_price_id" text,
	"stripe_schedule_id" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "special_prices_kind" CHECK ("platform"."special_prices"."kind" in ('percent_off', 'amount_off', 'custom_price')),
	CONSTRAINT "special_prices_plan_key" CHECK ("platform"."special_prices"."plan_key" in ('starter', 'growth')),
	CONSTRAINT "special_prices_duration" CHECK ("platform"."special_prices"."duration" in ('once', 'months', 'forever')),
	CONSTRAINT "special_prices_starts" CHECK ("platform"."special_prices"."starts" in ('next_invoice', 'on_date')),
	CONSTRAINT "special_prices_state" CHECK ("platform"."special_prices"."state" in ('waiting', 'scheduled', 'active', 'ending', 'ended', 'cancelled', 'failed')),
	CONSTRAINT "special_prices_reason" CHECK ("platform"."special_prices"."reason" in ('partner', 'hardship', 'promotion', 'migration', 'other')),
	CONSTRAINT "special_prices_invoice_label" CHECK ("platform"."special_prices"."invoice_label" ~ '^[A-Za-z0-9 ]{1,40}$'),
	CONSTRAINT "special_prices_value" CHECK (("platform"."special_prices"."kind" = 'percent_off') = ("platform"."special_prices"."percent_off" is not null) and ("platform"."special_prices"."kind" = 'percent_off') = ("platform"."special_prices"."amount_minor" is null) and ("platform"."special_prices"."percent_off" is null or ("platform"."special_prices"."percent_off" >= 1 and "platform"."special_prices"."percent_off" <= 100)) and ("platform"."special_prices"."amount_minor" is null or "platform"."special_prices"."amount_minor" > 0)),
	CONSTRAINT "special_prices_duration_months" CHECK (("platform"."special_prices"."duration" = 'months') = ("platform"."special_prices"."duration_months" is not null) and ("platform"."special_prices"."duration_months" is null or ("platform"."special_prices"."duration_months" >= 2 and "platform"."special_prices"."duration_months" <= 36))),
	CONSTRAINT "special_prices_starts_on" CHECK (("platform"."special_prices"."starts" = 'on_date') = ("platform"."special_prices"."starts_on" is not null)),
	CONSTRAINT "special_prices_full_discount" CHECK (not ("platform"."special_prices"."kind" = 'percent_off' and "platform"."special_prices"."percent_off" = 100) or ("platform"."special_prices"."duration" in ('once', 'months') and coalesce("platform"."special_prices"."duration_months", 1) <= 12)),
	CONSTRAINT "special_prices_notice_pairs" CHECK (("platform"."special_prices"."set_notice_sent_at" is null) = ("platform"."special_prices"."set_notice_recipients" is null) and ("platform"."special_prices"."end_notice_sent_at" is null) = ("platform"."special_prices"."end_notice_recipients" is null))
);
--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_target_organisation";--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD COLUMN "setup_fee_override_minor" integer;--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD COLUMN "setup_fee_override_reason" text;--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD COLUMN "stripe_schedule_id" text;--> statement-breakpoint
ALTER TABLE "platform"."price_moves" ADD CONSTRAINT "price_moves_organisation_fk" FOREIGN KEY ("organisation_id") REFERENCES "platform"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."price_moves" ADD CONSTRAINT "price_moves_run_fk" FOREIGN KEY ("run_id") REFERENCES "platform"."price_move_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."special_prices" ADD CONSTRAINT "special_prices_organisation_fk" FOREIGN KEY ("organisation_id") REFERENCES "platform"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "price_moves_open_unique" ON "platform"."price_moves" USING btree ("organisation_id") WHERE "platform"."price_moves"."state" in ('queued', 'noticing', 'noticed', 'scheduled');--> statement-breakpoint
CREATE INDEX "price_moves_run_idx" ON "platform"."price_moves" USING btree ("run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "special_prices_open_unique" ON "platform"."special_prices" USING btree ("organisation_id") WHERE "platform"."special_prices"."state" in ('waiting', 'scheduled', 'active', 'ending');--> statement-breakpoint
CREATE INDEX "special_prices_organisation_idx" ON "platform"."special_prices" USING btree ("organisation_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD CONSTRAINT "billing_accounts_setup_fee_override" CHECK (("platform"."billing_accounts"."setup_fee_override_minor" is null) = ("platform"."billing_accounts"."setup_fee_override_reason" is null) and ("platform"."billing_accounts"."setup_fee_override_minor" is null or "platform"."billing_accounts"."setup_fee_override_minor" >= 0) and ("platform"."billing_accounts"."setup_fee_override_reason" is null or "platform"."billing_accounts"."setup_fee_override_reason" in ('partner', 'hardship', 'promotion', 'migration', 'other')));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue', 'community_create', 'organisation_update', 'community_update', 'community_type_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'admin_session_ended', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run')) NOT VALID;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue', 'community_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run') or ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant') and "identity"."operator_events"."actor_user_id" is not null))) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$')) NOT VALID;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_organisation" CHECK (("identity"."operator_events"."target_organisation_id" is not null) = ("identity"."operator_events"."action" in ('community_create', 'organisation_update', 'community_update', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'admin_session_ended', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel'))) NOT VALID;--> statement-breakpoint
--> statement-breakpoint
ALTER TABLE "identity"."operator_events" VALIDATE CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" VALIDATE CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" VALIDATE CONSTRAINT "operator_events_target_organisation";
-- Recovery note: expand only. It adds the special_prices, price_moves and price_move_runs tables in the platform schema (a run records who started it, created_by, and who drives it now, driven_by), three columns on billing_accounts (setup_fee_override_minor, setup_fee_override_reason, stripe_schedule_id) and the seven special pricing and price move operator event actions. The three widened operator_events checks are added NOT VALID and then validated, so the live table is not scanned under a lock. To undo it before any row exists, drop the three tables and the three columns and restore the three checks as in 0044. After a row is written, roll forward instead.
