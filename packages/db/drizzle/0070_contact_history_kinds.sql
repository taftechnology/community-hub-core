-- Family and forms on a contact's page (spec docs/specs/2026-12-27-contact-family-and-forms.md, plan task 1). Expand only: person_activity gains the kinds form_submission and newsletter_signed_up.
-- Recovery note: a code revert leaves this migration in place. The old code never writes the new kinds and reads a row of one as a line without detail.
ALTER TABLE "app"."person_activity" DROP CONSTRAINT "person_activity_kind";
--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD CONSTRAINT "person_activity_kind" CHECK ("app"."person_activity"."kind" in ('created', 'tagged', 'untagged', 'guardian_linked', 'guardian_unlinked', 'updated', 'group_added', 'group_removed', 'group_role_changed', 'household_joined', 'household_left', 'life_event_added', 'life_event_updated', 'status_changed', 'event_rsvp', 'life_event_deleted', 'life_event_restored', 'form_submission', 'newsletter_signed_up')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "app"."person_activity" VALIDATE CONSTRAINT "person_activity_kind";