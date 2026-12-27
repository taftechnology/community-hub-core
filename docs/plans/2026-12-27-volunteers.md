# Plan: Volunteers

Spec: docs/specs/2026-12-27-volunteers.md
Status: draft
Slug: volunteers

Each task is one commit, test first. The branch starts from a `main` that holds Records. Existing code to follow: Records for the module, routes, files, timer, email and screen (`modules/features/records`, `apps/api/src/records-routes.ts`, `record-reminder-timer.ts`, `apps/admin/src/record*.tsx`); `apps/api/src/forms-contact-port.ts` for finding or making a contact; migrations 0070 and 0056 for the activity kinds and the two contact-deletion functions.

## Tasks

### 1. Tables, purpose, permission and activity kinds

- New module `modules/features/volunteers`: schema, manifest (feature `module.volunteers`, permission `volunteers.manage`, data classes).
- `volunteers.manage` in the three permission lists and on `volunteer_coordinator`; `module.volunteers` in the capabilities answer; the purpose `volunteer_document` (restricted, no public copy, PDF, JPEG and PNG, 10 MB) with its download name and `DENIED` entry.
- `core/people`: activity kinds `volunteer_added`, `volunteer_approved`, `volunteer_rejected`, `volunteer_archived`, with `detail` `{ volunteerId }` only.
- Migration 0072, generated and then finished by hand: three tables; `unique (org_id, community_id, person_id)`; composite foreign keys; database checks for the result, the kind, the state, and "cleared needs an expiry except a police check"; `UPDATE` by column; `app.due_volunteer_communities`, as `app.due_record_communities`, with its own definer read policy on each table it reads.
- Tests: RLS and FORCE RLS; cross-community keys refused; each database check; a second volunteer for one contact refused; which roles hold the permission.

### 2. When the contact goes

- Migration 0073 redefines `app.purge_deleted_persons` and `app.self_delete_member`, starting from their newest text: a volunteer with no check is deleted with its documents; for the others, set `person_id` and `details` to null and the status to `archived`, delete the document rows and mark their files discarded. `identity`, the role, the areas and the checks stay.
- The account-closed email gains one sentence, only when a volunteer record stayed.
- Tests: both paths, with and without a check; the check record can still be opened; nothing else of the contact is left; another community's volunteer is untouched; the existing tests of both functions pass unchanged.

### 3. Volunteers and checks in the module

- `domain/volunteer.ts`: field rules, age on a day, `checkState(checks, today)`, `mayApprove`. No framework code.
- `infrastructure/`: list, read, create, update with the version check, status, identity checked, delete, add and remove a check, open one number. The limit of 1,000 under a lock. Adding a check writes the contact's present name into `identity`.
- A volunteer whose contact is hidden or gone shows the name in `identity`.
- Tests: the eighteenth birthday; every check state on its edge days (30 and 31 days left, the expiry day, the day after); newest of a kind counts, also for two on one day; approval refused and allowed for each kind; a police check never allows work with children; a change to "Works with children" on an approved volunteer; encrypted columns unreadable in the table; audit rows with ids only.

### 4. Documents in the module

- As Records task 3, with the volunteer in place of the record.

### 5. Routes

- Contracts and `apps/api/src/volunteers-routes.ts`: the fifteen routes, entitlement first, then permission. Create finds or makes the contact in the same transaction; a matched contact is not changed, a child is never matched, and the answer doesn't say whether one was found.
- `number` answers one number, `no-store`, and writes one audit row. `/people/activity` leaves the four kinds out for a caller without `volunteers.manage`.
- Every list that names routes, as in Records task 4.
- Tests: each route without the entitlement, the permission, in a read-only community and from another community; no support session; a list answer never holds a number.

### 6. The emails

- As Records task 5: `volunteer-reminder-timer.ts`, `mail/ses-volunteer-reminder.ts`, `VOLUNTEER_REMINDERS_ENABLED` and `volunteer_reminders_enabled` in `infra/`, with the asserts run in a scratch probe first.
- The clock is read for each claim. All of a community's checks due that day are claimed together and sent as one email with a count.
- Tests: as Records, and: a newer check of the same kind stops the older one's email; only approved volunteers who work with children; no name, number or role in the message.

### 7. The Volunteers screen and the Dashboard card

- `apps/admin/src/volunteers*.tsx`: the list, the form, one volunteer, the check form with a link to each state's page, documents, the Documents tab. Navigation, role labels, capabilities, activity lines and the Dashboard card.
- Tests as Records task 6. Then the browser check at 1440 and 390 pixels, light and dark.

### 8. Documents

- `architecture.md` (§9, §11.3, §12.1, §12.3 point 7, §12.4), ADR 0051, status notes in ADR 0020, 0025 and 0040, the staging runbook's rollback note, `docs/roadmap.md` and `docs/work-split.md`.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                                     | Change that must make a test fail               |
| ----------------------------------------------------------- | ----------------------------------------------- |
| Routes need `volunteers.manage`                             | Drop the permission check                       |
| Routes need `module.volunteers`                             | Drop the entitlement check                      |
| No route is open to a support session                       | Add one to the list                             |
| A volunteer document has no public copy                     | Drop `publicCopy: false`                        |
| An add needs the "no child's details" tick                  | Accept an add without it                        |
| Under 18 is refused                                         | Drop the age check                              |
| Work with children needs a current check                    | Approve without calling `mayApprove`            |
| A cleared check needs its expiry date                       | Drop it from the contract; the database refuses |
| A check needs the staff member's confirmation               | Accept a check without it                       |
| The number is encrypted and never in a list                 | Add it to the list answer                       |
| Each number view is audited                                 | Drop the audit row                              |
| Activity lines need `volunteers.manage`                     | Drop the filter                                 |
| The check record outlives the contact, and the rest doesn't | Keep `details` in the two functions             |
| The email names nobody                                      | Put the role in the body                        |
| Emails are off unless switched on                           | Default the variable to true                    |
| Organisation and community are in every query               | Drop the community from one `where`             |

## Migration wave

Expand only. 0072 adds tables and widens checks. 0073 replaces two functions; they still do all they did, and the deployed service can call them.

## Rollback

Deploy the version before. The tables and files stay unused and no email goes out. The two functions keep working. Take `volunteers.manage` off custom roles first, as for Records.

## Checks

`pnpm gate`, the volunteers, people, files, access, contracts, db, API and admin suites, `terraform test`, the browser check, one independent check and a separate second review. No staging apply.
