CREATE TABLE "platform"."plan_prices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"price_key" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"stripe_price_id" text NOT NULL,
	"previous_stripe_price_id" text,
	"reason" text NOT NULL,
	"operator_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "plan_prices_price_key" CHECK ("platform"."plan_prices"."price_key" in ('starter', 'growth', 'setup_fee')),
	CONSTRAINT "plan_prices_amount_minor" CHECK ("platform"."plan_prices"."amount_minor" >= 1 and "platform"."plan_prices"."amount_minor" <= 10000000),
	CONSTRAINT "plan_prices_currency" CHECK ("platform"."plan_prices"."currency" = 'AUD'),
	CONSTRAINT "plan_prices_reason" CHECK ("platform"."plan_prices"."reason" in ('tagged', 'created', 'changed', 'synced'))
);
--> statement-breakpoint
CREATE TABLE "platform"."stripe_products" (
	"price_key" text PRIMARY KEY NOT NULL,
	"stripe_product_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "stripe_products_price_key" CHECK ("platform"."stripe_products"."price_key" in ('starter', 'growth', 'setup_fee'))
);
--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_target_organisation";--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD COLUMN "stripe_price_id" text;--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD COLUMN "setup_fee_paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD COLUMN "checkout_session_id" text;--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD COLUMN "checkout_session_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "plan_prices_key_created_idx" ON "platform"."plan_prices" USING btree ("price_key","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "platform"."billing_accounts" ADD CONSTRAINT "billing_accounts_checkout_session_pair" CHECK (("platform"."billing_accounts"."checkout_session_id" is null) = ("platform"."billing_accounts"."checkout_session_expires_at" is null));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue', 'community_create', 'organisation_update', 'community_update', 'community_type_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue', 'community_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid') or ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant') and "identity"."operator_events"."actor_user_id" is not null))) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_organisation" CHECK (("identity"."operator_events"."target_organisation_id" is not null) = ("identity"."operator_events"."action" in ('community_create', 'organisation_update', 'community_update', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'tax_rate_apply', 'setup_fee_mark_paid')));--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON platform.plan_prices FROM platform;--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON platform.stripe_products FROM platform;
