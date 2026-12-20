# Plan: Family Records: children

Spec: docs/specs/2026-12-19-family-records-children.md
Status: approved (2026-12-19, Adnan Bin Hossen)

Branch `feat/2026-12-19-family-records-children`. One commit per task, test first.
Implementer: Haiku, a fresh session per task. Reviewer agent: Opus, which reviews each task by diff and runs the pins itself. The independent plan check and the PR's second review: Sonnet.

Migration wave: one expand migration (Task 1). No contract step.

Rollback: revert the PR. The migration adds no column. Its rollback SQL is written in a comment block at the top of the migration file. It:

- recreates `persons_before_update` from 0023;
- recreates `purge_deleted_persons` from 0045 (the last body; 0052 does not redefine it);
- drops the life-events trigger;
- revokes the two new column grants.
  Before rolling back, restore or purge every hidden child. The old purge skips minors, so a hidden child would never be erased (the 720-hour promise in architecture §12.2 would lapse), and would keep blocking Delete family.

## Rules for every task

- Read the spec sections the task names. Never read or print a real email, hostname, secret, ARN or id. Use synthetic data only.
- Test first. Write the test, run it, and see it fail (tee the log). Then write the code and see it pass (tee the log).
- For each pin the task owns, apply the weakening once, see the named test fail, restore the source, and log it. Never commit a weakened tree.
  - A weakening of the migration SQL needs the test database rebuilt from `packages/db/drizzle`: edit, rebuild, run, restore, rebuild.
- Trigger and privilege tests assert the trigger's own message text (for example `/cannot change household of a minor/`), never a bare `rejects.toThrow()`. Otherwise a missing grant or a check constraint passes them for the wrong reason.
- Lock tests detect waiting through `pg_blocking_pids` or `pg_stat_activity.wait_event_type = 'Lock'`, never with `setTimeout` or a sleep.
- Every new query on `app` tables names `org_id` and `community_id` from the transaction scope, and never takes them from the request. RLS hides other tenants anyway, so the reviewer checks this by reading. Result tests with two organisations, and with another community in the same organisation, prove the outcome.
- Errors never carry SQL text, a constraint name, a name or a value. A unique violation is caught in a savepoint (as in `guardian.ts`) and mapped to a code.
- Checks before each commit: `pnpm exec prettier --check .`, `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, and the affected package tests. At the end of the task, run the full `pnpm gate`. Two failures are known and allowed on Windows only: the drizzle ENOENT and the image-publish symlink EPERM.
- Stop and report, and do not improvise, if the plan is wrong, if a step fails twice, or if you need a file, migration, dependency, Dockerfile, workflow or Terraform change the task does not name.
- Every new exported people or groups function gets its row in that module's `function-sweep.integration.test.ts`, in the same commit.
- Each audit action and purpose is registered (`defineAuditAction`, `defineAuditPurpose` in `modules/core/people/public/index.ts`) in the task that first writes it. The audit writer throws on an unregistered one.

## Task 1: Migration 0055, grants, triggers, purge, re-seal list, catalog tests

Must not break: an adult's update, move, hide and purge behave exactly as before.

Files:

- `packages/db/drizzle/0055_*.sql` (generated name; written as 0054 and renumbered at PR time because main took 0054_member_rsvp_source), plus `meta/0055_snapshot.json` and the journal entry.
- `modules/core/people/infrastructure/minor-reseal.ts` (new). It holds one exported constant:
  - persons sealed columns: `given_name_restricted`, `family_name_restricted`, `date_of_birth`, `email`, `phone`, `gender`, `address`;
  - persons index columns: `email_bidx`, `phone_bidx`;
  - life_events sealed columns: `event_type`, `event_date`, `place`, `notes`. Use the real column names from 0017.
- `modules/core/people/infrastructure/privileges.integration.test.ts`: move the two names from "forbidden" to "granted", and add the trigger tests.
- `modules/core/people/infrastructure/purge.integration.test.ts`.
- `modules/core/people/infrastructure/minor-reseal-catalog.integration.test.ts` (new).

Not changed: `drizzle.schema.ts` and the module schema files (no new column); `self_delete_member` (its sole-guardian check already counts hidden children, 0052 lines 87-110); the manifest; the Dockerfile.

Do:

- Grant `app` UPDATE on `persons.given_name_restricted` and `persons.family_name_restricted`. `gender` and `address` are already granted (0028).
- `persons_before_update`, from 0023:
  - A plain change of a minor's `household_id` keeps raising `cannot change household of a minor`.
  - A change is allowed only when the two checks below hold. Each check has its own message, so its test can name it:
    - Distinct check: every non-NULL sealed column and every non-NULL `*_bidx` is IS DISTINCT FROM its old value. Message `minor move: column not re-sealed`.
    - Header check: for every non-NULL sealed column, `substring(col from 2 for 16) = uuid_send(<new household's household_keys.id>)`, read in scope. Message `minor move: wrong household key`. The header layout is byte 0 the version, bytes 1-16 the key id (`packages/crypto/src/envelope.ts`); write that in a comment.
  - A minor's `deleted_at` follows the adult rules (`= now()`, with `deleted_by` set). Restore follows the adult rules too. Remove the `cannot set deleted_at on a minor` branch.
- A new trigger on `app.life_events`, BEFORE UPDATE OF the four sealed columns, for rows whose person is a minor. Every non-NULL header must equal the child's current household key. Message `minor life event: wrong household key`. It is a backstop: a move that skips life events entirely is caught by the catalog and open-with-new-key tests (pins 8 and 22).
- `purge_deleted_persons`, from 0045:
  - Minors are purged after 720 hours with the same deletes (group_members, guardian_links, person_tag_links, person_activity, life_events, event_rsvps, form_submissions, invitations).
  - Unchanged: `FOR UPDATE SKIP LOCKED`, the limit, the adult skips (linked contact; sole guardian of a child). The sole-guardian skip still counts a hidden child, so a hidden adult guardian of a hidden child stays until the child is purged.
  - The function stays SECURITY DEFINER, because `app` has no DELETE on life_events.
- Catalog test:
  - every `bytea` column of `app.persons` and `app.life_events` (from `information_schema.columns`) is either in the re-seal constant (sealed or index) or in a short named "not household-sealed" list with a reason;
  - every foreign key to `app.persons` (from `pg_constraint`) is in the purge's handled list, itself a constant in the test.

Pins: 1–9, 38, 55.

## Task 2: Contracts

Must not break: the existing household, people and View schemas keep accepting what they accept today.

Files: `packages/contracts/src/households.ts` and `households.test.ts`; `packages/contracts/src/people.ts` and `people.test.ts` (View fields). There is no OpenAPI file in the repo, so there is nothing to regenerate.

Do:

- Strict Zod bodies for `minor/update`, `minor/move`, `minor/delete` and `minor/restore`. Each takes `personId` and `version`.
  - `update` takes the seven optional fields and `clear`, a subset of email, phone, gender and address. It refuses a body with no field and no clear, and a field that is also in `clear`.
  - `move` takes `targetHouseholdId` and `guardianId`.
- The household read gains `version` per child and `deletedChildren: {personId, version, deletedAt, purgeAfter}[]`. Neither carries a name.
- The View field enum gains `gender` and `address`.
- The error body schema `{code}` takes the six codes.

Pins: 10, 11.

## Task 3: Edit a child; View gender and address

Must not break: no child value appears in a log, an error, a response or an audit row. Add-minor still refuses gender and address.

Files:

- `modules/core/people/infrastructure/minor-update.ts` (new) and `minor-update.integration.test.ts`
- `minor-field.ts` (open gender and address) and `minor-field.integration.test.ts`
- `modules/core/access/infrastructure/minor-view.ts` and its integration test
- `error.ts` (codes `same_household`, `duplicate_contact`, `version_conflict`)
- `label-check.ts` (comment only)
- `modules/core/people/public/index.ts`: export, and register `people.minor.updated`
- the people `function-sweep.integration.test.ts`

Do: `updateMinor(tx, kms, keyArn, {personId, version, fields, clear, actorUserId, now})`.

- Lock the household FOR SHARE with `lockVisibleHousehold` (`household-lock.ts`), then the child FOR UPDATE. Refuse 404 (`not_found`) if the child is hidden, missing or an adult. Refuse `version_conflict` on a version mismatch.
- A field left out keeps its value. Only `clear` removes one.
- A date of birth at 18 or over: `invalid_date`. A valid date also sets `birthday_md` and `age_basis = 'date_of_birth'`.
- A new given name runs the label check. The family label is opened under the household key with `openField` (`household.ts`, AAD `people.household_label`). `label-check.ts` already counts hidden children (no `deleted_at` filter), which is correct (O2): say so in its comment.
- Seal under the household key, and recompute `email_bidx` and `phone_bidx` with the household index key. A clash (only possible against another child of the same family; an adult uses the community index) gives `duplicate_contact`.
- Every accepted save raises the version, even when nothing changes. Write the audit row `people.minor.updated` (child id only).
- View opens `gender` and `address` with the same fresh check, consume and audit as the other fields.

Pins: 12–19, 56, 57.

## Task 4: Move a child (re-seal)

Must not break: the move returns ids only and logs nothing. It never imports `minor-field.js` (pin 41).

Files:

- `modules/core/people/infrastructure/minor-move.ts` (new) and `minor-move.integration.test.ts`
- `life-event.ts`: export its `seal` and `openField` helpers, or use the ones in `person.ts`
- `guardian.ts`: only to export a link-delete helper without the last-guardian rule
- `modules/core/people/public/index.ts`: export, and register `people.minor.moved`
- the people `function-sweep.integration.test.ts`
- `modules/core/people/infrastructure/household-key-imports.test.ts` (new static pin, with must-fail fixtures). Only these files may import `householdFieldKeys` or `derivePersonFieldKeys`: `person-keys.ts`, `household.ts`, `label-check.ts`, `life-event.ts`, `minor-field.ts`, `emergency-contacts.ts`, `household-list.ts`, `person.ts`, `update-person.ts`, `minor-update.ts`, `minor-move.ts`. This replaces the spec's sentence about an existing allow-list test, which does not exist; Task 10 corrects the spec.

Do: `moveMinor(tx, kms, keyArn, {personId, version, targetHouseholdId, guardianId, actorUserId})`.

- Read the child's household unlocked. Then lock both households FOR NO KEY UPDATE in ascending id order. Then lock the child FOR UPDATE, then the guardian FOR SHARE.
  - A comment explains why child-then-guardian is safe here, although `guardian.ts` uses guardian-then-child: the target guardian has no link to this child, so no cycle can form.
- Re-read the child. Refuse `version_conflict` if their household or version changed.
- Refusals, as in the spec's table:
  - `same_household`;
  - 404 for a missing, deleted, other-community or other-organisation target;
  - `invalid_guardian` for a guardian who is not a live adult of the target, including one from another community or organisation;
  - `label_contains_child_name`;
  - `duplicate_contact`.
- Open every non-NULL sealed field with the old family key and seal it with the new one. Recompute both blind indexes with the new family's index key.
- Re-seal every life event of the child (AAD row id = the event id), and raise each event's `version`.
- One UPDATE of the person: `household_id` and every sealed and index column together. Then the life events.
- Insert the new guardian link with default rights (consent, view). Then delete every old link, without the last-guardian rule. Write one `people.guardian.unlinked` per removed link.
- Audit `people.minor.moved`: child, old family, new family and new link ids.

Pins: 20–28.

## Task 5: Delete and restore a child

Must not break: an adult's hide and restore. No name in the deleted list.

Files:

- `modules/core/people/infrastructure/minor-delete.ts` (new) and its integration test
- `household.ts` and `child-labels.ts`: `version` per child; a new `listDeletedChildren` reader (ids and dates only)
- `modules/core/people/public/index.ts`: exports, and register `people.minor.deleted` and `people.minor.restored`
- the people `function-sweep.integration.test.ts`

Do:

- `hideMinor` and `restoreMinor`. Both lock the household FOR SHARE, then the child FOR UPDATE, check the version, and set or clear `deleted_at` and `deleted_by` the adult way. Then audit.
- A restore is allowed even when every guardian is hidden.
- The household-delete answer stays `household_has_children` for everyone. The route (Task 7) picks the wording from whether `deletedChildren` is non-empty, so the repository needs no new flag.

Pins: 29–32, 58.

## Task 6: Hidden children and the four new child columns in every reader

Must not break: every existing reader's answer for adults.

Files:

- `guardian.ts`: the unlink child lock gains `deleted_at is null`, so a hidden child's link answers 404 for everyone.
- `modules/core/access/infrastructure/access-facts.ts`: `guardianLinkChildIsMinor` and the comment at lines 112-113, rewritten.
- `apps/api/src/household-routes.ts`: the unlink handler only, if its answer changes.
- The existing minor sweeps gain a child with email, phone, gender and address set:
  - `modules/core/people/infrastructure/function-sweep.integration.test.ts`
  - `apps/api/src/minor-sweep.integration.test.ts`
  - `modules/features/groups/infrastructure/function-sweep.integration.test.ts`
- `modules/core/people/infrastructure/minor-column-readers.test.ts` (new static pin, with a must-fail fixture). Each query that selects `email`, `phone`, `gender` or `address` for decryption has `is_minor = false`, or opens under the household key. Readers:
  - `person.ts` (readPerson)
  - `list-persons.ts`
  - `linked-contacts.ts`
  - `roster-contacts.ts`
  - `apps/api/src/forms-contact-port.ts`
  - `access-routes.ts` (users list)
  - `events-public-routes.ts`
  - `find-adult*`
  - `duplicate-holder.ts`
  - `adultAddressInUse`

Do: must-fail tests for a hidden child, one per reader:

- `listDeletedPersons`
- people restore and status (404)
- life-event list, create and update
- group member list and roster export
- unlink (404)
- the users-list minor flag
- the sole-guardian rule for hide and for self-delete

Most readers are already filtered: `list-persons.ts:606`, `child-labels.ts:41`, `household.ts:299`, `roster-names.ts:89`, `minor-field.ts:148`, `access-facts.ts`, `minor-view.ts:140`. Their tests pass at once; do not change those files. Only unlink needs a source change.

Pins: 33–37.

## Task 7: API routes

Must not break: add-minor, link and unlink keep their present gate order and their empty-body error mapping.

Files:

- `apps/api/src/household-routes.ts`, `household-routes.integration.test.ts` and `household-routes.test.ts`
- `apps/api/src/minor-view-routes.ts` and its test (gender, address)
- `apps/api/src/__snapshots__/production-routes.txt` (four new routes)
- `apps/api/src/route-seams.test.ts`
- `apps/api/src/minor-sweep.integration.test.ts`: one entry per new route, with a seeded child

Do:

- Four POST routes. Each one:
  - checks the role first: 403, and a `people.permission.denied` row naming the community;
  - then parses the body;
  - then calls the repository;
  - uses entitlement `people.households` and billing `write`, and answers with `no-store`.
- A new `statusForMinorWrites` mapper, used only by these four routes: `{code}` JSON bodies for `same_household` (422), `invalid_guardian` (422), `invalid_date` (422), `label_contains_child_name` (422), `duplicate_contact` (409) and `version_conflict` (409); an empty 404 for `not_found`.
- 404 bodies and headers are byte-equal for a child id, a missing id, an adult id and another organisation's id.
- The household read adds `version`, and `deletedChildren` for a Community Admin only. Others get no `deletedChildren` key.
- The household-delete wording: when the answer is `household_has_children` and the caller is a Community Admin with a hidden child, the response body carries `{code, hiddenChild: true}`. Everyone else gets `{code}` only.
- Run `sweepDeletedHouseholds` and the person purge after child delete, restore and the household read. Those calls go in `household-routes.ts`.

Pins: 39–45, 59.

## Task 8: Add a child to a group

Must not break: a non-admin's batch, and group create, behave exactly as before.

Files:

- `modules/features/groups/infrastructure/members.ts`: `addMembers` takes a `childView` input instead of the hard-coded `"presence"` at line 253, sets a real `isMinor`, and never calls `recordPersonActivity` for a child.
- `minor-members.integration.test.ts` and `members-batch.integration.test.ts`
- `modules/features/groups/infrastructure/function-sweep.integration.test.ts`, and the `addMembers` row in the people function-sweep
- `modules/features/groups/public/index.ts`, if the type moves
- `apps/api/src/groups-routes.ts` (add-member route only) and `groups-routes.integration.test.ts`. It is already on the pin-42 allow list, so that list does not change.

Do:

- The add-member route passes `childView: isAdmin ? "admin" : "presence"`. Children are allowed in the batch only with "admin".
- A non-admin, a hidden child, or a child of another community makes the whole batch answer 404 `person_not_found`.
- A group from another community answers 404.
- Group create's `memberIds` stays adults only.

Pins: 46–49.

## Task 9: Admin UI

Must not break: existing family and group screens, and the proof harness journeys.

Files:

- `apps/admin/src/family-records.tsx` and `family-records.test.tsx`
- `apps/admin/src/groups.tsx` and `groups.test.tsx`
- the admin View field list. First grep `tooling/proof` and the open PRs for the button names. Use distinct accessible names: "Edit child", "Move child", "Delete child", "Restore child".

Do:

- Child actions are shown when `roles.communityAdmin` is true (drop `canManage` for them).
- Edit dialog: empty fields with "Leave empty to keep", and a Clear checkbox for email, phone, gender and address. An empty save is refused in the form.
- Move: family search, then the guardian picker, then a confirmation naming how many links are lost.
- Delete: a ConfirmDialog with the spec's text. A "Deleted children" panel with "Child (deleted <date>, erased on <date>)" and Restore.
- A 409 `version_conflict` shows the spec's message. A network error offers Retry and keeps the input.
- The household-delete refusal shows the hidden-child wording only when `hiddenChild` is true.
- View rows gain Gender and Address.
- The group Add member picker shows children as "Child (<family>)", to a Community Admin only.
- Stale-response rules: a generation guard on every response, including after writes and `json()`, each guard pinned by a test that fails without it; non-200 answers with JSON bodies; a StrictMode render test; no real waits.

Pins: 50–54, 60.

## Task 10: Browser check and docs

- Browser check in Brave through Playwriter, at 1280 and 375 wide, light and dark, after asking Adnan. Cover edit (blank keeps, Clear), move, delete, restore, group add and the non-admin view. No commit. Any fix commits come before the docs commit.
- Docs commit:
  - `architecture.md`: the grants sentence ("seventeen" becomes "nineteen" columns, around line 777) and §12.3 point 6 (the openers are View, the label check and the re-seal);
  - ADR 0017 status note (O1, O2);
  - ADR 0020 status note: minors now enter the hide and purge path (O2);
  - the spec: correct the allow-list sentence (see Task 4);
  - roadmap: Family Records: children done, a new row for the family badge, the snapshot;
  - work-split: B5 status.

## Pins

| #   | Setting                                                                                                                                             | Test                                                                                                           | Weakening that must fail it                                                   |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | a plain minor `household_id` update is refused                                                                                                      | privileges Pin 1 (existing regex)                                                                              | drop the plain-change branch                                                  |
| 2   | distinct check covers the bidx columns                                                                                                              | trigger test: re-seal all but keep `email_bidx`                                                                | remove `email_bidx` from the distinct list                                    |
| 3   | header check: a sealed column under the old key is refused                                                                                          | trigger test, message `wrong household key`                                                                    | remove the header comparison                                                  |
| 4   | header check covers every sealed column                                                                                                             | trigger test: `address` re-sealed under the old key                                                            | remove `address` from the header list                                         |
| 5   | life event re-sealed under the wrong key is refused                                                                                                 | life-events trigger test                                                                                       | drop the new trigger                                                          |
| 6   | minor `deleted_at` must be `now()` with `deleted_by`                                                                                                | trigger test                                                                                                   | skip the adult checks for minors                                              |
| 7   | purge takes a hidden child at 720 h, not at 719 h (backdated rows)                                                                                  | purge test                                                                                                     | change the interval to 719                                                    |
| 8   | every bytea column is classified                                                                                                                    | catalog test                                                                                                   | remove `address` from the constant                                            |
| 9   | every FK to persons is handled by the purge                                                                                                         | catalog test                                                                                                   | remove `event_rsvps` from the handled list                                    |
| 10  | contract bodies strict; empty update refused; field and clear both refused                                                                          | contracts test                                                                                                 | `.passthrough()`, or drop the refine                                          |
| 11  | no name in `deletedChildren`                                                                                                                        | contracts test                                                                                                 | add `label` to the schema                                                     |
| 12  | edit waits for a rename's household lock                                                                                                            | lock test with `pg_blocking_pids`                                                                              | remove the household lock                                                     |
| 13  | a date of birth at 18 or over is refused                                                                                                            | update test                                                                                                    | flip the `isMinor` check                                                      |
| 14  | `birthday_md` and `age_basis` set from the date of birth                                                                                            | update test                                                                                                    | skip `age_basis`                                                              |
| 15  | a new given name runs the label check                                                                                                               | update test                                                                                                    | skip the label check                                                          |
| 16  | bidx uses the household index key; a same-family clash is refused                                                                                   | update test                                                                                                    | use the community index key                                                   |
| 17  | version conflict refused                                                                                                                            | update test                                                                                                    | skip the version compare                                                      |
| 18  | clear removes; names cannot be cleared                                                                                                              | update test                                                                                                    | allow `givenName` in clear                                                    |
| 19  | View gender and address need the fresh check, and audit                                                                                             | minor-view test                                                                                                | skip consume for the new fields                                               |
| 20  | every field opens with the new key after a move, not the old one                                                                                    | move test                                                                                                      | skip re-sealing `gender` (the trigger refuses: the test asserts that message) |
| 21  | bidx under the new key: a new-key lookup finds it, an old-key one does not (O1)                                                                     | move test                                                                                                      | compute the bidx with the old key                                             |
| 22  | life events re-sealed, version raised                                                                                                               | move test                                                                                                      | skip life events                                                              |
| 23  | a failure mid-move rolls everything back, still under the old key (O1)                                                                              | move test: a test-created BEFORE INSERT trigger on `guardian_links` (as migrator) raises; dropped in `finally` | catch and swallow the insert error                                            |
| 24  | crossing moves wait, not deadlock                                                                                                                   | lock test: hold H2 in a third connection, start A (H1→H2) and B (H2→H1), check `pg_blocking_pids`, release     | lock households in request order                                              |
| 25  | guardian must be a live adult of the target (incl. other community or organisation)                                                                 | move test                                                                                                      | skip the guardian household check                                             |
| 26  | a sole old guardian does not block the move                                                                                                         | move test                                                                                                      | call the guarded `unlinkGuardian`                                             |
| 27  | target label with the child's name is refused                                                                                                       | move test                                                                                                      | skip the label check                                                          |
| 28  | other community or organisation target answers 404 (passes under RLS; proves the outcome)                                                           | two-org test                                                                                                   | none: reviewed by reading                                                     |
| 29  | hide and restore check the version                                                                                                                  | delete test                                                                                                    | skip the compare                                                              |
| 30  | `household_has_children` for a family with only a hidden child                                                                                      | household-delete test                                                                                          | count only live children                                                      |
| 31  | `listDeletedChildren` returns ids and dates only                                                                                                    | delete test                                                                                                    | select the label                                                              |
| 32  | restore with every guardian hidden succeeds                                                                                                         | delete test                                                                                                    | refuse it                                                                     |
| 33  | unlink answers 404 for a hidden child                                                                                                               | guardian test                                                                                                  | drop the new `deleted_at` filter                                              |
| 34  | sole guardian cannot hide or self-delete while the child is hidden                                                                                  | person-delete and member-delete tests                                                                          | count only live children in `hidePerson`                                      |
| 35  | hidden child leaves every listed reader                                                                                                             | reader tests                                                                                                   | drop `deleted_at is null` in one reader                                       |
| 36  | a child with all four new values never shows in All Contacts, roster export, users list or a lookup                                                 | sweep tests                                                                                                    | drop `is_minor = false` in `readPerson`                                       |
| 37  | static: every four-column reader filters minors                                                                                                     | minor-column-readers test, with fixture                                                                        | remove one filter                                                             |
| 38  | the purge erases the child's links, life events and RSVPs                                                                                           | purge test                                                                                                     | skip `life_events` for minors                                                 |
| 39  | non-admin gets 403 plus a denial audit row before any lookup                                                                                        | route test                                                                                                     | check the role after the lookup                                               |
| 40  | 404 byte-equal across child, missing, adult and other-organisation ids                                                                              | route test                                                                                                     | answer 409 for an adult id                                                    |
| 41  | entitlement `people.households` and billing `write`                                                                                                 | route tests                                                                                                    | drop each, one at a time                                                      |
| 42  | `no-store` on all four routes                                                                                                                       | route test                                                                                                     | drop the header                                                               |
| 43  | `deletedChildren` and `hiddenChild` only for a Community Admin                                                                                      | route test                                                                                                     | include them for everyone                                                     |
| 44  | audit rows carry ids only                                                                                                                           | route test reading the audit row                                                                               | add a name to `targetIds`                                                     |
| 45  | sweep runs after the child actions and the read                                                                                                     | route test with a spy                                                                                          | remove one call                                                               |
| 46  | non-admin batch with a child id answers 404 for the whole batch                                                                                     | groups test                                                                                                    | allow "presence" children                                                     |
| 47  | admin may add a child; no activity row is written                                                                                                   | groups test                                                                                                    | refuse every minor / record activity                                          |
| 48  | hidden child answers 404 in the batch                                                                                                               | groups test                                                                                                    | drop `deleted_at is null` in `visiblePersonIds`                               |
| 49  | group create stays adults only                                                                                                                      | groups test                                                                                                    | allow children in create                                                      |
| 50  | child actions hidden for a non-admin                                                                                                                | admin test                                                                                                     | show them on `canManage`                                                      |
| 51  | the edit dialog is never prefilled                                                                                                                  | admin test                                                                                                     | prefill from View                                                             |
| 52  | stale response ignored after a community switch                                                                                                     | admin test                                                                                                     | drop the generation guard                                                     |
| 53  | deleted-child panel shows no name                                                                                                                   | admin test                                                                                                     | render the label                                                              |
| 54  | group picker hides children from non-admins                                                                                                         | admin test                                                                                                     | show them to all                                                              |
| 55  | a hidden adult guardian of a hidden child stays until the child is purged                                                                           | purge test                                                                                                     | drop the sole-guardian skip                                                   |
| 56  | a field left blank keeps its value (O2)                                                                                                             | update test: send only `familyName`, then open all fields                                                      | write NULL for absent fields                                                  |
| 57  | add-minor still refuses gender and address                                                                                                          | person test                                                                                                    | drop the refusal                                                              |
| 58  | hidden child still counts for the label check (O2)                                                                                                  | label-check test                                                                                               | add `deleted_at is null` to the label check                                   |
| 59  | `statusForMinorWrites` table (status and exact body); add-minor `invalid_date` still answers an empty 400; a unique violation answers `{code}` only | route tests                                                                                                    | reuse `statusForHouseholds`                                                   |
| 60  | empty edit refused in the form; the conflict message shown                                                                                          | admin test                                                                                                     | remove the form check                                                         |
