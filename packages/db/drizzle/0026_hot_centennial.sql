CREATE TABLE "identity"."setup_codes" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"code_hash" "bytea" NOT NULL,
	"issued_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"failed_attempts" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "setup_codes_failed_attempts" CHECK ("identity"."setup_codes"."failed_attempts" >= 0 and "identity"."setup_codes"."failed_attempts" <= 5)
);
--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_target";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" DROP CONSTRAINT "second_factor_events_event";--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" DROP CONSTRAINT "second_factor_events_actor_user_id";--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" DROP CONSTRAINT "second_factor_events_operator_event_id";--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD COLUMN "setup_code_accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "identity"."users" ADD COLUMN "setup_code_required_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "identity"."setup_codes" ADD CONSTRAINT "setup_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD CONSTRAINT "sessions_setup_code_accepted_at" CHECK ("identity"."sessions"."setup_code_accepted_at" is null or "identity"."sessions"."kind" = 'second_factor');--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target" CHECK (("identity"."operator_events"."target_user_id" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue')));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue'))) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$'));--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD CONSTRAINT "second_factor_events_event" CHECK ("identity"."second_factor_events"."event" in ('totp_enrolled', 'totp_removed', 'passkey_enrolled', 'passkey_removed', 'backup_codes_generated', 'backup_code_used', 'verify_failed', 'reset_by_admin', 'reset_by_support', 'setup_code_issued', 'setup_code_accepted', 'setup_code_issued_by_support'));--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD CONSTRAINT "second_factor_events_actor_user_id" CHECK (("identity"."second_factor_events"."actor_user_id" is not null) = ("identity"."second_factor_events"."event" in ('reset_by_admin', 'reset_by_support', 'setup_code_issued', 'setup_code_issued_by_support')));--> statement-breakpoint
ALTER TABLE "identity"."second_factor_events" ADD CONSTRAINT "second_factor_events_operator_event_id" CHECK (("identity"."second_factor_events"."operator_event_id" is not null) = ("identity"."second_factor_events"."event" in ('reset_by_support', 'setup_code_issued_by_support')));
--> statement-breakpoint
REVOKE ALL ON TABLE identity.setup_codes FROM identity, PUBLIC, app, platform;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE identity.setup_codes TO identity;
