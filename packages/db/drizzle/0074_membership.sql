-- Membership (spec docs/specs/2026-12-27-membership.md, plan task 1). Expand only.
--
-- Five new tables, app.membership_plans, app.memberships, app.membership_terms, app.membership_emails and app.membership_settings, each with org_id, community_id, RLS and FORCE RLS. The custom-role permission check gains membership.manage, the person_activity kind check gains four membership kinds, the two broadcast audience checks gain members (a message only, with no ids), and one SECURITY DEFINER function lists the communities the membership email timer has to look at.
--> statement-breakpoint
CREATE TABLE "app"."membership_emails" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"membership_id" uuid NOT NULL,
	"term_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"attempted_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"hidden_at" timestamp with time zone,
	CONSTRAINT "membership_emails_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "membership_emails_term_kind_unique" UNIQUE("org_id","term_id","kind"),
	CONSTRAINT "membership_emails_kind" CHECK ("app"."membership_emails"."kind" in ('welcome', 'renewal', 'expired')),
	CONSTRAINT "membership_emails_status" CHECK ("app"."membership_emails"."status" in ('waiting', 'sent', 'failed', 'not_sent')),
	CONSTRAINT "membership_emails_reason" CHECK ("app"."membership_emails"."reason" in ('no_address', 'contact_unavailable', 'switched_off', 'too_late')),
	CONSTRAINT "membership_emails_reason_given" CHECK (("app"."membership_emails"."status" = 'not_sent') = ("app"."membership_emails"."reason" is not null)),
	CONSTRAINT "membership_emails_attempts" CHECK ("app"."membership_emails"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."membership_emails" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."membership_emails" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."membership_plans" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"price_cents" integer NOT NULL,
	"term_start_month" integer,
	"part_year_price" boolean NOT NULL,
	"description" text,
	"features" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "membership_plans_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "membership_plans_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "membership_plans_version" CHECK ("app"."membership_plans"."version" >= 1),
	CONSTRAINT "membership_plans_name_len" CHECK (char_length("app"."membership_plans"."name") between 1 and 120),
	CONSTRAINT "membership_plans_name_no_personal_data" CHECK ("app"."membership_plans"."name" !~ '@' and "app"."membership_plans"."name" !~ '://' and "app"."membership_plans"."name" !~ '[0-9]{7}'),
	CONSTRAINT "membership_plans_status" CHECK ("app"."membership_plans"."status" in ('draft', 'published')),
	CONSTRAINT "membership_plans_type" CHECK ("app"."membership_plans"."type" in ('monthly', 'annual')),
	CONSTRAINT "membership_plans_price" CHECK ("app"."membership_plans"."price_cents" between 0 and 10000000),
	CONSTRAINT "membership_plans_start_month" CHECK ("app"."membership_plans"."term_start_month" between 1 and 12),
	CONSTRAINT "membership_plans_part_year" CHECK ("app"."membership_plans"."part_year_price" = ("app"."membership_plans"."term_start_month" is not null) and (not "app"."membership_plans"."part_year_price" or "app"."membership_plans"."type" = 'annual'))
);
--> statement-breakpoint
ALTER TABLE "app"."membership_plans" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."membership_plans" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."membership_settings" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"next_number" integer DEFAULT 1 NOT NULL,
	"next_invoice_number" integer DEFAULT 1 NOT NULL,
	"welcome_enabled" boolean DEFAULT true NOT NULL,
	"welcome_subject" text,
	"welcome_body" text,
	"renewal_enabled" boolean DEFAULT true NOT NULL,
	"renewal_subject" text,
	"renewal_body" text,
	"expired_enabled" boolean DEFAULT true NOT NULL,
	"expired_subject" text,
	"expired_body" text,
	CONSTRAINT "membership_settings_org_id_community_id_pk" PRIMARY KEY("org_id","community_id"),
	CONSTRAINT "membership_settings_next_number" CHECK ("app"."membership_settings"."next_number" >= 1),
	CONSTRAINT "membership_settings_next_invoice_number" CHECK ("app"."membership_settings"."next_invoice_number" >= 1)
);
--> statement-breakpoint
ALTER TABLE "app"."membership_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."membership_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."membership_terms" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"membership_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"plan_name" text NOT NULL,
	"plan_type" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"amount_cents" integer NOT NULL,
	"invoice_number" integer NOT NULL,
	"expired_noted_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "membership_terms_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "membership_terms_membership_id_unique" UNIQUE("org_id","community_id","membership_id","id"),
	CONSTRAINT "membership_terms_invoice_unique" UNIQUE("org_id","community_id","invoice_number"),
	CONSTRAINT "membership_terms_start_unique" UNIQUE("org_id","membership_id","starts_on"),
	CONSTRAINT "membership_terms_plan_type" CHECK ("app"."membership_terms"."plan_type" in ('monthly', 'annual')),
	CONSTRAINT "membership_terms_dates" CHECK ("app"."membership_terms"."ends_on" >= "app"."membership_terms"."starts_on"),
	CONSTRAINT "membership_terms_amount" CHECK ("app"."membership_terms"."amount_cents" between 0 and 10000000),
	CONSTRAINT "membership_terms_invoice_number" CHECK ("app"."membership_terms"."invoice_number" >= 1)
);
--> statement-breakpoint
ALTER TABLE "app"."membership_terms" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."membership_terms" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."memberships" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"version" integer NOT NULL,
	"number" integer NOT NULL,
	"person_id" uuid NOT NULL,
	"status" text NOT NULL,
	"emails_enabled" boolean DEFAULT true NOT NULL,
	"notes" "bytea",
	"created_by" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "memberships_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "memberships_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "memberships_number_unique" UNIQUE("org_id","community_id","number"),
	CONSTRAINT "memberships_version" CHECK ("app"."memberships"."version" >= 1),
	CONSTRAINT "memberships_number" CHECK ("app"."memberships"."number" >= 1),
	CONSTRAINT "memberships_status" CHECK ("app"."memberships"."status" in ('pending', 'active', 'inactive'))
);
--> statement-breakpoint
ALTER TABLE "app"."memberships" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."memberships" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."broadcasts" DROP CONSTRAINT "broadcasts_audience";
--> statement-breakpoint
ALTER TABLE "app"."broadcasts" DROP CONSTRAINT "broadcasts_audience_ids";
--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";
--> statement-breakpoint
ALTER TABLE "app"."person_activity" DROP CONSTRAINT "person_activity_kind";
--> statement-breakpoint
-- Validating these keys reads the referenced tables, whose policies cast the tenant settings to uuid. The new tables are empty, so a nil scope for these statements lets the checks run (precedent: 0071).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);
--> statement-breakpoint
ALTER TABLE "app"."membership_emails" ADD CONSTRAINT "membership_emails_membership_fk" FOREIGN KEY ("org_id","community_id","membership_id") REFERENCES "app"."memberships"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_emails" ADD CONSTRAINT "membership_emails_term_fk" FOREIGN KEY ("org_id","community_id","membership_id","term_id") REFERENCES "app"."membership_terms"("org_id","community_id","membership_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_terms" ADD CONSTRAINT "membership_terms_membership_fk" FOREIGN KEY ("org_id","community_id","membership_id") REFERENCES "app"."memberships"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."membership_terms" ADD CONSTRAINT "membership_terms_plan_fk" FOREIGN KEY ("org_id","community_id","plan_id") REFERENCES "app"."membership_plans"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_person_fk" FOREIGN KEY ("org_id","person_id") REFERENCES "app"."persons"("org_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);
--> statement-breakpoint
CREATE INDEX "membership_emails_membership_idx" ON "app"."membership_emails" USING btree ("org_id","community_id","membership_id");
--> statement-breakpoint
CREATE INDEX "membership_emails_newest_idx" ON "app"."membership_emails" USING btree ("org_id","community_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
CREATE UNIQUE INDEX "membership_plans_name_unique" ON "app"."membership_plans" USING btree ("org_id","community_id",lower("name")) WHERE "app"."membership_plans"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX "membership_terms_plan_idx" ON "app"."membership_terms" USING btree ("org_id","community_id","plan_id");
--> statement-breakpoint
CREATE INDEX "memberships_person_idx" ON "app"."memberships" USING btree ("org_id","community_id","person_id");
--> statement-breakpoint
CREATE INDEX "memberships_newest_idx" ON "app"."memberships" USING btree ("org_id","community_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_audience" CHECK ("app"."broadcasts"."audience" in ('everyone', 'contacts', 'all_groups', 'groups', 'event_rsvps', 'members') and ("app"."broadcasts"."kind" = 'message' or "app"."broadcasts"."audience" not in ('event_rsvps', 'members')));
--> statement-breakpoint
ALTER TABLE "app"."broadcasts" ADD CONSTRAINT "broadcasts_audience_ids" CHECK (array_position("app"."broadcasts"."audience_ids", null) is null and case "app"."broadcasts"."audience" when 'contacts' then cardinality("app"."broadcasts"."audience_ids") between 1 and 500 when 'groups' then cardinality("app"."broadcasts"."audience_ids") between 1 and 100 when 'event_rsvps' then cardinality("app"."broadcasts"."audience_ids") = 1 when 'members' then cardinality("app"."broadcasts"."audience_ids") = 0 else cardinality("app"."broadcasts"."audience_ids") = 0 end);
--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage', 'certifications.manage', 'broadcasts.send', 'records.manage', 'volunteers.manage', 'membership.manage'));
--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD CONSTRAINT "person_activity_kind" CHECK ("app"."person_activity"."kind" in ('created', 'tagged', 'untagged', 'guardian_linked', 'guardian_unlinked', 'updated', 'group_added', 'group_removed', 'group_role_changed', 'household_joined', 'household_left', 'life_event_added', 'life_event_updated', 'status_changed', 'event_rsvp', 'life_event_deleted', 'life_event_restored', 'form_submission', 'newsletter_signed_up', 'volunteer_added', 'volunteer_approved', 'volunteer_rejected', 'volunteer_archived', 'membership_added', 'membership_renewed', 'membership_expired', 'membership_status_changed')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "app"."person_activity" VALIDATE CONSTRAINT "person_activity_kind";
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."membership_emails" AS PERMISSIVE FOR ALL TO public USING ("app"."membership_emails"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_emails"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."membership_emails"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_emails"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."membership_plans" AS PERMISSIVE FOR ALL TO public USING ("app"."membership_plans"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_plans"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."membership_plans"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_plans"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."membership_settings" AS PERMISSIVE FOR ALL TO public USING ("app"."membership_settings"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_settings"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."membership_settings"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_settings"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."membership_terms" AS PERMISSIVE FOR ALL TO public USING ("app"."membership_terms"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_terms"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."membership_terms"."org_id" = current_setting('app.org_id')::uuid and "app"."membership_terms"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."memberships" AS PERMISSIVE FOR ALL TO public USING ("app"."memberships"."org_id" = current_setting('app.org_id')::uuid and "app"."memberships"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."memberships"."org_id" = current_setting('app.org_id')::uuid and "app"."memberships"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
-- The default privileges give app a full UPDATE and DELETE. It updates only what an edit, a renewal, a status change, an email or a counter writes. A plan is marked deleted, never removed, and the settings row stays.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.membership_plans, app.memberships, app.membership_terms, app.membership_emails, app.membership_settings FROM app;
--> statement-breakpoint
GRANT UPDATE (version, status, name, type, price_cents, term_start_month, part_year_price, description, features, updated_at, deleted_at) ON app.membership_plans TO app;
--> statement-breakpoint
GRANT UPDATE (version, status, emails_enabled, notes, updated_at) ON app.memberships TO app;
--> statement-breakpoint
GRANT UPDATE (plan_id, plan_name, plan_type, starts_on, ends_on, amount_cents, expired_noted_at) ON app.membership_terms TO app;
--> statement-breakpoint
GRANT UPDATE (status, reason, attempts, next_attempt_at, attempted_at, hidden_at) ON app.membership_emails TO app;
--> statement-breakpoint
GRANT UPDATE (next_number, next_invoice_number, welcome_enabled, welcome_subject, welcome_body, renewal_enabled, renewal_subject, renewal_body, expired_enabled, expired_subject, expired_body) ON app.membership_settings TO app;
--> statement-breakpoint
GRANT DELETE ON TABLE app.memberships, app.membership_terms, app.membership_emails TO app;
--> statement-breakpoint
-- A new membership is for an adult contact of the same community that is not hidden, whatever the code does. A person cannot become a minor later: app has no UPDATE on persons.is_minor.
CREATE FUNCTION app.memberships_visible_adult()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM app.persons p
    WHERE p.org_id = NEW.org_id
      AND p.community_id = NEW.community_id
      AND p.id = NEW.person_id
      AND p.is_minor = false
      AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'a member needs a visible adult contact'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'memberships_visible_adult';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.memberships_visible_adult() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.memberships_visible_adult() TO app;
--> statement-breakpoint
CREATE TRIGGER memberships_visible_adult
  BEFORE INSERT ON app.memberships
  FOR EACH ROW
  EXECUTE FUNCTION app.memberships_visible_adult();
--> statement-breakpoint
CREATE POLICY "memberships_definer_read" ON "app"."memberships" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "membership_terms_definer_read" ON "app"."membership_terms" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY "membership_emails_definer_read" ON "app"."membership_emails" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
-- The communities the membership email timer looks at, by id after p_after. It answers ids only. It is wider than the emails: an active membership whose last term ends from 9 days ago to 32 days ahead by UTC, or an email that waits. The service decides by the community's own day and hour.
CREATE FUNCTION app.due_membership_communities(p_limit integer, p_after uuid)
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
  ) d
  WHERE p_after IS NULL OR d.community_id > p_after
  ORDER BY d.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.due_membership_communities(integer, uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.due_membership_communities(integer, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.due_membership_communities(integer, uuid) TO app;
-- Recovery note: expand only. The five tables are new and unused by the code deployed before this change. Deploy the previous build: it ignores the tables and the functions, and reads a membership activity line as a line without detail. The older service cannot edit a custom role that holds membership.manage (it still reads it): take the permission off such roles first. It does not know a message to members: delete or stop any scheduled one first. Re-create broadcasts_audience, broadcasts_audience_ids, custom_role_permissions_permission and person_activity_kind without the new values only after no row holds them. A later migration drops the trigger and functions, then app.membership_emails, app.membership_terms, app.memberships, app.membership_plans and app.membership_settings, only after their rows are deleted.
