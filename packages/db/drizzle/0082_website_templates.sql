CREATE TABLE "platform"."website_template_pieces" (
	"template_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"bytes" "bytea" NOT NULL,
	CONSTRAINT "website_template_pieces_template_id_position_pk" PRIMARY KEY("template_id","position"),
	CONSTRAINT "website_template_pieces_position" CHECK ("platform"."website_template_pieces"."position" between 0 and 63),
	CONSTRAINT "website_template_pieces_bytes_len" CHECK (octet_length("platform"."website_template_pieces"."bytes") between 1 and 1048576)
);
--> statement-breakpoint
CREATE TABLE "platform"."website_templates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"file_name" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"state" text DEFAULT 'receiving' NOT NULL,
	"problem" text,
	"detail" text,
	"provider_template_id" text,
	"cover" "bytea",
	"operator_event_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "website_templates_provider_template_id_unique" UNIQUE("provider_template_id"),
	CONSTRAINT "website_templates_name_len" CHECK (char_length("platform"."website_templates"."name") between 1 and 80),
	CONSTRAINT "website_templates_file_name_len" CHECK (char_length("platform"."website_templates"."file_name") between 1 and 200),
	CONSTRAINT "website_templates_size_bytes" CHECK ("platform"."website_templates"."size_bytes" between 1 and 67108864),
	CONSTRAINT "website_templates_state" CHECK ("platform"."website_templates"."state" in ('receiving', 'sending', 'checking', 'ready', 'failed')),
	CONSTRAINT "website_templates_problem" CHECK ("platform"."website_templates"."problem" is null or "platform"."website_templates"."problem" in ('refused', 'check_failed', 'unreachable', 'interrupted')),
	CONSTRAINT "website_templates_problem_pair" CHECK (("platform"."website_templates"."problem" is not null) = ("platform"."website_templates"."state" = 'failed')),
	CONSTRAINT "website_templates_detail" CHECK ("platform"."website_templates"."detail" is null or ("platform"."website_templates"."state" = 'failed' and char_length("platform"."website_templates"."detail") between 1 and 500)),
	CONSTRAINT "website_templates_provider_id_pair" CHECK ("platform"."website_templates"."provider_template_id" is not null or "platform"."website_templates"."state" not in ('checking', 'ready')),
	CONSTRAINT "website_templates_cover_len" CHECK ("platform"."website_templates"."cover" is null or octet_length("platform"."website_templates"."cover") between 1 and 524288)
);
--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "platform"."website_template_pieces" ADD CONSTRAINT "website_template_pieces_template_id_website_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "platform"."website_templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue', 'community_create', 'organisation_update', 'community_update', 'community_type_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'billing_to_card', 'billing_to_invoice', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'admin_session_ended', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run', 'enrolment_link_sent', 'app_create', 'app_update', 'app_listing_set', 'website_template_upload', 'website_template_update', 'website_template_delete'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue', 'community_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'billing_to_card', 'billing_to_invoice', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run', 'enrolment_link_sent', 'app_create', 'app_update', 'app_listing_set', 'website_template_update') or ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant') and "identity"."operator_events"."actor_user_id" is not null))) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$'));
-- Recovery note: expand only. The two tables are new and unused by the code deployed before this change, and two checks on identity.operator_events allow three more actions (`website_template_upload`, `website_template_update`, `website_template_delete`), which the older service never writes. To go back, deploy the previous build and leave the migration. Narrowing the checks again would fail once an event of that kind exists.
