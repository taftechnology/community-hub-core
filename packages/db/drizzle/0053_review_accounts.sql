CREATE TABLE "identity"."review_accounts" (
	"app_key" text PRIMARY KEY NOT NULL,
	"community_id" uuid NOT NULL,
	"email_bidx" "bytea" NOT NULL,
	"code_hash" "bytea" NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "review_accounts_app_key" CHECK ("identity"."review_accounts"."app_key" ~ '^[a-z0-9-]{3,40}$'),
	CONSTRAINT "review_accounts_email_bidx_len" CHECK (octet_length("identity"."review_accounts"."email_bidx") = 32),
	CONSTRAINT "review_accounts_code_hash_len" CHECK (octet_length("identity"."review_accounts"."code_hash") = 32)
);
--> statement-breakpoint
REVOKE DELETE, TRUNCATE ON identity.review_accounts FROM identity;
--> statement-breakpoint
REVOKE ALL ON identity.review_accounts FROM app, platform, PUBLIC;
--> statement-breakpoint
-- Recovery note: expand only. The table is new and unused by the code deployed before this change. To undo it: DROP TABLE identity.review_accounts. The row holds only an address index and a code hash, so nothing is lost that cannot be set again with the review-account one-off.
