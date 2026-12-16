ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_actor";--> statement-breakpoint
-- No default on the ADD COLUMN: a default of now() would fill every existing row with the migration time. Existing organisations stay null ("Not recorded"); the default below is for new rows only.
ALTER TABLE "platform"."organisations" ADD COLUMN "created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform"."organisations" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
CREATE INDEX "operator_events_target_organisation_idx" ON "identity"."operator_events" USING btree ("target_organisation_id","occurred_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "identity"."operator_events"."target_organisation_id" is not null;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue', 'community_create', 'organisation_update', 'community_update', 'community_type_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'admin_session_ended', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run', 'enrolment_link_sent'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue', 'community_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove', 'giving_receipt_default_update', 'giving_stripe_emails_off', 'entitlements_plan_set', 'entitlements_add_on_add', 'entitlements_add_on_remove', 'entitlements_exception_grant', 'entitlements_exception_revoke', 'entitlements_allocation_add', 'entitlements_allocation_remove', 'entitlements_allocate_all', 'admin_session_started', 'special_price_set', 'special_price_cancel', 'special_price_end', 'setup_fee_override', 'price_move', 'price_move_cancel', 'price_move_run', 'enrolment_link_sent') or ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant') and "identity"."operator_events"."actor_user_id" is not null))) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_actor" CHECK (("identity"."operator_events"."actor_user_id" is null and "identity"."operator_events"."action" <> 'enrolment_link_sent') or ("identity"."operator_events"."actor_user_id" is not null and "identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_link_sent') and "identity"."operator_events"."actor_user_id" <> "identity"."operator_events"."user_id"));
--> statement-breakpoint
-- Counts of support requests by status, across every community, for the ops console's status tabs.
-- Like app.support_inbox (migration 0038): it runs with the table owner's rights, raises when a
-- tenant scope is set, and returns no row data, only a status and a count.
CREATE OR REPLACE FUNCTION app.support_inbox_counts()
RETURNS TABLE(status text, count bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
#variable_conflict use_column
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  RETURN QUERY
    SELECT r.status, count(*)::bigint
    FROM app.support_requests r
    GROUP BY r.status;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.support_inbox_counts() OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.support_inbox_counts() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.support_inbox_counts() TO app;
