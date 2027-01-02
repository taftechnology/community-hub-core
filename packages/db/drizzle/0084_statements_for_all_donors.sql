-- Statements for all donors (spec docs/specs/2027-01-02-statements-for-all-donors.md, plan task 1, ADR 0057). Expand only.
--
-- Three new tables, app.giving_statement_runs, app.giving_statements and app.giving_statement_gifts, each with org_id, community_id, RLS and FORCE RLS. app.donations gains a unique key on organisation, community and id for their foreign keys. app.due_statement_communities names the communities with a run that hasn't ended. No function that erases a contact changes: a contact's statements go with the contact by their foreign key, and their gift lists with them.
ALTER TABLE "app"."donations" ADD CONSTRAINT "donations_community_id_unique" UNIQUE("org_id","community_id","id");
--> statement-breakpoint
CREATE TABLE "app"."giving_statement_gifts" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"statement_id" uuid NOT NULL,
	"donation_id" uuid NOT NULL,
	CONSTRAINT "giving_statement_gifts_org_id_statement_id_donation_id_pk" PRIMARY KEY("org_id","statement_id","donation_id")
);
--> statement-breakpoint
ALTER TABLE "app"."giving_statement_gifts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."giving_statement_gifts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."giving_statement_runs" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"financial_year" integer NOT NULL,
	"started_by" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"stopped_by" uuid,
	CONSTRAINT "giving_statement_runs_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "giving_statement_runs_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "giving_statement_runs_end_reason" CHECK ("app"."giving_statement_runs"."end_reason" in ('finished', 'stopped', 'too_old')),
	CONSTRAINT "giving_statement_runs_ended" CHECK (("app"."giving_statement_runs"."ended_at" is null) = ("app"."giving_statement_runs"."end_reason" is null)),
	CONSTRAINT "giving_statement_runs_stopped_by" CHECK (("app"."giving_statement_runs"."end_reason" is not distinct from 'stopped') = ("app"."giving_statement_runs"."stopped_by" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."giving_statement_runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."giving_statement_runs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "app"."giving_statements" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"run_id" uuid,
	"financial_year" integer NOT NULL,
	"person_id" uuid,
	"donation_id" uuid,
	"status" text NOT NULL,
	"status_at" timestamp with time zone NOT NULL,
	"again" boolean DEFAULT false NOT NULL,
	"total_cents" integer,
	CONSTRAINT "giving_statements_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "giving_statements_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "giving_statements_donor" CHECK (num_nonnulls("app"."giving_statements"."person_id", "app"."giving_statements"."donation_id") = 1),
	CONSTRAINT "giving_statements_status" CHECK ("app"."giving_statements"."status" in ('waiting', 'sending', 'sent', 'failed', 'unsure')),
	CONSTRAINT "giving_statements_waiting_run" CHECK ("app"."giving_statements"."status" <> 'waiting' or "app"."giving_statements"."run_id" is not null),
	CONSTRAINT "giving_statements_total" CHECK ("app"."giving_statements"."total_cents" >= 0),
	CONSTRAINT "giving_statements_sent_total" CHECK ("app"."giving_statements"."status" <> 'sent' or "app"."giving_statements"."total_cents" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."giving_statements" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "app"."giving_statements" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A gift's keys restrict: app has no DELETE on app.donations and nothing removes one, and a path that did would have to decide what becomes of the record of a send. Validating the keys can read both tables, whose policies cast the tenant settings to uuid, so a nil scope is set for it (precedent: 0082).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);
--> statement-breakpoint
ALTER TABLE "app"."giving_statement_gifts" ADD CONSTRAINT "giving_statement_gifts_statement_fk" FOREIGN KEY ("org_id","community_id","statement_id") REFERENCES "app"."giving_statements"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."giving_statement_gifts" ADD CONSTRAINT "giving_statement_gifts_donation_fk" FOREIGN KEY ("org_id","community_id","donation_id") REFERENCES "app"."donations"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."giving_statements" ADD CONSTRAINT "giving_statements_run_fk" FOREIGN KEY ("org_id","community_id","run_id") REFERENCES "app"."giving_statement_runs"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."giving_statements" ADD CONSTRAINT "giving_statements_person_fk" FOREIGN KEY ("org_id","community_id","person_id") REFERENCES "app"."persons"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."giving_statements" ADD CONSTRAINT "giving_statements_donation_fk" FOREIGN KEY ("org_id","community_id","donation_id") REFERENCES "app"."donations"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);
--> statement-breakpoint
CREATE INDEX "giving_statement_gifts_donation_idx" ON "app"."giving_statement_gifts" USING btree ("org_id","community_id","donation_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "giving_statement_runs_one_open" ON "app"."giving_statement_runs" USING btree ("org_id","community_id") WHERE "app"."giving_statement_runs"."ended_at" is null;
--> statement-breakpoint
CREATE UNIQUE INDEX "giving_statements_one_queued" ON "app"."giving_statements" USING btree ("org_id","community_id","financial_year","person_id") WHERE "app"."giving_statements"."status" in ('waiting', 'sending');
--> statement-breakpoint
CREATE INDEX "giving_statements_queue_idx" ON "app"."giving_statements" USING btree ("org_id","community_id","run_id","status","status_at","id") WHERE "app"."giving_statements"."status" in ('waiting', 'sending');
--> statement-breakpoint
CREATE INDEX "giving_statements_person_idx" ON "app"."giving_statements" USING btree ("org_id","community_id","person_id","financial_year") WHERE "app"."giving_statements"."person_id" is not null;
--> statement-breakpoint
CREATE INDEX "giving_statements_donation_idx" ON "app"."giving_statements" USING btree ("org_id","community_id","donation_id","financial_year") WHERE "app"."giving_statements"."donation_id" is not null;
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."giving_statement_gifts" AS PERMISSIVE FOR ALL TO public USING ("app"."giving_statement_gifts"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_statement_gifts"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."giving_statement_gifts"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_statement_gifts"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."giving_statement_runs" AS PERMISSIVE FOR ALL TO public USING ("app"."giving_statement_runs"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_statement_runs"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."giving_statement_runs"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_statement_runs"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."giving_statements" AS PERMISSIVE FOR ALL TO public USING ("app"."giving_statements"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_statements"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."giving_statements"."org_id" = current_setting('app.org_id')::uuid and "app"."giving_statements"."community_id" = current_setting('app.community_id')::uuid);
--> statement-breakpoint
-- The default privileges give app SELECT, INSERT, UPDATE and DELETE. A run is only ever ended. A statement keeps its donor and year, and is removed when a run is stopped or it has nothing to state. A gift list is written and removed, never changed.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.giving_statement_runs FROM app;
--> statement-breakpoint
GRANT UPDATE (ended_at, end_reason, stopped_by) ON app.giving_statement_runs TO app;
--> statement-breakpoint
REVOKE UPDATE, TRUNCATE ON TABLE app.giving_statements FROM app;
--> statement-breakpoint
GRANT UPDATE (run_id, status, status_at, again, total_cents) ON app.giving_statements TO app;
--> statement-breakpoint
REVOKE UPDATE, TRUNCATE ON TABLE app.giving_statement_gifts FROM app;
--> statement-breakpoint
-- The due function reads across communities as migrator. As in 0081, the policy applies only while app.org_id is the nil organisation, which the function sets for its own read and clears again.
CREATE POLICY "giving_statement_runs_definer_read" ON "app"."giving_statement_runs" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE FUNCTION app.due_statement_communities(p_limit integer, p_after uuid)
RETURNS TABLE(org_id uuid, community_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'limit must be between 1 and 500';
  END IF;

  PERFORM set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true),
    set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);

  -- A community has at most one run that hasn't ended, so no row repeats.
  RETURN QUERY
  SELECT r.org_id, r.community_id
  FROM app.giving_statement_runs r
  WHERE r.ended_at IS NULL
    AND (p_after IS NULL OR r.community_id > p_after)
  ORDER BY r.community_id
  LIMIT p_limit;

  PERFORM set_config('app.org_id', '', true), set_config('app.community_id', '', true);
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.due_statement_communities(integer, uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.due_statement_communities(integer, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.due_statement_communities(integer, uuid) TO app;
-- Recovery note: expand only. The previous build ignores the three tables and the function, and a run waits until this build is back. The rows hold who was sent a statement: dropping them would let a donor be sent a second one. To undo the feature, a later migration drops the function, then app.giving_statement_gifts, app.giving_statements, app.giving_statement_runs and donations_community_id_unique.