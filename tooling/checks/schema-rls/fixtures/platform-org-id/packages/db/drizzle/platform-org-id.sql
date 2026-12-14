CREATE TABLE app.people (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  display_name text NOT NULL
);

ALTER TABLE app.people ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.people FORCE ROW LEVEL SECURITY;

-- Platform tables are region-scoped and have no org_id (AGENTS.md section 1, rule 2).
CREATE TABLE "platform"."giving_accounts" (
  "provider_account_id" text PRIMARY KEY NOT NULL,
  "org_id" uuid NOT NULL,
  "community_id" uuid NOT NULL
);
