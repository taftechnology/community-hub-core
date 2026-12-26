-- Keep working staff signed in (spec docs/specs/2026-12-25-staff-session-length.md, ADR 0049, plan task 1). Expand only.
--
-- identity.sessions.sessions_absolute_expiry now lets a tenant session hold an absolute expiry or none. The other kinds keep their rule. The code deployed before this change writes null for a tenant session, which is still allowed. No data changes.
--
-- Recovery note: the wider check can stay after a rollback, because older code writes null for a tenant session. Don't put the old check back while a tenant session holds an absolute expiry: it would be refused.
--> statement-breakpoint
ALTER TABLE "identity"."sessions" DROP CONSTRAINT "sessions_absolute_expiry";--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD CONSTRAINT "sessions_absolute_expiry" CHECK ("identity"."sessions"."kind" = 'tenant' or ("identity"."sessions"."kind" in ('operator', 'support')) = ("identity"."sessions"."absolute_expires_at" is not null));
