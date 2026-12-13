ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_target_organisation";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_target_community";--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" DROP CONSTRAINT "support_request_messages_author_kind";--> statement-breakpoint
ALTER TABLE "app"."support_requests" DROP CONSTRAINT "support_requests_status";--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" ALTER COLUMN "body" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."support_requests" ALTER COLUMN "subject" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" ADD COLUMN "removed_by_kind" text;--> statement-breakpoint
ALTER TABLE "app"."support_requests" ADD COLUMN "subject_removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."support_requests" ADD COLUMN "subject_removed_by_kind" text;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue', 'community_create', 'organisation_update', 'community_update', 'community_type_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue', 'community_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'price_tag', 'price_create', 'price_change', 'price_sync', 'tax_settings_change', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove') or ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant') and "identity"."operator_events"."actor_user_id" is not null))) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_organisation" CHECK (("identity"."operator_events"."target_organisation_id" is not null) = ("identity"."operator_events"."action" in ('community_create', 'organisation_update', 'community_update', 'community_suspend', 'community_unsuspend', 'billing_reconcile', 'tax_rate_apply', 'setup_fee_mark_paid', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove')));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_community" CHECK (("identity"."operator_events"."target_community_id" is not null) = ("identity"."operator_events"."action" in ('community_create', 'community_update', 'community_suspend', 'community_unsuspend', 'support_request_open', 'support_request_answer', 'support_request_close', 'support_text_remove')));--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" ADD CONSTRAINT "support_request_messages_body_removed" CHECK (("body" is null) = ("app"."support_request_messages"."removed_at" is not null));--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" ADD CONSTRAINT "support_request_messages_removed_by_kind" CHECK (("app"."support_request_messages"."removed_by_kind" is not null) = ("app"."support_request_messages"."removed_at" is not null) and ("app"."support_request_messages"."removed_by_kind" is null or "app"."support_request_messages"."removed_by_kind" in ('staff', 'operator')));--> statement-breakpoint
ALTER TABLE "app"."support_request_messages" ADD CONSTRAINT "support_request_messages_author_kind" CHECK ("app"."support_request_messages"."author_kind" in ('staff', 'operator'));--> statement-breakpoint
ALTER TABLE "app"."support_requests" ADD CONSTRAINT "support_requests_subject_removed" CHECK (("subject" is null) = ("app"."support_requests"."subject_removed_at" is not null));--> statement-breakpoint
ALTER TABLE "app"."support_requests" ADD CONSTRAINT "support_requests_subject_removed_by_kind" CHECK (("app"."support_requests"."subject_removed_by_kind" is not null) = ("app"."support_requests"."subject_removed_at" is not null) and ("app"."support_requests"."subject_removed_by_kind" is null or "app"."support_requests"."subject_removed_by_kind" in ('staff', 'operator')));--> statement-breakpoint
ALTER TABLE "app"."support_requests" ADD CONSTRAINT "support_requests_status" CHECK ("app"."support_requests"."status" in ('open', 'answered', 'closed'));
--> statement-breakpoint
-- Recovery note: this migration is expand only. It widens the status and author kind checks and the four operator_events checks, drops NOT NULL on two ciphertext columns, adds four nullable columns, two triggers, three definer functions, one definer read policy and column grants. No row exists in any environment (the feature has always been off). To undo it before any request is answered or any text removed: drop the three functions and the two triggers and their functions, drop the policy support_requests_definer_read, revoke the two new column grants, drop the four columns and their checks, set NOT NULL back on subject and body, and restore the earlier checks (status in open, closed; author_kind = staff; the four operator_events checks as in 0034). After a request is answered or text is removed, roll forward instead.
GRANT UPDATE (subject, subject_removed_at, subject_removed_by_kind) ON app.support_requests TO app;
--> statement-breakpoint
GRANT UPDATE (body, removed_at, removed_by_kind) ON app.support_request_messages TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.support_requests_removal_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
  -- Removal is one way: the subject can only become null, and once removed its markers never change.
  IF NEW.subject IS NOT NULL AND NEW.subject IS DISTINCT FROM OLD.subject THEN
    RAISE EXCEPTION 'a support request subject can only be removed, never written back'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.subject_removed_at IS NOT NULL
    AND (NEW.subject_removed_at IS DISTINCT FROM OLD.subject_removed_at
      OR NEW.subject_removed_by_kind IS DISTINCT FROM OLD.subject_removed_by_kind) THEN
    RAISE EXCEPTION 'a removed support request subject cannot be changed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.support_requests_removal_guard() OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.support_requests_removal_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER support_requests_removal_guard
BEFORE UPDATE ON app.support_requests
FOR EACH ROW EXECUTE FUNCTION app.support_requests_removal_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.support_request_messages_removal_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
  -- Removal is one way: the body can only become null, and once removed its markers never change.
  IF NEW.body IS NOT NULL AND NEW.body IS DISTINCT FROM OLD.body THEN
    RAISE EXCEPTION 'a support request message body can only be removed, never written back'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.removed_at IS NOT NULL
    AND (NEW.removed_at IS DISTINCT FROM OLD.removed_at
      OR NEW.removed_by_kind IS DISTINCT FROM OLD.removed_by_kind) THEN
    RAISE EXCEPTION 'a removed support request message cannot be changed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.support_request_messages_removal_guard() OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.support_request_messages_removal_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER support_request_messages_removal_guard
BEFORE UPDATE ON app.support_request_messages
FOR EACH ROW EXECUTE FUNCTION app.support_request_messages_removal_guard();
--> statement-breakpoint
CREATE POLICY "support_requests_definer_read" ON "app"."support_requests" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.support_inbox(
  p_status text,
  p_before_updated timestamp with time zone,
  p_before_id uuid,
  p_limit integer
)
RETURNS TABLE(
  org_id uuid,
  community_id uuid,
  id uuid,
  reference text,
  category text,
  status text,
  created_at timestamp with time zone,
  updated_at timestamp with time zone,
  organisation_name text,
  organisation_slug text,
  community_name text,
  community_slug text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
#variable_conflict use_column
DECLARE
  v_limit integer;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_status IS NOT NULL AND p_status NOT IN ('open', 'answered', 'closed') THEN
    RAISE EXCEPTION 'p_status must be open, answered or closed';
  END IF;
  IF (p_before_updated IS NULL) <> (p_before_id IS NULL) THEN
    RAISE EXCEPTION 'p_before_updated and p_before_id go together';
  END IF;
  v_limit := least(greatest(coalesce(p_limit, 26), 1), 26);

  RETURN QUERY
    SELECT r.org_id, r.community_id, r.id, r.reference, r.category, r.status,
           r.created_at, r.updated_at,
           o.name, o.slug, c.name, c.slug
    FROM app.support_requests r
    LEFT JOIN platform.organisations o ON o.id = r.org_id
    LEFT JOIN platform.communities c ON c.id = r.community_id
    WHERE (p_status IS NULL OR r.status = p_status)
      AND (p_before_updated IS NULL OR (r.updated_at, r.id) < (p_before_updated, p_before_id))
    ORDER BY r.updated_at DESC, r.id DESC
    LIMIT v_limit;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.support_inbox(text, timestamp with time zone, uuid, integer) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.support_inbox(text, timestamp with time zone, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.support_inbox(text, timestamp with time zone, uuid, integer) TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.support_find(p_reference text)
RETURNS TABLE(
  org_id uuid,
  community_id uuid,
  id uuid,
  reference text,
  category text,
  status text,
  created_at timestamp with time zone,
  updated_at timestamp with time zone,
  organisation_name text,
  organisation_slug text,
  community_name text,
  community_slug text
)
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

  IF p_reference IS NULL THEN
    RAISE EXCEPTION 'p_reference is required';
  END IF;

  RETURN QUERY
    SELECT r.org_id, r.community_id, r.id, r.reference, r.category, r.status,
           r.created_at, r.updated_at,
           o.name, o.slug, c.name, c.slug
    FROM app.support_requests r
    LEFT JOIN platform.organisations o ON o.id = r.org_id
    LEFT JOIN platform.communities c ON c.id = r.community_id
    WHERE r.reference = p_reference
    ORDER BY r.updated_at DESC, r.id DESC;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.support_find(text) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.support_find(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.support_find(text) TO app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.support_locate(p_org_id uuid, p_request_id uuid)
RETURNS TABLE(community_id uuid)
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

  IF p_org_id IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'p_org_id and p_request_id are required';
  END IF;

  RETURN QUERY
    SELECT r.community_id
    FROM app.support_requests r
    WHERE r.org_id = p_org_id
      AND r.id = p_request_id;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.support_locate(uuid, uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.support_locate(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.support_locate(uuid, uuid) TO app;
