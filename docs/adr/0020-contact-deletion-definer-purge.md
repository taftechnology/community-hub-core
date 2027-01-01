# ADR 0020: Contact deletion through a definer purge function

- Status: accepted (2026-11-22, Abdus Salam)
- Date: 2026-11-22
- Spec: docs/specs/2026-11-22-contact-delete.md
- See also: [ADR 0040](0040-member-self-deletion.md) (a parishioner deletes their own contact at once, through a second definer function, and does not wait 720 hours)
- Amended by: [ADR 0053](0053-pastoral-notes.md) (the purge also erases the contact's pastoral notes)
- Amended by: [ADR 0054](0054-automatic-deletion.md) (point 3: an hourly timer runs the purge, and the contact list, delete and restore no longer do)

## Context

The owner decided that deleting a contact hides it first, that staff with the delete permission can restore it for 30 days, and that after that it is deleted permanently with its group memberships, guardian links, tags, history and life events, keeping audit rows with ids only. Core could not delete a contact at all. Every foreign key to `app.persons` is `ON DELETE RESTRICT` (eight of them), and the `app` role has no `DELETE` on `app.persons`, `app.person_activity`, `app.life_events` or `app.households` (migrations `0005`, `0017`). Architecture §12.4 says retention runs as a scheduled job in the regional service, and that scheduler does not exist yet.

## Decision

1. **Hide, then purge.** `app.persons` gains `deleted_at` and `deleted_by`. A hidden contact is left out of every read and refused by every write. A trigger allows `deleted_at` to be set only to the database's `now()`, or cleared, and never on a minor, so the `app` role cannot back-date a hide.
2. **One `SECURITY DEFINER` function is the only way a contact is deleted.** `app.purge_deleted_persons(p_limit)` is owned by the migrator, runs with `SET search_path = pg_catalog, app`, and has `EXECUTE` revoked from `PUBLIC` and granted to `app`. The `app` role gets no new `DELETE` grant. The function raises without a tenant scope or with a limit outside 1 to 50. It selects adults of the scoped organisation and community hidden for 720 hours or more by the database clock, skips anyone with a user link, a live pending invitation, or a child for whom they are the only guardian, and deletes the dependants explicitly before the persons rows. The tables keep `FORCE ROW LEVEL SECURITY` and the migrator has no `BYPASSRLS`, so the function is tenant-scoped by its own predicates and by RLS.
   - Status note (`docs/specs/2026-12-13-events.md`): migration `0039` redefined `app.purge_deleted_persons` to also delete purged contacts' rows from `app.event_rsvps` before `app.persons` (`event_rsvps_person_fk`, `ON DELETE RESTRICT`); no new decision.
3. **Opportunistic sweep until the scheduler exists.** The API calls the function, at most 50 contacts per run, after a successful contact list, delete or restore in a writable community, in its own transaction. One `people.person.purged` audit event, actor `system`, lists the purged ids.
4. **Fail closed.** Delete is refused for a contact linked to a user account, with a live pending invitation, or who is a child's only guardian. Deleting a child is deferred to `Family Records parity`.

## Consequences

- A community with no contact list, delete or restore keeps a hidden contact past 30 days. The regional scheduler chunk replaces the opportunistic sweep with a scheduled job that calls the same function.
- Any future table with a foreign key to `app.persons` must be handled in the function, or the purge raises. A test reads the catalog and fails on an unhandled foreign key.
- The foreign keys stay `RESTRICT`, so a delete nobody planned is still blocked.
- Purged rows remain in backups until backup retention ends. `identity.invitation_emails` may hold the address of a closed or expired contact invitation until the invitation sweep erases it.
- Unlike Laravel, contacts that are linked to a user, invited, or a child's only guardian cannot be deleted until that is resolved.

## Status note (2026-12-19): children enter the hide and purge path

Approved by the project owner (O2) for `Family Records: children` (spec `docs/specs/2026-12-19-family-records-children.md`), on 2026-12-19. Point 1's "never on a minor" and point 4's "deferred to Family Records parity" no longer apply to children:

- A child is hidden for 720 hours by a Community Admin (`/v1/households/members/minor/delete`). A Community Admin can restore them in that time (`/v1/households/members/minor/restore`), and no one else can see the hidden child.
- After 720 hours, `app.purge_deleted_persons` erases the child with the same dependants as an adult (group memberships, guardian links, tags, activity, life events and event RSVPs). Migration `0055` redefines the function to take children as well.
- Until the child is purged, a hidden child still blocks Delete family (`household_has_children`), keeps the child's last guardian from being deleted or self-deleting (`sole_guardian`), and still counts for the family-label check (`label_contains_child_name`), so a restore is always safe.

## Status note (2026-12-27): a volunteer's check record stays

Migration `0073` redefines `app.purge_deleted_persons` for `Volunteers` ([ADR 0051](0051-volunteer-check-record-outlives-the-contact.md)). The purge erases the contact's volunteer with its documents, but when the volunteer has a check, the check record stays without a link to the contact.

## Status note (2026-12-28): memberships go with the contact

Migration `0075` redefines `app.purge_deleted_persons` for `Membership`. The purge erases the contact's memberships with their terms and their lines in the email log. The record of an online payment stays for 7 years, linked to nobody.

## Status note (2026-12-29): a shop order stays, without the contact

Migration `0078` redefines `app.purge_deleted_persons` for `Commerce`. The purge unlinks the contact's shop orders and erases their phone and note. The order stays for 7 years with the buyer's name and email, as the record of a payment, linked to nobody.

## Status note (2027-01-01): a gift stays, without the contact

Migration `0082` redefines `app.purge_deleted_persons` for gifts by hand ([ADR 0055](0055-gifts-by-hand.md)). The purge clears the contact's link and the note on their gifts. The gift stays for 7 years with the donor's name and email, as before.

## Alternatives considered

- **`DELETE` grants to the `app` role.** Simpler, but any code path could hard-delete any contact of the tenant, visible or not. Rejected.
- **`ON DELETE CASCADE` foreign keys.** Fewer statements in the function, but re-adding the keys under FORCE RLS needs `NOT VALID` (as in `Membership foreign keys`), and a cascade widens every future accidental delete. Rejected.
- **Wait for the regional scheduler.** Would ship hide without purge, a delete that never deletes, against the owner's 30-day rule. Rejected.
