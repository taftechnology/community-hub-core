-- Membership: joining and paying online (spec docs/specs/2026-12-27-membership.md, plan task 9). Expand only.
--
-- Two new tables, app.membership_payments and app.membership_subscriptions, each with org_id, community_id, RLS and FORCE RLS. app.membership_settings gains prices_include_gst, the payments_purpose check gains membership, a contact may have the source 'membership' (persons_source_check), and app.due_membership_communities also lists communities with a repeat to cancel, a receipt to send or an old unpaid request that still names its payer. Two triggers mark a repeat for cancelling: when it loses its membership, and when its member's contact is hidden.
--> statement-breakpoint
CREATE TABLE "app"."membership_payments" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"state" text NOT NULL,
	"attention_reason" text,
	"payment_id" uuid,
	"membership_id" uuid,
	"term_id" uuid,
	"subscription_id" uuid,
	"plan_id" uuid NOT NULL,
	"plan_name" text NOT NULL,
	"plan_type" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"amount_cents" integer NOT NULL,
	"gst_included" boolean NOT NULL,
	"invoice_number" integer,
	"name" "bytea",
	"email" "bytea",
	"phone" "bytea",
	"notes" "bytea",
	"receipt_status" text,
	"receipt_attempts" integer DEFAULT 0 NOT NULL,
	"receipt_next_at" timestamp with time zone,
	"receipt_sent_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "membership_payments_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "membership_payments_payer" CHECK (("app"."membership_payments"."name" is null) = ("app"."membership_payments"."email" is null) and ("app"."membership_payments"."name" is not null or ("app"."membership_payments"."phone" is null and "app"."membership_payments"."notes" is null))),
	CONSTRAINT "membership_payments_state" CHECK ("app"."membership_payments"."state" in ('waiting', 'done', 'attention')),
	CONSTRAINT "membership_payments_attention_reason" CHECK ("app"."membership_payments"."attention_reason" in ('no_single_contact', 'already_has_plan', 'amount_differs', 'second_repeat', 'membership_gone')),
	CONSTRAINT "membership_payments_reason_given" CHECK (("app"."membership_payments"."state" = 'attention') = ("app"."membership_payments"."attention_reason" is not null)),
	CONSTRAINT "membership_payments_term_membership" CHECK ("app"."membership_payments"."term_id" is null or "app"."membership_payments"."membership_id" is not null),
	CONSTRAINT "membership_payments_plan_type" CHECK ("app"."membership_payments"."plan_type" in ('monthly', 'annual')),
	CONSTRAINT "membership_payments_dates" CHECK ("app"."membership_payments"."ends_on" >= "app"."membership_payments"."starts_on"),
	CONSTRAINT "membership_payments_amount" CHECK ("app"."membership_payments"."amount_cents" between 0 and 10000000),
	CONSTRAINT "membership_payments_invoice_number" CHECK ("app"."membership_payments"."invoice_number" >= 1),
	CONSTRAINT "membership_payments_receipt_status" CHECK ("app"."membership_payments"."receipt_status" in ('pending', 'sent', 'failed')),
	CONSTRAINT "membership_payments_receipt_sent_at" CHECK (("app"."membership_payments"."receipt_status" is not distinct from 'sent') = ("app"."membership_payments"."receipt_sent_at" is not null)),
	CONSTRAINT "membership_payments_receipt_attempts" CHECK ("app"."membership_payments"."receipt_attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."membership_payments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."membership_payments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."membership_subscriptions" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"membership_id" uuid,
	"plan_id" uuid NOT NULL,
	"provider_account_id" text NOT NULL,
	"provider_subscription_id" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" text NOT NULL,
	"next_payment_at" timestamp with time zone,
	"cancel_requested_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "membership_subscriptions_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "membership_subscriptions_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "membership_subscriptions_provider_unique" UNIQUE("org_id","community_id","provider_account_id","provider_subscription_id"),
	CONSTRAINT "membership_subscriptions_amount" CHECK ("app"."membership_subscriptions"."amount_cents" between 100 and 10000000),
	CONSTRAINT "membership_subscriptions_status" CHECK ("app"."membership_subscriptions"."status" in ('pending', 'active', 'past_due', 'cancelled')),
	CONSTRAINT "membership_subscriptions_cancelled_at" CHECK (("app"."membership_subscriptions"."status" = 'cancelled') = ("app"."membership_subscriptions"."cancelled_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."membership_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."membership_subscriptions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."membership_settings" ADD COLUMN "prices_include_gst" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "app"."payments" DROP CONSTRAINT "payments_purpose";
--> statement-breakpoint
-- Validating these keys reads the referenced tables, whose policies cast the tenant settings to uuid. The new tables are empty, so a nil scope for these statements lets the checks run (precedent: 0071).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);
--> statement-breakpoint
-- A key to a membership or a term clears that one column when its row goes, never the scope, so the functions of 0075 and a staff delete leave the payment's record, linked to nobody.
ALTER TABLE "app"."membership_payments" ADD CONSTRAINT "membership_payments_payment_fk" FOREIGN KEY ("org_id","community_id","payment_id") REFERENCES "app"."payments"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_payments" ADD CONSTRAINT "membership_payments_membership_fk" FOREIGN KEY ("org_id","community_id","membership_id") REFERENCES "app"."memberships"("org_id","community_id","id") ON DELETE set null ("membership_id") ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_payments" ADD CONSTRAINT "membership_payments_term_fk" FOREIGN KEY ("org_id","community_id","membership_id","term_id") REFERENCES "app"."membership_terms"("org_id","community_id","membership_id","id") ON DELETE set null ("term_id") ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_payments" ADD CONSTRAINT "membership_payments_subscription_fk" FOREIGN KEY ("org_id","community_id","subscription_id") REFERENCES "app"."membership_subscriptions"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_payments" ADD CONSTRAINT "membership_payments_plan_fk" FOREIGN KEY ("org_id","community_id","plan_id") REFERENCES "app"."membership_plans"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_subscriptions" ADD CONSTRAINT "membership_subscriptions_membership_fk" FOREIGN KEY ("org_id","community_id","membership_id") REFERENCES "app"."memberships"("org_id","community_id","id") ON DELETE set null ("membership_id") ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_subscriptions" ADD CONSTRAINT "membership_subscriptions_plan_fk" FOREIGN KEY ("org_id","community_id","plan_id") REFERENCES "app"."membership_plans"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);
--> statement-breakpoint
CREATE UNIQUE INDEX "membership_payments_payment_unique" ON "app"."membership_payments" USING btree ("org_id","community_id","payment_id") WHERE "app"."membership_payments"."payment_id" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX "membership_payments_invoice_unique" ON "app"."membership_payments" USING btree ("org_id","community_id","invoice_number") WHERE "app"."membership_payments"."invoice_number" is not null;
--> statement-breakpoint
CREATE INDEX "membership_payments_membership_idx" ON "app"."membership_payments" USING btree ("org_id","community_id","membership_id","term_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "membership_subscriptions_live_unique" ON "app"."membership_subscriptions" USING btree ("org_id","community_id","membership_id") WHERE "app"."membership_subscriptions"."cancel_requested_at" is null and "app"."membership_subscriptions"."cancelled_at" is null;
--> statement-breakpoint
CREATE INDEX "membership_subscriptions_membership_idx" ON "app"."membership_subscriptions" USING btree ("org_id","community_id","membership_id");
--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_purpose" CHECK ("app"."payments"."purpose" in ('donation', 'membership')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "app"."payments" VALIDATE CONSTRAINT "payments_purpose";
--> statement-breakpoint
ALTER TABLE "app"."persons" DROP CONSTRAINT "persons_source_check";
--> statement-breakpoint
ALTER TABLE "app"."persons" ADD CONSTRAINT "persons_source_check" CHECK ("app"."persons"."source" in ('manual', 'family_records', 'website', 'form', 'donation', 'event_rsvp', 'event_booking', 'volunteer_application', 'mobile_app', 'mobile_app_family', 'newsletter', 'membership', 'auto')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "app"."persons" VALIDATE CONSTRAINT "persons_source_check";
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."membership_payments" AS PERMISSIVE FOR ALL TO public USING ("app"."membership_payments"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_payments"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."membership_payments"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_payments"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."membership_subscriptions" AS PERMISSIVE FOR ALL TO public USING ("app"."membership_subscriptions"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_subscriptions"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."membership_subscriptions"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_subscriptions"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
-- The default privileges give app a full UPDATE and DELETE. It updates only what finishing, matching, a receipt, a cancel or a provider event writes: the plan, the amount, the ledger payment and the payer's name and email are never updated. A request that was never paid is deleted and written again as a stub with no name, email, phone or notes, so that a payment confirmed later is still listed; a repeat stays.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.membership_payments, app.membership_subscriptions FROM app;
--> statement-breakpoint
GRANT UPDATE (state, attention_reason, membership_id, term_id, subscription_id, starts_on, ends_on, invoice_number, phone, notes, receipt_status, receipt_attempts, receipt_next_at, receipt_sent_at) ON app.membership_payments TO app;
--> statement-breakpoint
GRANT UPDATE (membership_id, status, next_payment_at, cancel_requested_at, cancelled_at) ON app.membership_subscriptions TO app;
--> statement-breakpoint
GRANT DELETE ON TABLE app.membership_payments TO app;
--> statement-breakpoint
GRANT UPDATE (prices_include_gst) ON app.membership_settings TO app;
--> statement-breakpoint
-- A repeat that loses its membership, by the key's own SET NULL or by any update, is to be cancelled. One that never had a membership is a payer staff still have to match, and is left alone.
CREATE FUNCTION app.membership_subscriptions_lost_membership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  NEW.cancel_requested_at := coalesce(NEW.cancel_requested_at, now());
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.membership_subscriptions_lost_membership() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.membership_subscriptions_lost_membership() TO app;
--> statement-breakpoint
CREATE TRIGGER membership_subscriptions_lost_membership
  BEFORE UPDATE ON app.membership_subscriptions
  FOR EACH ROW
  WHEN (OLD.membership_id IS NOT NULL AND NEW.membership_id IS NULL)
  EXECUTE FUNCTION app.membership_subscriptions_lost_membership();
--> statement-breakpoint
-- Hiding a member's contact marks their live repeats at once, inside the writer's own community, so the older service's delete does it too. Restoring the contact clears nothing: a repeat doesn't start again.
CREATE FUNCTION app.persons_hidden_cancel_repeats()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  UPDATE app.membership_subscriptions s
  SET cancel_requested_at = now()
  FROM app.memberships m
  WHERE s.org_id = NEW.org_id
    AND s.community_id = NEW.community_id
    AND s.cancel_requested_at IS NULL
    AND s.cancelled_at IS NULL
    AND m.org_id = NEW.org_id
    AND m.community_id = NEW.community_id
    AND m.id = s.membership_id
    AND m.person_id = NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.persons_hidden_cancel_repeats() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.persons_hidden_cancel_repeats() TO app;
--> statement-breakpoint
CREATE TRIGGER persons_hidden_cancel_repeats
  AFTER UPDATE OF deleted_at ON app.persons
  FOR EACH ROW
  WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION app.persons_hidden_cancel_repeats();
--> statement-breakpoint
CREATE POLICY "membership_payments_definer_read" ON "app"."membership_payments" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "membership_subscriptions_definer_read" ON "app"."membership_subscriptions" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
-- As in 0074, with three more reasons: a cancel asked for and not confirmed, a receipt that waits, and a request still waiting after 168 hours that still has its payer's details.
CREATE OR REPLACE FUNCTION app.due_membership_communities(p_limit integer, p_after uuid)
RETURNS TABLE(org_id uuid, community_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'limit must be between 1 and 500';
  END IF;

  RETURN QUERY
  SELECT d.org_id, d.community_id
  FROM (
    SELECT m.org_id, m.community_id
    FROM app.memberships m
    JOIN app.membership_terms t
      ON t.org_id = m.org_id
     AND t.community_id = m.community_id
     AND t.membership_id = m.id
    WHERE m.status = 'active'
    GROUP BY m.org_id, m.community_id, m.id
    HAVING max(t.ends_on) BETWEEN v_today - 9 AND v_today + 32
    UNION
    SELECT e.org_id, e.community_id
    FROM app.membership_emails e
    WHERE e.status = 'waiting'
    UNION
    SELECT s.org_id, s.community_id
    FROM app.membership_subscriptions s
    WHERE s.cancel_requested_at IS NOT NULL
      AND s.cancelled_at IS NULL
    UNION
    SELECT r.org_id, r.community_id
    FROM app.membership_payments r
    WHERE r.receipt_status = 'pending'
      OR (r.state = 'waiting' AND r.name IS NOT NULL AND r.created_at < now() - interval '168 hours')
  ) d
  WHERE p_after IS NULL OR d.community_id > p_after
  ORDER BY d.community_id
  LIMIT p_limit;
END;
$$;
-- Recovery note: expand only, and the function keeps all it did, so the previous build still runs. Before going back to it, with this version still running: the project owner applies membership_payments_enabled = false, every repeating payment is cancelled, and 3 days pass for payments already started, because the older service ignores what Stripe sends for them. The two tables, the column and the two triggers then stay; the trigger on app.persons still runs when a contact is hidden and finds no live repeat. A later migration puts app.due_membership_communities back to its 0074 body, then drops the two triggers and their functions, app.membership_payments, app.membership_subscriptions and membership_settings.prices_include_gst, only after their rows are exported or deleted: a payment's record is kept for 7 years. payments_purpose goes back only when no payment has the purpose membership. A contact who joined online has the source 'membership': the older service reads, edits and exports such a contact as any other, its screens show the word membership in place of a label and it cannot filter the list by it, and the widened check stays, so nothing has to change before going back. A later migration that restores the 0063 form of persons_source_check must first change those contacts to another source.
