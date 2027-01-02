# Plan: Deleted lists

Spec: docs/specs/2027-01-01-deleted-lists.md
Status: approved (2027-01-02, Abdus Salam)
Slug: deleted-lists

One pull request. Each task is one commit, with its tests first. Sensitive: children's data, tenancy, deletion that can't be undone.

## Tasks

### 1. The columns and the row rule

- Migration 0083, on the six tables: `deleted_at` and `deleted_by` with their check, and the guard trigger (as 0022's).
- `forms_slug_unique` and `volunteers_person_unique` are dropped and made again under the same names as partial unique indexes. The form's system key stays as it is.
- Column grants for records and volunteers. Read policies for `migrator`, with the same condition as 0081's, where a table has none (notices, events, forms).
- A restrictive policy `FOR ALL TO app`, its `USING` and `WITH CHECK` the same, on the six tables and on `event_rsvps`, `event_pictures`, `record_documents`, `volunteer_checks`, `volunteer_documents`, `form_versions`, `form_submissions`, `form_submission_keys`, `form_submission_files` and `form_recipients`.
- `app.due_bulletin_communities`, `app.due_record_communities` and `app.due_volunteer_communities` leave out deleted rows.
- `packages/db`: the helper that sets `app.show_deleted` for one transaction, and the test that lists its callers.
- Tests, as the `app` role: each table hides a deleted row and its parts, and an update or delete of one touches nothing; deleting through the helper works and without it is refused; the setting shows rows only of the same community; it is gone in the next transaction on the same connection; back-dating is refused; the address of a deleted form and the contact of a deleted volunteer can be used again. The longest lists (10,000 enquiries, 1,000 RSVPs) are timed before and after, and the numbers go in the pull request.

### 2. Notices and bulletins, with their routes

- Delete, also in bulk, hides. Deleted list, Restore and Delete now: contract, repository, route, entitlement, permission, read-only communities, support sessions and audit. A deleted bulletin's public copy is queued for removal and drained as now, and its key is cleared. Its file isn't discarded.
- Tests: the website's and the app's readers; a PDF that opens again; a bulletin published, deleted, restored and published again has a new public copy; one that was announced isn't announced again; a deleted scheduled bulletin never comes due.

### 3. Events, with their routes

- The same, with RSVPs and pictures. A waiting broadcast to its RSVPs stops, as now.
- Tests: RSVPs and pictures after a restore, the public and the app's RSVP routes, the contact's activity list.

### 4. Records and volunteers, with their routes

- The same three actions. Reminders, limits and "already a volunteer" leave out deleted ones. Restore counts the one that comes back towards the limit, and refuses while the contact is deleted.
- Tests: documents open again after a restore; the same contact added in between; a contact erased, with and without a check, while the volunteer is in the Deleted list.

### 5. Forms, with their routes

- The same three actions, and `enquiries.view` for a form with enquiries. A child's attachments go at once; the rest stays. System forms can't be deleted, as now.
- Tests: the public form and its upload refuse; enquiries leave the list, the counts, the Dashboard, the export and the contact's page, and come back; a child's key is there after a restore and gone after Delete now; an unused upload isn't released twice; a system form is refused.

### 6. The timer

- `app.due_retention_communities` and six new kinds in the pass. Each uses the function behind Delete now, in batches, with files marked in the same transaction. The 24-month pass over enquiries also sees those of deleted forms.
- Tests: both sides of 720 hours for each kind, a restore at the same moment, two copies of the service, another community, an old enquiry of a deleted form.

### 7. The screens

- "Deleted" in six status filters, Restore, Delete now, the new questions. One shared component.
- Tests: focus after each action, empty and error states, a community switch, a read-only community, a role without the permission.

### 8. Production backups for 30 days

- `infra/regions/au/env/prod.tfvars`: `backup_retention_days = 30`. The check that refuses a production plan below 7 days stays. No apply belongs to this chunk.
- Test: an assert in `cell.tftest.hcl` that `prod.tfvars` says 30 and `staging.tfvars` says 0. Setting either to another value makes it fail.

### 9. Documents

- `architecture.md` §22: 30 days of point-in-time recovery in production, and §12.4: what is erased can stay in a backup that long.
- `architecture.md` §6.3, §12.4 and §15, notes in ADR 0035, 0043 and 0054, the roadmap and `docs/work-split.md`. The `Restore one community` row stays, marked as wanted only if a backup restore is ever asked for.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                    | Change that must make a test fail     |
| ------------------------------------------ | ------------------------------------- |
| Deleted rows are hidden from `app`         | Drop the policy on each table in turn |
| They can't be written either               | Make the policy `FOR SELECT`          |
| The setting lasts one transaction          | Set it for the session                |
| Only named callers may ask                 | Add one                               |
| The rule can't widen the community's rule  | Make it permissive                    |
| Nothing goes before 720 hours              | Use 719                               |
| Files stay until the end                   | Mark them at deletion                 |
| A child's attachment goes at once          | Keep it                               |
| A public copy's key is cleared             | Keep the key                          |
| Nothing comes back published               | Keep the old status                   |
| Delete now and Restore need the same right | Drop the check from each route        |
| A read-only community can't change them    | Mark each route as a read             |

## Migration wave and rollback

One expand wave, 0083. The deployed service deletes rows outright, which still works with the new columns and rules, and it reads the same constraint names. If the new code is rolled back after something was deleted, the item stays hidden by the database, can't be restored, and isn't erased by the timer until the new code returns. If another lane takes 0083 first, this one takes the next number.
