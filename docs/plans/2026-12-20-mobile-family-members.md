# Plan: Family members in the app (A10d3b)

Spec: docs/specs/2026-12-20-mobile-family-members.md
Status: approved (2026-12-21, Abdus Salam)

Sensitive chunk (children's data, encryption, tenancy, authentication). Full plan. One commit per task, test first. Every commit ends with `Refs: docs/plans/2026-12-20-mobile-family-members.md task N`.

Migration wave: expand only (task 1). No migrate or contract step.

**Numbers.** Lane B's `forms-uploads-conditional-logic` holds migration 0057 and ADR 0043. This chunk uses the next free migration number on `origin/main` when task 1 starts, never 0057, and ADR 0044. If lane B merges a migration first, merge `origin/main` and generate again (`docs/work-split.md`). No Terraform changes.

## Task 1: columns, checks, trigger and the self-delete function

- **Files:**
  - `packages/db/drizzle/0058_mobile_family_members.sql`, snapshot and journal;
  - `modules/core/people/db/schema.ts`, `module.manifest.ts` (`birth_year` restricted, `relationship` confidential, `added_by_person_id` internal);
  - `modules/core/people/infrastructure/minor-reseal.ts` and `minor-move.ts` (the two new sealed columns);
  - `modules/core/access/infrastructure/self-delete-caller.test.ts` (the new migration number);
  - `packages/db/test/mobile-family-members-migration.integration.test.ts`; `minor-reseal-catalog.integration.test.ts` if its lists need it.
- **Change:** the spec's Data section.
  - `app.persons_before_update` copied from 0055 with `birth_year` and `relationship` in the re-sealed test, the distinct check and the header check.
  - `app.self_delete_member` copied from 0056. It locks the family first: read the contact's household without a lock, lock that household row `FOR UPDATE`, lock the contact `FOR UPDATE`, and check the household is still the same; if not, start again, at most three times, then raise `family_changed`, which the route answers as 503 like any other failure. A contact with no family is only locked itself. Then:
    1. Collect the children: `added_by_person_id` is the contact, `is_minor`, the contact's household, a guardian link from the contact, and no other guardian whose `deleted_at` is null. Hidden children are included.
    2. Collect the adults: `added_by_person_id` is the contact, not `is_minor`, the same non-null household as the contact, no row in `app.user_links`, and no guardian link in which they are the guardian.
    3. Lock those rows `FOR UPDATE` in id order, then evaluate both lists again under the lock. A row the purge deleted in between is simply no longer in the list.
    4. Run the `sole_guardian` guard for every other minor.
    5. Run every existing statement for the contact and the collected people together (`= ANY(...)`), certificate files and requests included. The contact's own `user_links` row, the empty-household cleanup and the return value stay as they are.
- **Tests first:**
  - Each check refuses its bad row: `birth_year` with `is_minor` false; the basis without the column; the column without the basis; `birth_year` together with `date_of_birth`.
  - A child's move is refused when `birth_year` or `relationship` keeps the old bytes or the old key id, and passes when both are re-sealed.
  - The `app` role cannot update `added_by_person_id`.
  - Self-delete, one test each. Deleted: an app-added child with no other guardian; the same child already hidden; an app-added adult with no sign-in. Kept: an app-added child with a second visible guardian; an adult with a sign-in; an adult who is a guardian; an adult moved to another family; a person added by someone else. Refused with `sole_guardian`: a child staff added.
  - A deleted family member's tags, activity, life events, group memberships, RSVPs, form submissions and certificate requests are gone, and the request's PDF is `discarded`.
  - A person with the same `added_by_person_id` value in another organisation is untouched.
  - Lock order: with the household row locked `FOR SHARE` by another transaction, the function waits and holds no lock on the contact (the other transaction can still lock the contact and commit).
- **Must not break:** ADR 0040's guards (its existing tests stay green); rule 2.

## Task 2: adding a family member (people module)

- **Files:** `modules/core/people/domain/person.ts` (and test), new `modules/core/people/domain/family-member.ts` (and test), `infrastructure/person.ts`, `infrastructure/minor-update.ts`, new `infrastructure/member-family.ts` with `member-family.integration.test.ts`, `public/index.ts`.
- **Change:**
  - Domain: the seven relationships; the spec's child-or-adult table as one pure function of `{dob, birthYear, isChild, relationship, now}` that returns a child with a date, a child with a year, an adult, or a refusal code; the year test on the Sydney calendar year.
  - `createPerson` accepts, from this path only, `birthYear`, `relationship`, `addedByPersonId` and a child's gender. The refusal of gender and address for a child stays for every existing caller. `AgeBasis` and `ageBasisOf` gain `birth_year`.
  - `minor-update.ts`: a full date sets `birth_year` to null.
  - `addFamilyMemberIn(tx, …)`, for a caller's contact id and account id:
    1. `lockCallerFamilyIn(tx, contactId, strength)`: read the caller's family, lock it (`FOR SHARE` here), then the caller `FOR UPDATE`, reading `household_id` again in that statement. If the family changed in between, start again, at most three times, then fail. A caller with no family is only locked. It does not use `lockVisibleHousehold`, which refuses a deleted family: it locks and reports a family staff have deleted, so delete my account still works there.
    2. Refuse the add when 20 people with the caller's `added_by_person_id` were already created in the last 24 hours (the 21st is refused).
    3. With no family, `createHousehold` with "<family name> Family", then `moveAdult`. A family staff have deleted is refused with the "contact your parish" answer.
    4. Create the person with source `mobile_app_family`. For a child, `linkGuardian` with consent, view and manage.
    5. For an adult, drop an email or a phone that another contact holds and try again inside a savepoint, as `registerContact` does. An unusable email or phone is a refusal, not a drop.
    6. Audit `people.family.member_added`, actor the account, ids of the family and the new person.
- **Tests first:**
  - The decision table, one row each, with the edge years (this year, 18 years ago, 19 years ago, next year) and the Sydney date at a UTC day boundary.
  - A child has no clear name, no date, no birthday number, a sealed year that opens with the household key, and a guardian link with exactly those rights.
  - An email, phone or address sent with a child is stored nowhere.
  - A clashing email, a clashing phone, both, and a clash with a hidden contact: the person is added without them, the other contact is unchanged, and the returned value is the same as with no clash.
  - Two adds at once by a parishioner with no family make one family: the second waits for the caller's row and then finds the family.
  - `is_child: true` with an adult's date is refused.
  - The label refusal; the 21st add in 24 hours, counting removed people.
  - An edit with a full date clears the year; an edit without one keeps it.
- **Must not break:** staff Add child and Add adult (existing tests unchanged).

## Task 3: listing and removing (people module)

- **Files:** `modules/core/people/infrastructure/member-family.ts` and its test, `public/index.ts`, and the static reader lists if they name this file (`minor-column-readers.test.ts`; the reason: adults only).
- **Change:**
  - `listFamilyIn`: the caller with their own fields, and the other adults of the family with name and relationship only. The query for the others needs `is_minor = false` and `deleted_at is null`, and selects no email, phone, gender, date of birth or address. No household key is opened. Relationship is shown only when `added_by_person_id` is a visible member of the same family.
  - `removeFamilyMemberIn`: `lockCallerFamilyIn`, then the target `FOR UPDATE` with `is_minor = false`, reading its `version` in that statement; then `moveAdult` to no family with that version. Audit `people.family.member_removed`, or one `people.permission.denied` row. A refusal returns a value and does not throw, so its denial row commits.
- **Tests first:**
  - A child of the family is absent from the list of the guardian who added them, and of a second adult; removing the child's id answers as a random id does, and the child is unchanged.
  - Another adult with every field recorded is listed with name and relationship, and null for the rest; the caller's own row is full.
  - Relationship becomes `Member` when the person who added them leaves the family.
  - A removed adult and a contact staff deleted are gone from the list.
  - A caller whose family staff have deleted gets "My Family" with only themselves, and "Family not found" on remove.
  - An adult is unlinked and their contact, email and sign-in are unchanged. An adult who is a guardian is refused (`adult_cannot_move_with_links`), and stays in the family.
  - Two removals of the same person at once: one succeeds, one is not found.
- **Must not break:** `minor-readers.integration.test.ts`.

## Task 4: the app routes

- **Files:** `apps/api/src/member-routes.ts` (three handlers on `MemberHandlers`), new `apps/api/src/compat/family-routes.ts` with its integration test, the compat wiring in `apps/api/src/index.ts`, `apps/api/src/index.test.ts` (six more routes), `second-factor-gate.integration.test.ts` (classification).
- **Change:** the three calls at `/api` and `/api/v1`, in the spec's order of checks: the id's shape, `memberUserOf`, the limiter `member.family` (ten a minute per account and community, add and remove), the target on `mobile.listing` with `people.households`, `memberAccess`, then the people module. List uses the read mode; add and remove use the write mode. Laravel's shapes and messages, and the spec's new ones.
- **Tests first:** every answer in the spec on both prefixes, "Family not found" and the 409 for a guardian included; empty strings as missing; `first_name` and `last_name` over `name`; a token for another community gets 401; `no-store` on every answer; the canary test over logs and audit rows; the add answer is byte-for-byte the same shape with and without a clash.
- **Must not break:** A10d2's refusals on community hosts; ADR 0039's binding.

## Task 5: the year in the Community Admin's View

- **Files:** `modules/core/people/infrastructure/minor-field.ts`, `packages/contracts/src/` (the View answer, if it checks the date's form), `apps/admin/src/child-view.tsx` or `family-records.tsx`, their tests.
- **Change:** `openPersonField` also selects `age_basis` and `birth_year`, and `dateOfBirth` opens `birth_year` with the label `people.birth_year` when that is the basis. The admin shows "2015 (year only)".
- **Tests first:** the value, the one audit row and the refusals are as for a full date; the display; axe clean.
- **Must not break:** the View's order (role, existence, factor, value).

## Task 6: delete my account

- **Files:** `modules/core/access/infrastructure/self-delete.ts` and its test, `apps/api/src/member-routes.integration.test.ts`.
- **Change:** `selfDeleteMember` calls `lockCallerFamilyIn` with `FOR UPDATE` on the family, reads the ids with `added_by_person_id` of the contact, calls the function, and reads which of those are gone, all in one transaction. The locks keep an add out from the first read to the commit, so the audited ids are the deleted ones. `access.member.self_deleted` carries those ids too.
- **Tests first:** through the route, a parent who added a child in the app can delete their account, and the child's row is gone; a parishioner whose family staff have deleted can still delete their account; a parent who is the only guardian of a child staff added still gets `sole_guardian` and nothing is deleted; the audit row's ids.
- **Must not break:** the staff refusal, the files sweep and the account close.

## Task 7: documentation and catalogue

- **Files:** `docs/adr/0044-guardians-in-the-app.md`; status notes on `docs/adr/0017-childrens-data-access.md` (points 2 and 3, and the "View + second factor" line of its table) and `docs/adr/0040-member-self-deletion.md` (points 1, 6 and 9); `architecture.md` §12.3 points 1, 6 and 11, the Family Records row, and §13.6; `docs/roadmap.md` (A10d3b done, snapshot; a new lane A row A10d3e, "My children in the app": the second step, a guardian's read and removal of a child, and the app changes listed in the spec); `docs/work-split.md`.
- **Must not break:** the roadmap snapshot.

## Must-fails

Run each once, see the named test fail, restore the source, report. Never committed.

| Setting                                         | Test                                                 | Weakening                                         |
| ----------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------- |
| A child is never listed                         | the guardian's own list                              | drop `is_minor = false` from the list query       |
| Another adult's details stay hidden             | the adult with every field recorded                  | select and return the email                       |
| Child or adult fails closed                     | Son with nothing sent is refused                     | treat it as an adult                              |
| Under 18 with an adult's date is refused        | the `is_child: true` conflict test                   | take the date and ignore the switch               |
| Deleted contacts are not listed                 | the staff-deleted adult's list test                  | drop `deleted_at is null`                         |
| A date beats the switch                         | `is_child: false` with a date under 18 is a child    | read `is_child` first                             |
| A year alone is only a child's                  | the check on `is_minor`                              | drop that half of the check                       |
| A child moves only when re-sealed               | the trigger tests for the two new columns            | leave one column out of the lists                 |
| Remove never touches a child                    | the child's id on remove                             | drop `is_minor = false` from the target query     |
| No hint about a clashing address                | the same-answer test                                 | return the saved email                            |
| Self-delete touches only the caller's additions | a person added by someone else is kept               | match on `source` instead of `added_by_person_id` |
| Self-delete keeps a child someone else guards   | the second-guardian test                             | drop the other-guardian condition                 |
| Staff's children still refuse                   | `sole_guardian` for a staff-added child              | exclude every child from the guard                |
| Community binding                               | a token for another community gets 401               | drop the binding check                            |
| Rate limits                                     | the eleventh call in a minute; the 21st add in a day | drop each                                         |
| Add and remove are audited                      | the audit rows on add and remove                     | drop each audit call                              |
| No personal value in logs or audit              | the canary test                                      | log the body in the add handler                   |

## Rollback

Revert the merge commit. The code before this chunk refuses to read a row whose basis is `birth_year`, so first give each such child a full date or delete the child, as the migration's recovery note says. The columns can stay.
