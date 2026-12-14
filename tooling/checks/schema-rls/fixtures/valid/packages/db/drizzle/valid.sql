CREATE TABLE app.people (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  display_name text NOT NULL
);

ALTER TABLE app.people ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.people FORCE ROW LEVEL SECURITY;

CREATE TABLE platform.giving_accounts (
  provider_account_id text PRIMARY KEY,
  community_id uuid NOT NULL
);
