# Plan: Deleted lists

Spec: docs/specs/2027-01-01-deleted-lists.md
Status: draft
Slug: deleted-lists

One pull request. Each task is one commit, with its tests first. Sensitive: children's data, tenancy, deletion that can't be undone.

## Tasks

### 1. The columns and the row rule

- Migration 0083: `deleted_at` and `deleted_by` on the six tables with their check, the guard trigger (as 0022's), partial unique indexes for `forms.slug` and `volunteers.person_id`, column grants for records and volunteers, and the restrictive policies `TO app` on the six tables and on `event_rsvps`, `event_pictures`, `record_documents`, `volunteer_checks`, `volunteer_documents`, `form_versions`, `form_submissions`, `form_submission_keys` and `form_recipients`.
- `packages/db`: the helper that sets `app.show_deleted` for one transaction, and the test that lists its callers.
- `app.due_record_communities` and `app.due_volunteer_communities` leave out deleted rows.
- Tests, as the `app` role: each table hides a deleted row and its parts; the setting shows them only in the same community; it is gone in the next transaction on the same connection; back-dating is refused. The longest lists (10,000 enquiries, 1,000 RSVPs) are timed before and after, and the numbers go in the pull request.

### 2. Notices, bulletins and events

- Delete hides; list of deleted, restore, delete now. Public copies come down at once, files stay. Announcements are withdrawn as today. A restored item is off or a draft.
- Tests: the website's and the app's readers, the RSVPs and pictures after a restore, a PDF that opens again, and an item that was announced before.

### 3. Records and volunteers

- The same three actions. Reminders skip deleted ones. Limits and "already a volunteer" count only the others. Restore refuses a hidden contact.
- Tests: documents open again after a restore; the same contact added in between; an erased contact's volunteer in the Deleted list.

### 4. Forms

- The same three actions. A child's attachments go at once; the rest stays. The ready-made forms and the address check look only at forms that aren't deleted.
- Tests: the public form and its upload refuse; enquiries leave the list, the counts, the Dashboard, the export and the contact's page, and come back; a child's key is there after a restore and gone after the end; 24 months still counts.

### 5. The timer

- `app.due_retention_communities` and six new kinds in the pass, with files marked in the same transaction.
- Tests: both sides of 720 hours for each kind, a restore at the same moment, two copies of the service, another community.

### 6. Routes

- Contracts, routes, permissions, read-only communities, support sessions, audit.
- Tests: each permission alone, `enquiries.view` for a form with enquiries, strict bodies, audit rows and log lines without personal data.

### 7. The screens

- "Deleted" in six status filters, Restore, Delete now, the new questions. One shared component.
- Tests: focus after each action, empty and error states, a community switch, a read-only community.

### 8. Documents

- `architecture.md` §6.3, §12.4 and §15, notes in ADR 0043 and 0054, the roadmap, `docs/work-split.md`.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                    | Change that must make a test fail     |
| ------------------------------------------ | ------------------------------------- |
| Deleted rows are hidden from `app`         | Drop the policy on each table in turn |
| The setting lasts one transaction          | Set it for the session                |
| Only named callers may ask                 | Add one                               |
| The rule can't widen the community's rule  | Make it permissive                    |
| Nothing goes before 720 hours              | Use 719                               |
| Files stay until the end                   | Mark them at deletion                 |
| A child's attachment goes at once          | Keep it                               |
| Nothing comes back published               | Keep the old status                   |
| Delete now and Restore need the same right | Drop the check from each route        |
| A read-only community can't change them    | Mark each route as a read             |

## Migration wave and rollback

One expand wave, 0083. The deployed service deletes rows outright, which still works with the new columns and rules. If the new code is rolled back after something was deleted, the item stays hidden by the database and isn't erased by the timer until the new code returns. If another lane takes 0083 first, this one takes the next number.
