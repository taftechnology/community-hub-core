CREATE TABLE "platform"."community_suspension_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"community_id" uuid NOT NULL,
	"action" text NOT NULL,
	"reason" text,
	"operator_user_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "community_suspension_events_action" CHECK ("platform"."community_suspension_events"."action" in ('suspend', 'unsuspend')),
	CONSTRAINT "community_suspension_events_reason" CHECK (("platform"."community_suspension_events"."reason" is not null) = ("platform"."community_suspension_events"."action" = 'suspend') and ("platform"."community_suspension_events"."reason" is null or "platform"."community_suspension_events"."reason" in ('non_payment', 'client_request', 'abuse', 'other')))
);
--> statement-breakpoint
CREATE TABLE "platform"."community_types" (
	"key" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"default_vertical_pack" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "community_types_key" CHECK ("platform"."community_types"."key" ~ '^[a-z][a-z0-9-]{1,31}$'),
	CONSTRAINT "community_types_label" CHECK (char_length("platform"."community_types"."label") between 1 and 60),
	CONSTRAINT "community_types_pack" CHECK ("platform"."community_types"."default_vertical_pack" in ('faith-church'))
);
--> statement-breakpoint
INSERT INTO "platform"."community_types" ("key", "label", "default_vertical_pack", "created_at") VALUES ('church', 'Parish / church', 'faith-church', now());--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON platform.community_types FROM platform;--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON platform.community_suspension_events FROM platform;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_action";--> statement-breakpoint
ALTER TABLE "identity"."operator_events" DROP CONSTRAINT "operator_events_ticket";--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD COLUMN "type_key" text DEFAULT 'church' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD COLUMN "vertical_pack" text DEFAULT 'faith-church' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD COLUMN "suspended_reason" text;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD COLUMN "target_organisation_id" uuid;--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD COLUMN "target_community_id" uuid;--> statement-breakpoint
ALTER TABLE "platform"."organisations" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "platform"."community_suspension_events" ADD CONSTRAINT "community_suspension_events_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "platform"."communities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "community_suspension_events_community_id_idx" ON "platform"."community_suspension_events" USING btree ("community_id","occurred_at");--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD CONSTRAINT "communities_type_key_community_types_key_fk" FOREIGN KEY ("type_key") REFERENCES "platform"."community_types"("key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD CONSTRAINT "communities_name_length" CHECK ("platform"."communities"."name" is null or char_length("platform"."communities"."name") between 1 and 120);--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD CONSTRAINT "communities_vertical_pack" CHECK ("platform"."communities"."vertical_pack" in ('faith-church'));--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD CONSTRAINT "communities_suspended_reason" CHECK ("platform"."communities"."suspended_reason" is null or "platform"."communities"."suspended_reason" in ('non_payment', 'client_request', 'abuse', 'other'));--> statement-breakpoint
ALTER TABLE "platform"."communities" ADD CONSTRAINT "communities_suspended_pair" CHECK (("platform"."communities"."suspended_at" is null) = ("platform"."communities"."suspended_reason" is null));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_organisation" CHECK (("identity"."operator_events"."target_organisation_id" is not null) = ("identity"."operator_events"."action" in ('community_create', 'organisation_update', 'community_update', 'community_suspend', 'community_unsuspend', 'billing_reconcile')));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_target_community" CHECK (("identity"."operator_events"."target_community_id" is not null) = ("identity"."operator_events"."action" in ('community_create', 'community_update', 'community_suspend', 'community_unsuspend')));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_action" CHECK ("identity"."operator_events"."action" in ('granted', 'revoked', 'recovery_regrant', 'enrolment_started', 'passkey_registered', 'activated', 'signed_in', 'sign_in_refused', 'signed_out', 'second_factor_reset', 'setup_code_issue', 'community_create', 'organisation_update', 'community_update', 'community_type_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile'));--> statement-breakpoint
ALTER TABLE "identity"."operator_events" ADD CONSTRAINT "operator_events_ticket" CHECK ((("identity"."operator_events"."ticket_reference" is not null) = ("identity"."operator_events"."action" in ('second_factor_reset', 'setup_code_issue', 'community_create', 'community_suspend', 'community_unsuspend', 'billing_reconcile'))) and ("identity"."operator_events"."ticket_reference" is null or "identity"."operator_events"."ticket_reference" ~ '^[A-Za-z0-9-]{3,32}$'));--> statement-breakpoint
ALTER TABLE "platform"."organisations" ADD CONSTRAINT "organisations_name_length" CHECK ("platform"."organisations"."name" is null or char_length("platform"."organisations"."name") between 1 and 120);