-- Deleted lists (spec docs/specs/2027-01-01-deleted-lists.md, plan task 1, ADR 0056). Expand only. Six tables gain deleted_at and deleted_by. A restrictive rule for app hides a deleted item, and every row that belongs to one, from reading and writing unless the transaction set app.show_deleted to 'on'. It narrows community_isolation and cannot widen it. An unset or empty setting means no.
-- A row that belongs to an item asks the parent table, where the parent's own rules apply.
ALTER TABLE "app"."forms" DROP CONSTRAINT "forms_slug_unique";--> statement-breakpoint
ALTER TABLE "app"."volunteers" DROP CONSTRAINT "volunteers_person_unique";--> statement-breakpoint
ALTER TABLE "app"."bulletins" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."bulletins" ADD COLUMN "deleted_by" uuid;--> statement-breakpoint
ALTER TABLE "app"."events" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."events" ADD COLUMN "deleted_by" uuid;--> statement-breakpoint
ALTER TABLE "app"."forms" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."forms" ADD COLUMN "deleted_by" uuid;--> statement-breakpoint
ALTER TABLE "app"."notices" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."notices" ADD COLUMN "deleted_by" uuid;--> statement-breakpoint
ALTER TABLE "app"."records" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."records" ADD COLUMN "deleted_by" uuid;--> statement-breakpoint
ALTER TABLE "app"."volunteers" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."volunteers" ADD COLUMN "deleted_by" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "forms_slug_unique" ON "app"."forms" USING btree ("org_id","community_id","slug") WHERE "app"."forms"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "volunteers_person_unique" ON "app"."volunteers" USING btree ("org_id","community_id","person_id") WHERE "app"."volunteers"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "app"."bulletins" ADD CONSTRAINT "bulletins_deleted_pair" CHECK (("app"."bulletins"."deleted_at" is null) = ("app"."bulletins"."deleted_by" is null));--> statement-breakpoint
ALTER TABLE "app"."events" ADD CONSTRAINT "events_deleted_pair" CHECK (("app"."events"."deleted_at" is null) = ("app"."events"."deleted_by" is null));--> statement-breakpoint
ALTER TABLE "app"."forms" ADD CONSTRAINT "forms_deleted_pair" CHECK (("app"."forms"."deleted_at" is null) = ("app"."forms"."deleted_by" is null));--> statement-breakpoint
ALTER TABLE "app"."notices" ADD CONSTRAINT "notices_deleted_pair" CHECK (("app"."notices"."deleted_at" is null) = ("app"."notices"."deleted_by" is null));--> statement-breakpoint
ALTER TABLE "app"."records" ADD CONSTRAINT "records_deleted_pair" CHECK (("app"."records"."deleted_at" is null) = ("app"."records"."deleted_by" is null));--> statement-breakpoint
ALTER TABLE "app"."volunteers" ADD CONSTRAINT "volunteers_deleted_pair" CHECK (("app"."volunteers"."deleted_at" is null) = ("app"."volunteers"."deleted_by" is null));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."bulletins" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."bulletins"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on') WITH CHECK ("app"."bulletins"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on');--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."event_pictures" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."event_pictures"."event_id" in (select p.id from app.events p)) WITH CHECK ("app"."event_pictures"."event_id" in (select p.id from app.events p));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."event_rsvps" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."event_rsvps"."event_id" in (select p.id from app.events p)) WITH CHECK ("app"."event_rsvps"."event_id" in (select p.id from app.events p));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."events" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."events"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on') WITH CHECK ("app"."events"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on');--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."form_recipients" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."form_recipients"."form_id" in (select p.id from app.forms p)) WITH CHECK ("app"."form_recipients"."form_id" in (select p.id from app.forms p));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."form_submission_files" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."form_submission_files"."form_id" in (select p.id from app.forms p)) WITH CHECK ("app"."form_submission_files"."form_id" in (select p.id from app.forms p));--> statement-breakpoint
-- form_submission_keys asks with EXISTS where the others use IN. Reading one submission's key, as the code does, took 0.27 ms with EXISTS and 6.7 ms with IN on 10,000 submissions, because IN lists every visible submission first. The others use IN: with EXISTS the enquiry list took 19.9 ms against 9.1 ms. A read of every key at once, which no code does, takes about 7 ms either way.
CREATE POLICY "hide_deleted" ON "app"."form_submission_keys" AS RESTRICTIVE FOR ALL TO "app" USING (exists (select 1 from app.form_submissions p where p.org_id = "app"."form_submission_keys"."org_id" and p.id = "app"."form_submission_keys"."submission_id")) WITH CHECK (exists (select 1 from app.form_submissions p where p.org_id = "app"."form_submission_keys"."org_id" and p.id = "app"."form_submission_keys"."submission_id"));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."form_submissions" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."form_submissions"."form_id" in (select p.id from app.forms p)) WITH CHECK ("app"."form_submissions"."form_id" in (select p.id from app.forms p));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."form_versions" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."form_versions"."form_id" in (select p.id from app.forms p)) WITH CHECK ("app"."form_versions"."form_id" in (select p.id from app.forms p));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."forms" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."forms"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on') WITH CHECK ("app"."forms"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on');--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."notices" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."notices"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on') WITH CHECK ("app"."notices"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on');--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."record_documents" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."record_documents"."record_id" in (select p.id from app.records p)) WITH CHECK ("app"."record_documents"."record_id" in (select p.id from app.records p));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."records" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."records"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on') WITH CHECK ("app"."records"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on');--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."volunteer_checks" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."volunteer_checks"."volunteer_id" in (select p.id from app.volunteers p)) WITH CHECK ("app"."volunteer_checks"."volunteer_id" in (select p.id from app.volunteers p));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."volunteer_documents" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."volunteer_documents"."volunteer_id" in (select p.id from app.volunteers p)) WITH CHECK ("app"."volunteer_documents"."volunteer_id" in (select p.id from app.volunteers p));--> statement-breakpoint
CREATE POLICY "hide_deleted" ON "app"."volunteers" AS RESTRICTIVE FOR ALL TO "app" USING ("app"."volunteers"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on') WITH CHECK ("app"."volunteers"."deleted_at" is null or current_setting('app.show_deleted', true) = 'on');--> statement-breakpoint
-- The functions that name communities and clear old rows run as migrator and read across communities, deleted rows included. bulletins, records and volunteers already have a read policy for it; these three get the condition of 0081.
--> statement-breakpoint
CREATE POLICY "notices_definer_read" ON "app"."notices" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "events_definer_read" ON "app"."events" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY "forms_definer_read" ON "app"."forms" AS PERMISSIVE FOR SELECT TO migrator USING (current_setting('app.org_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
-- app updates these two tables by column (0071, 0072).
GRANT UPDATE (deleted_at, deleted_by) ON app.records TO app;
--> statement-breakpoint
GRANT UPDATE (deleted_at, deleted_by) ON app.volunteers TO app;
--> statement-breakpoint
-- As app.life_events_guard_deleted (0064): deleted only as of now and with who, restored by clearing both. A change that leaves both alone passes, so the functions that erase a contact are not in its way.
CREATE FUNCTION app.deleted_items_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NOT NULL OR NEW.deleted_by IS NOT NULL THEN
      RAISE EXCEPTION 'an item cannot be inserted deleted';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    IF NEW.deleted_at <> now() THEN
      RAISE EXCEPTION 'deleted_at must be set to now()';
    END IF;
    IF NEW.deleted_by IS NULL THEN
      RAISE EXCEPTION 'deleted_by must be set when deleted_at is set';
    END IF;
  ELSIF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    IF NEW.deleted_by IS NOT NULL THEN
      RAISE EXCEPTION 'deleted_by must be cleared when deleted_at is cleared';
    END IF;
  ELSIF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
    OR NEW.deleted_by IS DISTINCT FROM OLD.deleted_by THEN
    RAISE EXCEPTION 'deleted_at and deleted_by change only by deleting and restoring';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.deleted_items_guard() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.deleted_items_guard() TO app;
--> statement-breakpoint
CREATE TRIGGER notices_guard_deleted_insert
  BEFORE INSERT ON app.notices
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER notices_guard_deleted_update
  BEFORE UPDATE OF deleted_at, deleted_by ON app.notices
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER bulletins_guard_deleted_insert
  BEFORE INSERT ON app.bulletins
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER bulletins_guard_deleted_update
  BEFORE UPDATE OF deleted_at, deleted_by ON app.bulletins
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER events_guard_deleted_insert
  BEFORE INSERT ON app.events
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER events_guard_deleted_update
  BEFORE UPDATE OF deleted_at, deleted_by ON app.events
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER records_guard_deleted_insert
  BEFORE INSERT ON app.records
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER records_guard_deleted_update
  BEFORE UPDATE OF deleted_at, deleted_by ON app.records
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER volunteers_guard_deleted_insert
  BEFORE INSERT ON app.volunteers
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER volunteers_guard_deleted_update
  BEFORE UPDATE OF deleted_at, deleted_by ON app.volunteers
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER forms_guard_deleted_insert
  BEFORE INSERT ON app.forms
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
CREATE TRIGGER forms_guard_deleted_update
  BEFORE UPDATE OF deleted_at, deleted_by ON app.forms
  FOR EACH ROW
  EXECUTE FUNCTION app.deleted_items_guard();
--> statement-breakpoint
-- The three functions that name communities with something due are copied from 0063, 0071 and 0072 and leave deleted rows out. Replacing keeps their owner and grants.
CREATE OR REPLACE FUNCTION app.due_bulletin_communities(p_limit integer)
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

  -- The longest overdue first.
  RETURN QUERY
  SELECT b.org_id, b.community_id
  FROM app.bulletins b
  WHERE b.status = 'scheduled'
    AND b.publish_at <= now()
    AND b.deleted_at IS NULL
  GROUP BY b.org_id, b.community_id
  ORDER BY min(b.publish_at), b.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.due_record_communities(p_limit integer, p_after uuid)
RETURNS TABLE(org_id uuid, community_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'limit must be between 1 and 500';
  END IF;

  RETURN QUERY
  SELECT DISTINCT r.org_id, r.community_id
  FROM app.records r
  WHERE r.deleted_at IS NULL
    AND r.closed_as IS NULL
    AND r.reminded_at IS NULL
    AND r.reminder_attempts < 5
    AND (r.reminder_next_at IS NULL OR r.reminder_next_at <= now())
    AND r.remind_on <= v_today + 1
    AND r.due_date >= v_today - 1
    AND (p_after IS NULL OR r.community_id > p_after)
  ORDER BY r.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.due_volunteer_communities(p_limit integer, p_after uuid)
RETURNS TABLE(org_id uuid, community_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'limit must be between 1 and 500';
  END IF;

  RETURN QUERY
  SELECT DISTINCT c.org_id, c.community_id
  FROM app.volunteer_checks c
  JOIN app.volunteers v
    ON v.org_id = c.org_id
   AND v.community_id = c.community_id
   AND v.id = c.volunteer_id
  WHERE v.deleted_at IS NULL
    AND v.status = 'approved'
    AND v.works_with_children
    AND v.person_id IS NOT NULL
    AND c.kind IN ('working_with_children', 'blue_card', 'ochre_card', 'vulnerable_people')
    AND c.result = 'cleared'
    AND c.expires_on <= v_today + 31
    AND c.expired_reminded_at IS NULL
    AND (c.soon_reminded_at IS NULL OR c.expires_on <= v_today)
    AND (p_after IS NULL OR c.community_id > p_after)
  ORDER BY c.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
-- The hourly timer (ADR 0054) deletes for good what has been in a Deleted list for 720 hours, so the communities that hold such a row are named too. The function is 0081's with the six kinds added to the union and nothing else changed. OR REPLACE keeps its owner and grants. The enquiries part reads as migrator, whom the hiding rules do not bind, so an old enquiry of a deleted form names its community as before.
CREATE OR REPLACE FUNCTION app.due_retention_communities(p_limit integer, p_after uuid)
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

  -- The scan scope: the retention read policies apply to it and to nothing else.
  PERFORM set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true),
    set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);

  RETURN QUERY
  SELECT d.org_id, d.community_id
  FROM (
    SELECT p.org_id, p.community_id
    FROM app.persons p
    WHERE p.deleted_at <= now() - interval '720 hours'
      AND NOT EXISTS (
        SELECT 1
        FROM app.user_links ul
        WHERE ul.org_id = p.org_id
          AND ul.community_id = p.community_id
          AND ul.person_id = p.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM app.invitations inv
        WHERE inv.org_id = p.org_id
          AND inv.community_id = p.community_id
          AND inv.person_id = p.id
          AND inv.status = 'pending'
          AND inv.expires_at > now()
      )
      AND NOT EXISTS (
        SELECT 1
        FROM app.guardian_links gl
        JOIN app.persons child
          ON child.org_id = gl.org_id
         AND child.id = gl.child_person_id
        WHERE gl.org_id = p.org_id
          AND gl.community_id = p.community_id
          AND gl.guardian_person_id = p.id
          AND child.is_minor = true
          AND NOT EXISTS (
            SELECT 1
            FROM app.guardian_links other_gl
            JOIN app.persons other_g
              ON other_g.org_id = other_gl.org_id
             AND other_g.id = other_gl.guardian_person_id
            WHERE other_gl.org_id = p.org_id
              AND other_gl.community_id = p.community_id
              AND other_gl.child_person_id = gl.child_person_id
              AND other_gl.guardian_person_id <> p.id
              AND other_g.deleted_at IS NULL
          )
      )

    UNION

    SELECT h.org_id, h.community_id
    FROM app.households h
    WHERE h.deleted_at <= now() - interval '720 hours'
      AND NOT EXISTS (
        SELECT 1
        FROM app.persons m
        WHERE m.org_id = h.org_id
          AND m.community_id = h.community_id
          AND m.household_id = h.id
          AND m.is_minor = true
      )

    UNION

    SELECT le.org_id, le.community_id
    FROM app.life_events le
    WHERE le.deleted_at < now() - interval '720 hours'

    UNION

    SELECT s.org_id, s.community_id
    FROM app.form_submissions s
    WHERE s.submitted_at <= now() - interval '24 months'

    UNION

    SELECT r.org_id, r.community_id
    FROM app.support_requests r
    WHERE r.status = 'closed'
      AND r.closed_at <= now() - interval '24 months'

    UNION

    SELECT c.org_id, c.community_id
    FROM app.certificate_requests c
    WHERE c.status IN ('COMPLETED', 'CANCELLED', 'REJECTED')
      AND c.updated_at <= now() - interval '24 months'

    UNION

    SELECT f.org_id, f.community_id
    FROM app.files f
    WHERE f.status = 'discarded'
      OR (f.status IN ('checked', 'pending') AND f.created_at < now() - interval '24 hours')

    UNION

    SELECT a.org_id, a.community_id
    FROM app.form_submission_files a
    WHERE (a.claimed_at IS NOT NULL AND a.submission_id IS NULL)
      OR (a.claimed_at IS NULL AND a.expires_at <= now())

    UNION

    SELECT n.org_id, n.community_id
    FROM app.notices n
    WHERE n.deleted_at <= now() - interval '720 hours'

    UNION

    SELECT bu.org_id, bu.community_id
    FROM app.bulletins bu
    WHERE bu.deleted_at <= now() - interval '720 hours'

    UNION

    SELECT e.org_id, e.community_id
    FROM app.events e
    WHERE e.deleted_at <= now() - interval '720 hours'

    UNION

    SELECT re.org_id, re.community_id
    FROM app.records re
    WHERE re.deleted_at <= now() - interval '720 hours'

    UNION

    SELECT v.org_id, v.community_id
    FROM app.volunteers v
    WHERE v.deleted_at <= now() - interval '720 hours'

    UNION

    SELECT fo.org_id, fo.community_id
    FROM app.forms fo
    WHERE fo.deleted_at <= now() - interval '720 hours'
  ) d
  WHERE p_after IS NULL OR d.community_id > p_after
  ORDER BY d.community_id
  LIMIT p_limit;

  PERFORM set_config('app.org_id', '', true), set_config('app.community_id', '', true);
END;
$$;
--> statement-breakpoint
-- Recovery note: a code revert leaves this migration in place, and the older build works with it while nothing is deleted. Once items have been deleted the older build still cannot see them, because the database hides them; nothing reappears. To undo the feature, a later migration, after staff have restored or purged every deleted item: drops the hide_deleted policies, the triggers and app.deleted_items_guard(), restores the three due_* functions from 0063, 0071 and 0072 and app.due_retention_communities from 0081, drops the three *_definer_read policies added here, re-creates forms_slug_unique and volunteers_person_unique as constraints, then drops the checks and columns.
