# Plan: Volunteers

Spec: docs/specs/2026-12-27-volunteers.md
Status: approved (2026-12-27, Abdus Salam)
Slug: volunteers

Each task is one commit, test first. The branch starts from a `main` that holds Records. Existing code to follow: Records for the module, routes, files, timer, email and screen (`modules/features/records`, `apps/api/src/records-routes.ts`, `record-reminder-timer.ts`, `apps/admin/src/record*.tsx`); `apps/api/src/forms-contact-port.ts` for finding or making a contact; migration 0070 for the activity kinds; 0065 for the newest text of the two contact-deletion functions.

## Tasks

### 1. Tables, purpose, permission and activity kinds

- New module `modules/features/volunteers`: schema, manifest (feature `module.volunteers`, permission `volunteers.manage`, data classes).
- `volunteers.manage` in the three permission lists and on `volunteer_coordinator`; `module.volunteers` in the capabilities answer; the purpose `volunteer_document` (restricted, no public copy, PDF, JPEG and PNG, 10 MB) with `module.volunteers` in the purpose's module type, its download name in `files-service.ts` and its `DENIED` entry in `files-routes.ts`.
- `core/people`: activity kinds `volunteer_added`, `volunteer_approved`, `volunteer_rejected`, `volunteer_archived`, with `detail` `{ volunteerId }` only, in the database check, `db/schema.ts`, `activity.ts` and `packages/contracts/src/people.ts`. The entitlement's description stops promising rosters.
- Migration 0072, generated and then finished by hand: three tables; `unique (org_id, community_id, person_id)`; the foreign key to `app.persons` on `(org_id, id)`, `ON DELETE RESTRICT`, as the existing ones; composite foreign keys with the community between the new tables and to `app.files`; the insert itself checks that the contact is a visible adult of the same community; database checks for the result, the kind, the state, and "a cleared check has an expiry date, except a police check, which never has one, and Other, which may"; `UPDATE` by column; `app.due_volunteer_communities`, as `app.due_record_communities`, with its own definer read policy on each table it reads.
- Tests: RLS and FORCE RLS; cross-community keys refused; each database check; a second volunteer for one contact refused; which roles hold the permission.

### 2. When the contact goes

- Migration 0073 redefines `app.purge_deleted_persons` and `app.self_delete_member` from their text in 0065, with the same signatures. A volunteer with no check is deleted, its documents marked discarded. For the others: `person_id`, `birth_date` and `details` become null, the status `archived`, the document rows are deleted and their files marked discarded. The role, the areas and the checks stay. All of this comes before the function's delete from `app.persons`; after it, the foreign key would stop the whole sweep.
- The account-closed email's new sentence, word for word from the spec, for everyone. It needs no answer from the function.
- Tests: both paths, with and without a check, and a sweep that holds both kinds; the kept check still opens; nothing else of the contact is left; another community's volunteer is untouched; the existing tests of both functions pass unchanged.

### 3. Volunteers and checks in the module

- `domain/volunteer.ts`: field rules, age on a day, the kinds that cover children, `checkState(checks, today)`, `mayApprove`, the allowed status changes. No framework code.
- `infrastructure/`: list, read, create, update with the version check, status, identity checked, delete, add and remove a check, open one number. The limit of 1,000 under a lock. Adding a check stores the contact's present name and the volunteer's birth date in `checked_person`.
- The name shown: the contact's while it is visible, otherwise the one on the latest check. A volunteer whose contact is hidden or gone takes no write but Delete.
- Tests: the eighteenth birthday; every check state on its edge days (30 and 31 days left, the expiry day, the day after); two checks of a kind on one day; a renewal in progress keeps the older clearance, a later Not cleared or Not found ends it; approval refused and allowed for each kind; a police check never allows work with children; a change to "Works with children" on an approved volunteer; each status change that isn't allowed; hide (one without a check is not in the list), restore and erase; encrypted columns unreadable in the table; audit rows with ids only.

### 4. Documents in the module

- As Records task 3, with the volunteer in place of the record.

### 5. Routes

- Contracts and `apps/api/src/volunteers-routes.ts`: the fourteen routes, entitlement first, then permission. Create uses `resolveContactIn`, whose source type gains `volunteer_application`, in the same transaction. An email nobody has makes a contact. A match is not changed. Its `none`, and a match whose name differs, answer one 409 for every cause, with one audit row.
- `number` answers one number, `no-store`, and writes one audit row. `/people/activity` leaves the four kinds out for a caller without `volunteers.manage`.
- Every list that names routes, as in Records task 4.
- Tests: the 409 for each cause, with the same body, and nothing of the contact in it; a name that differs only in capitals and spaces is accepted; each route without the entitlement, the permission, in a read-only community and from another community; no support session; a list answer never holds a number.

### 6. The emails

- As Records task 5: `volunteer-reminder-timer.ts`, `mail/ses-volunteer-reminder.ts`, `VOLUNTEER_REMINDERS_ENABLED` and `volunteer_reminders_enabled` in `infra/`, with the asserts run in a scratch probe first.
- The clock is read for each claim. Unlike Records, one claim takes all of a community's due checks and sends one email with their count.
- Tests: as Records, `module.volunteers` missing included, and: a check recorded with 10 days left; a community that was read-only on the day gets the email later; a newer clearance of the same kind stops the older one's email; only approved volunteers who work with children, with a contact that isn't hidden or gone; no name, number or role in the message.

### 7. The Volunteers screen

- `apps/admin/src/volunteers*.tsx`: the list, the form, one volunteer, the check form with a link to each state's page, documents, the Documents tab. Navigation, role labels, capabilities and activity lines.
- Tests as Records task 6. Then the browser check at 1440 and 390 pixels, light and dark.

### 8. Documents

- `architecture.md` (§9, §11.3, §12.1, the two `volunteers.*` rows of §12.2.1, §12.3 point 7: approval is blocked now and rostering when rosters exist, §12.4: the retention period is still open), ADR 0051, status notes in ADR 0020, 0025 and 0040, the staging runbook's rollback note, `docs/roadmap.md` and `docs/work-split.md`.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                            | Change that must make a test fail               |
| -------------------------------------------------- | ----------------------------------------------- |
| Routes need `volunteers.manage`                    | Drop the permission check                       |
| Routes need `module.volunteers`                    | Drop the entitlement check                      |
| No route is open to a support session              | Add one to the list                             |
| A volunteer document has no public copy            | Drop `publicCopy: false`                        |
| An add needs the "no child's details" tick         | Accept an add without it                        |
| Under 18 is refused                                | Drop the age check                              |
| Work with children needs a current check           | Approve without calling `mayApprove`            |
| A cleared check needs its expiry date              | Drop it from the contract; the database refuses |
| A check needs the staff member's confirmation      | Accept a check without it                       |
| The number is encrypted and never in a list        | Add it to the list answer                       |
| Each number view is audited                        | Drop the audit row                              |
| Activity lines need `volunteers.manage`            | Drop the filter                                 |
| Only the check record outlives the contact         | Keep `details` in the two functions             |
| A police check never allows work with children     | Add it to the kinds that cover children         |
| A document's type and size are limited             | Allow a text file                               |
| A document link lasts five minutes                 | Raise the lifetime in `files`                   |
| Every answer is `no-store`                         | Drop the header                                 |
| A contact with another name is not linked or shown | Skip the name comparison                        |
| Nothing is written in a read-only community        | Mark one write route as a read                  |
| The email goes to `volunteers.manage` holders only | Take every active staff member                  |
| A child or a deleted contact is never matched      | Link the hidden contact                         |
| The email names nobody                             | Put the role in the body                        |
| Emails are off unless switched on                  | Default the variable to true                    |
| Organisation and community are in every query      | Drop the community from one `where`             |

## Migration wave

Expand only. 0072 adds tables and widens checks. 0073 replaces two functions; they still do all they did, and the deployed service can call them.

## Rollback

Deploy the version before. The tables and files stay unused and no email goes out. The two functions keep working. Take `volunteers.manage` off custom roles first, as for Records.

## Checks

`pnpm gate`, the volunteers, people, files, access, contracts, db, API and admin suites, `terraform test`, the browser check, one independent check and a separate second review. No staging apply.
