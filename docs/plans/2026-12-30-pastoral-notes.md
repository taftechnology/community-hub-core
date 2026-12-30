# Plan: Pastoral notes

Spec: docs/specs/2026-12-30-pastoral-notes.md
Status: approved (2026-12-30, Abdus Salam)
Slug: pastoral-notes

Each task is one commit, test first. The notes live in `modules/core/people`. Existing code to follow: `emergency-contacts.ts` for a restricted, audited read; `life-event` code for sealing under the household or community key (`person-keys.ts`); `modules/features/support` for entries with a writer and a time; Records' routes for the shape of a new route file.

## Tasks

### 1. Table, permission and erasure

- `modules/core/people/db/schema.ts`: `pastoral_notes`, with a check that exactly one of `household_id` and `person_id` is set, and composite foreign keys (`restrict`) on organisation, community and id. `households` and `persons` have only `(org_id, id)` as a key today, so each gains `unique (org_id, community_id, id)`, as `life_events` has.
- `people.pastoral_notes`, last in each list: `CATALOGUE_PERMISSIONS` (`modules/core/access/domain/role.ts`), `CATALOGUE` (`packages/policy/src/decide.ts`), `CAPABILITIES_PERMISSIONS` and the strict capabilities answer (`packages/contracts/src/access.ts`), and the people manifest with the new data classes. Their pinned tests and fixtures change with them (`role.test.ts`, `decide.test.ts`, `access.test.ts`, `manifest.test.ts`). `SUPPORT_PERMISSIONS` stays as it is.
- `packages/db`, migration 0080, generated and then finished by hand: RLS and FORCE RLS, `UPDATE` granted on `body`, `version` and `updated_at` only, `DELETE` granted, the permission check replaced as 0077 does, and `app.purge_deleted_persons`, `app.purge_deleted_households` and `app.self_delete_member` replaced from their newest text, with notes removed before the row they point to. In `app.self_delete_member` that includes the family's own notes, in the branch that erases an emptied family; without it the account can't be closed.
- Tests: RLS and FORCE RLS; neither or both owners refused; another community's family or person refused; each function leaves no note behind and leaves another family's notes alone; the last member of a family with notes can close their account; a restored family or contact still has its notes; the three admin roles hold the permission and no other fixed role does; the foreign-key registries in `minor-reseal-catalog.integration.test.ts`, `purge.integration.test.ts` and `household-purge.integration.test.ts`.

### 2. Notes in the module

- `domain/pastoral-note.ts`: the length rule and its text cleaning (control characters out, line breaks kept).
- `infrastructure/pastoral-notes.ts`: list (50 a page, a stable order by time and id), create, update by the writer with a version check, delete. Each write first locks the household or person row (`FOR UPDATE`), and the 500 limit is counted under that lock. The body is sealed under the household key for a family and the community key for an adult.
- A hidden, erased or child's id answers as an unknown one, decided under that lock.
- Fixtures make families with `createHousehold`: one inserted by hand has no household key.
- The household-key allow-list (`household-key-imports.test.ts`) gains this file.
- Tests: another person's edit is refused and changes nothing; a stale version; the 501st; pages without a gap or a repeat at equal times; a child's id; the text isn't readable in the table; a contact moved to another family keeps their notes; audit rows hold ids only.

### 3. Routes

- `packages/contracts`: strict bodies and answers. `apps/api/src/pastoral-notes-routes.ts`: four routes. Order of checks: session, the strict body, the entitlement (`people.households` for a family, `people.directory` for a contact), `people.view` and `people.pastoral_notes`, then the recovery session (`readSessionFreshness`, as `access-routes.ts` uses it; a fresh second factor is not asked for). `update` and `delete` name the owner too, so that the entitlement is known before the note is read.
- The writer's name: the linked adult contact's name, as the activity list in `people-routes.ts` finds it, else the account name from `readUserProfiles`. "Former staff member" when the writer is no longer an active member of the community; a deactivated one counts as gone. The answer says which, never an email address or a user id.
- Every list that names routes: `__snapshots__/production-routes.txt`, the billing table and count in `index.test.ts`, the staff-session list in `second-factor-gate.integration.test.ts` (sign-in's second factor, not a fresh one) and the write routes in `billing-guard.integration.test.ts`.
- Tests: each route without the permission, with `people.restricted.read` only, without the entitlement, from another community, in a read-only community, in a backup-code session and in a support session; a write without `noChildDetails`; `no-store`; a refused request is audited; no error answer or log line holds the text; an organisation owner, a Community Admin and a custom role with the permission each get in.
- One test file seeds a family and a contact with notes that hold a marker word, calls every family, contact, activity, group, membership, export and app read, and finds neither the word nor a new field.

### 4. The panel

- `apps/admin/src/pastoral-notes.tsx`, used on the family's page and the contact's page. Built from `Panel`, `Field`, `ConfirmDialog` and the existing leave guard.
- Labels in `role-labels.ts`, so the permission can be picked for a custom role, and the permission in `people-access.tsx`.
- Notes are held in the component only. They are cleared on Hide, on a change of family, contact or community, and on sign-out.
- Tests: nothing is requested before "Show notes"; no panel without the permission; an answer that arrives after Hide or for another family is dropped; the confirm box is empty again after a save; typed words kept after "Someone else changed this note"; Edit shown on one's own notes only; a read-only community; focus after add, delete and Hide; axe.
- Then the browser check at 1440 and 390 pixels, light and dark, with a note of 5,000 characters and one long word.

### 5. Documents

- `architecture.md` (the table, permission, class and erasure), status notes in ADRs 0020, 0021 and 0040, `docs/roadmap.md` (row done, snapshot) and `docs/work-split.md`.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                         | Change that must make a test fail                  |
| ----------------------------------------------- | -------------------------------------------------- |
| Routes need `people.pastoral_notes`             | Accept `people.restricted.read` in its place       |
| A support session can't call the routes         | Add one to `SUPPORT_SESSION_ROUTES`                |
| A backup-code session is refused                | Drop the recovery check                            |
| Only the writer edits                           | Drop the writer from the update                    |
| No note on a child                              | Drop the adult check                               |
| A write needs the confirmation                  | Make `noChildDetails` optional                     |
| Every opening is audited                        | Drop the audit call from list                      |
| Queries name the community                      | Drop it from the read, on a connection past RLS    |
| A read-only community can't write               | Mark a write route as a read                       |
| A stale version is refused                      | Drop the version from the update                   |
| 500 notes at most                               | Drop the count                                     |
| A hidden family's notes can't be read           | Drop the hidden check                              |
| The table forces RLS                            | Drop `FORCE` from the migration                    |
| The text is sealed, a family's by household key | Store it as typed; seal it under the community key |
| Each of the three functions removes notes       | Drop the delete from each in turn                  |
| No other answer carries a note                  | Add the notes to the family read                   |

## Migration wave and rollback

One expand wave, 0080. Undo: revert the pull request; the table can stay unused. The three functions go back to their earlier text in a new migration, and until then they also remove notes, which is harmless. The earlier service can't edit a custom role that holds the new permission, as 0077 notes for its own. If another lane takes 0080 first, this one is generated again with the next number.
