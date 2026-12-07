ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."person_activity" DROP CONSTRAINT "person_activity_kind";--> statement-breakpoint
ALTER TABLE "app"."groups" ADD COLUMN "category" text;--> statement-breakpoint
ALTER TABLE "app"."groups" ADD COLUMN "colour" text DEFAULT 'blue' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."groups" ADD COLUMN "location" "bytea";--> statement-breakpoint
ALTER TABLE "app"."groups" ADD COLUMN "meeting_day" smallint;--> statement-breakpoint
ALTER TABLE "app"."groups" ADD COLUMN "meeting_time" time;--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD COLUMN "detail" jsonb;--> statement-breakpoint
ALTER TABLE "app"."persons" ADD COLUMN "gender" "bytea";--> statement-breakpoint
ALTER TABLE "app"."persons" ADD COLUMN "address" "bytea";--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export'));--> statement-breakpoint
ALTER TABLE "app"."groups" ADD CONSTRAINT "groups_category_len" CHECK ("app"."groups"."category" is null or char_length("app"."groups"."category") between 1 and 60);--> statement-breakpoint
ALTER TABLE "app"."groups" ADD CONSTRAINT "groups_colour" CHECK ("app"."groups"."colour" in ('blue', 'green', 'orange', 'violet', 'pink', 'fuchsia', 'teal', 'amber', 'rose', 'cyan'));--> statement-breakpoint
ALTER TABLE "app"."groups" ADD CONSTRAINT "groups_meeting_day" CHECK ("app"."groups"."meeting_day" is null or "app"."groups"."meeting_day" between 1 and 7);--> statement-breakpoint
ALTER TABLE "app"."groups" ADD CONSTRAINT "groups_meeting_time_day" CHECK ("app"."groups"."meeting_time" is null or "app"."groups"."meeting_day" is not null);--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD CONSTRAINT "person_activity_detail_object" CHECK ("app"."person_activity"."detail" is null or jsonb_typeof("app"."person_activity"."detail") = 'object');--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD CONSTRAINT "person_activity_kind" CHECK ("app"."person_activity"."kind" in ('created', 'tagged', 'untagged', 'guardian_linked', 'guardian_unlinked', 'updated', 'group_added', 'group_removed', 'group_role_changed', 'household_joined', 'household_left', 'life_event_added', 'life_event_updated', 'status_changed'));--> statement-breakpoint
GRANT UPDATE (gender, address) ON app.persons TO app;
