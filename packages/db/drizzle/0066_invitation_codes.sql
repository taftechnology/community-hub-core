-- Invitation codes (spec docs/specs/2026-12-26-setup-code-resets-invitees.md, plan task 1). Expand only.
--
-- identity.invitation_emails gains the HMAC of the invitation code and its wrong tries. The code deployed before this change writes neither: its rows have no code and 0 tries. Nothing ties code_hash to closed_at, because a task still running that code closes a row without erasing the code.
--> statement-breakpoint
ALTER TABLE "identity"."invitation_emails" ADD COLUMN "code_hash" "bytea";--> statement-breakpoint
ALTER TABLE "identity"."invitation_emails" ADD COLUMN "code_failed_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "identity"."invitation_emails" ADD CONSTRAINT "invitation_emails_code_hash_len" CHECK ("identity"."invitation_emails"."code_hash" is null or octet_length("identity"."invitation_emails"."code_hash") = 32);--> statement-breakpoint
ALTER TABLE "identity"."invitation_emails" ADD CONSTRAINT "invitation_emails_code_failed_attempts" CHECK ("identity"."invitation_emails"."code_failed_attempts" >= 0 and "identity"."invitation_emails"."code_failed_attempts" <= 5);--> statement-breakpoint
ALTER TABLE "identity"."invitation_emails" ADD CONSTRAINT "invitation_emails_code_live" CHECK ("identity"."invitation_emails"."code_hash" is null or "identity"."invitation_emails"."code_failed_attempts" < 5);
--> statement-breakpoint
-- The identity role holds UPDATE on named columns only (0019).
GRANT UPDATE (code_hash, code_failed_attempts) ON identity.invitation_emails TO identity;
--> statement-breakpoint
-- Recovery note: expand only. The code deployed before this change ignores both columns, and its inserts take their defaults. A later migration drops invitation_emails_code_live, invitation_emails_code_failed_attempts and invitation_emails_code_hash_len, then the two columns, only after no running code reads or writes them.
