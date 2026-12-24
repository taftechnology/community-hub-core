# Plan: Life events: Laravel parity

Spec: docs/specs/2026-12-23-life-events-parity.md
Status: approved (2026-12-23, Adnan Bin Hossen)

Ten tasks, one commit each, test first. Paths: PI = `modules/core/people/infrastructure`, API = `apps/api/src`, ADM = `apps/admin/src`, C = `packages/contracts/src`.

Migration wave: one expand migration (Task 1); nothing is contracted.

Every task: rebuild the changed packages (`pnpm --filter @community-hub/contracts --filter @community-hub/people --filter @community-hub/access build`, and `@community-hub/db` if its TS changed) before integration tests and before each pin weakening, because apps/api and core/access import them from dist; then `pnpm gate` (known Windows-only failures named in the report) and the affected integration suites against the Docker test database, logs tee'd to `.superpowers/sdd/logs/`. Services take times from SQL `now()`, never from input. Tests that need an old hidden row set `deleted_at` with the trigger disabled (`DISABLE TRIGGER USER`, as `ageHousehold` in `PI/household-purge.integration.test.ts:97`), relative to `now()`, never a fixed date. Event dates are encrypted, so every list opens all matching events, sorts in the service, then cuts to its limit; no SQL `LIMIT` on a list.

## Rollback and recovery

A code revert leaves the migration in place. The recovery migration (described here and in the 0064 header comment, as 0058 does): set `title` to null on children's events (old `minor-move.ts` does not re-seal `title`, so the recreated trigger would refuse moving a child with a titled event); purge hidden events or accept that they reappear (old code does not read `deleted_at`, so hidden events, children's included, would list again and count toward caps); restore the 0055 trigger body and column list; drop the `deleted_at` triggers and `app.purge_deleted_life_events`. Old code cannot list family events (no person), so they stay invisible until purged with their family.

## Task 1: migration, manifest and the files that must follow it

Files: `packages/db/drizzle/0064_life_events_parity.sql` (next free number at the time; renumber per `docs/work-split.md` if taken), its snapshot and journal entry; `modules/core/people/db/schema.ts`; `modules/core/people/module.manifest.ts` and `modules/core/people/domain/manifest.test.ts`; `PI/activity.ts` (`PERSON_ACTIVITY_KINDS`, labels) and `C/people.ts` (`PERSON_ACTIVITY_KINDS`, kept equal per `API/people-activity-kinds.test.ts`); `ADM/all-contacts.tsx` (labels "Life event deleted", "Life event restored") and `ADM/all-contacts.test.tsx`; `PI/minor-reseal.ts` (`title` in `MINOR_RESEAL.life_events.sealed`) and `PI/minor-move.ts` (`LIFE_EVENT_LABEL.title = "people.life_event_title"`); `PI/privileges.integration.test.ts` (life_events UPDATE columns gain `title`, `deleted_at`, `deleted_by`; its forbidden list gains `household_id`); new `packages/db/test/life-events-parity-migration.integration.test.ts`.

Migration (all SQL of the chunk lives in this one file):

- `app.life_events`: `title bytea`; `household_id uuid` with FK `(org_id, household_id)` → `app.households (org_id, id)` and index `(org_id, household_id)`; `person_id DROP NOT NULL`; CHECK `life_events_subject_one` `num_nonnulls(person_id, household_id) = 1`; `deleted_at timestamptz`, `deleted_by uuid`; `GRANT UPDATE (title, deleted_at, deleted_by)`.
- `life_events_before_update_minor`: DROP and re-CREATE the trigger, CREATE OR REPLACE its function. **Copy the current function body from 0055 and add only `title`** to the guarded-column OR chain (in the same `NEW.title IS NOT NULL AND …` form 0055 uses, because old rows have a null title) and to `BEFORE UPDATE OF`.
- New function `app.life_events_guard_deleted()` (`SET search_path = pg_catalog, app`) with two triggers: `BEFORE INSERT` refuses a non-null `deleted_at` or `deleted_by`; `BEFORE UPDATE OF deleted_at, deleted_by` allows only (a) null → `now()` with `deleted_by` not null, or (b) non-null → null with `deleted_by` null; a hidden row's `deleted_at`/`deleted_by` cannot change otherwise, and `deleted_by` cannot be set while `deleted_at` stays null.
- `person_activity` kind CHECK adds `life_event_deleted`, `life_event_restored`.
- `app.purge_deleted_households`: CREATE OR REPLACE (owner and grants stay). **Copy the body from 0023 and add only** `DELETE FROM app.life_events WHERE … household_id = v_household` before the household and key go.
- `app.self_delete_member`: CREATE OR REPLACE. **Copy the body from 0058 (after the merge of main: from 0063, the latest) and add only** the same delete **inside** the existing emptied-household `IF` (around 0058:415), before the `DELETE FROM app.households` (0058:427), because the new FK does not cascade. A family that keeps another adult keeps its events.
- `app.purge_deleted_persons` is untouched.
- New `app.purge_deleted_life_events(p_limit integer)`: deletes events with `deleted_at < now() - interval '720 hours'`, returns their ids, raises unless `p_limit` is 1–50, raises "tenant scope required" without tenant scope, `SECURITY DEFINER`, `SET search_path = pg_catalog, app`, owned by `migrator`, `REVOKE ALL … FROM PUBLIC`, `EXECUTE` to `app` only.

Test first (real database, `app` role unless stated):

- old-shape insert still works; insert with both or neither subject refused; family event insert works.
- UPDATE of `household_id` on a **family** event to another valid household refused with SQLSTATE 42501; UPDATE of `person_id` on a person event to another person refused with 42501; DELETE refused.
- insert with `deleted_at` set refused; for an adult, a child and a family event: UPDATE `deleted_at` to `now()` minus an interval refused, set without `deleted_by` refused, change on an already hidden row refused, restore with `deleted_by` left set refused, `deleted_by` alone refused.
- minor trigger: UPDATE of `title` alone on a minor's event with a value sealed under a non-household key refused; a family event passes.
- kinds CHECK accepts the two new kinds.
- person purge (`app.purge_deleted_persons`, unchanged) removes that person's hidden events.
- household purge with a family event succeeds and removes it; self-delete of the **last** adult removes family events; self-delete while **another adult remains** keeps them.
- life events purge: removes a 721-hour-hidden event, keeps 719-hour and unhidden ones, refuses `p_limit` 0 and 51, refuses without scope asserting the message "tenant scope required", leaves another organisation's due row alone.
- catalogue for `purge_deleted_life_events`: `prosecdef`, owner `migrator`, `search_path` set, no PUBLIC execute, `app` only.
- RLS still forced; a second organisation sees no row; manifest test has the four new entries; `minor-reseal-catalog.integration.test.ts` sees `title`; privileges test lists the new UPDATE columns.

Rule: §1 rules 2 and 3; expand-only; copy bodies, never retype them.

## Task 2: title on adults' events, end to end

Files: `modules/core/people/domain/life-event.ts` (title: trim, 1–200, `invalid_life_event`); `PI/life-event.ts` (seal/open `title`, label `people.life_event_title`, AAD as the other fields; create and update require it; list returns it for adults, null for old rows, never for a child); `API/life-event-routes.ts` passes `title`; `C/life-events.ts` (`title` on create and update); every create/update caller, including `modules/core/access/infrastructure/minor-view.integration.test.ts`, that must now pass a title: `API/life-event-routes.test.ts`, `API/life-event-routes.integration.test.ts`, `API/billing-guard.integration.test.ts` (around :1873), `API/second-factor-gate.integration.test.ts` (around :609), `API/minor-sweep.integration.test.ts`, `API/minor-view-routes.integration.test.ts`, and in modules the `function-sweep`, `hidden-reads`, `hidden-writes`, `activity`, `access-facts`, `guardian-children`, `minor-readers`, `minor-view`, `minor-move` and `minor-field` integration tests; domain unit test; `C/life-events.test.ts`.

Test first: title required and trimmed on create and update; 201 characters refused; an adult's title opens with the community key and fails with a household key; an old row lists with `title: null`; the route passes the title through (route test).

Rule: §1 rule 3; existing route permissions unchanged.

## Task 3: a child's title (View, list shape, re-seal)

Files: `PI/life-event.ts` (child's title sealed under the household key; a child's list item becomes `{ eventId, version }`); `C/people.ts` (`MINOR_LIFE_EVENT_VIEW_FIELDS` gains `title`) and `C/life-events.ts` (`minorLifeEventItemSchema`, around :111, becomes strict `{ eventId, version }`); `PI/minor-field.ts`; `modules/core/access/infrastructure/minor-view.ts` (purpose `people.minor_view.life_event_title`, registered in `modules/core/access/public/index.ts`); tests `PI/life-event.integration.test.ts`, `PI/minor-field.integration.test.ts`, `modules/core/access/infrastructure/minor-view.integration.test.ts`, `PI/minor-move.integration.test.ts`, `API/minor-view-routes.integration.test.ts`, `C/people.test.ts` (View enum) and `C/life-events.test.ts` (item schema).

Test first: a child's title opens with the household key and fails with the community key; a child's list item is exactly `{ eventId, version }`; the title View returns the value for a `community_admin` with a fresh factor, null for an old child's event, and is refused for `org_admin` with `people.restricted.read`; moving a child re-seals titled events, a hidden one included (opens with the new key, fails with the old).

Rule: §1 rule 4; ADR 0017.

## Task 4: create and update a family event

Files: `PI/life-event.ts` (create with `householdId` under the household key; lock the household row for the family cap of 50 visible family events, `too_many`; update of a family event; a hidden family or hidden event answers missing); `PI/access-facts.ts` (resolve an event's subject: person event as today; family event checks the household's community and `households.deleted_at`); `C/life-events.ts` (`personId` xor `householdId` on create); `PI/household-key-imports.test.ts` allow-list if a new file derives keys; tests `PI/life-event.integration.test.ts`, `PI/access-facts.integration.test.ts`.

Test first: family event sealed under the household key (fails with the community key); both or neither subject refused; a household of another community and of another organisation answers missing on create (two communities, two organisations); hidden family answers missing on create and update; the 51st visible family event `too_many`, hidden ones not counted; `people.households` usage fact recorded for a family event.

Rule: §1 rules 2 and 4; the household is looked up in the caller's community, never trusted from input.

## Task 5: the family list

Services take `childView` as the existing ones do; no permission check in the service (routes, Task 8). Files: `PI/life-event.ts` (list by `householdId`: family events plus adults' events; excludes minors' events, hidden persons, hidden events and a hidden family (missing); sorted by date then id newest first after opening all; at most 200 with `truncated`; audit `people.life_event.listed` with event ids, household id when empty); `C/life-events.ts` (`truncated`, `subject`); test `PI/life-event.integration.test.ts`.

Test first: a child's event never appears (minor fixture); a hidden adult's events, a hidden event, and a hidden family each excluded (three tests); two communities and two organisations; `truncated` true at 201 events (fixture: at least five adults plus family events, because of the 50 cap); order by date then id for equal dates; audit ids only.

Rule: §1 rule 4.

## Task 6: delete, restore, the deleted list and the purge sweep

Files: new `PI/life-event-delete.ts` (hide, restore, deleted list by `personId` or `householdId` with the 200 limit and `truncated`; services take a `childView` flag as the existing services do; permissions stay in the route, Task 8); `modules/core/people/domain/error.ts` (`subject_hidden`), `C/people.ts` `PEOPLE_ERROR_CODES` and `C/people.test.ts`, and `API/people-routes.ts` `statusForPeople` (409); restore locks the person or household row before the cap count, as create does; activity `life_event_deleted` / `life_event_restored` for person events only, ids only; audit `people.life_event.deleted` / `restored` / `purged` registered in `modules/core/people/public/index.ts`; new `PI/life-event-purge.ts` (mirrors `household-purge.ts`, calls the function, system ids-only audit); `API/family-sweep.ts` (call it after the household purge); `and deleted_at is null` on the `app.life_events` selects in both `PI/minor-field.ts` (`openMinorField`, around :246) and `modules/core/access/infrastructure/minor-view.ts` (`prepareMinorView`, around :166), so a hidden event answers missing; `PI/function-sweep.integration.test.ts` (classify the new public exports, with calls against a child); `PI/household-key-imports.test.ts` if needed; tests: new `PI/life-event-delete.integration.test.ts`, new `PI/life-event-purge.integration.test.ts`, `API/family-routes.integration.test.ts` (the sweep), `API/minor-view-routes.integration.test.ts`, `PI/minor-field.integration.test.ts` (`openMinorField` on a hidden event: not found).

Test first: stale version 409; a hidden event is left out of the person list, the family list and both caps, and answers missing on update and on a second delete; deleted list holds hidden events with `deletedAt`, by household never a child's, by person for a child exactly `{ eventId, version, deletedAt }`; restore at 719 hours works, at 721 hours missing; restore at 50 visible 409 `too_many`; restore of a hidden person's event and of a hidden family's family event 409 `subject_hidden`; every View of a hidden child's event answers missing in `minor-view-routes` and the fresh check is not used up (the next View with the same check still works); activity entries for person events and not family events; the sweep purges a due event and writes one ids-only audit row, nothing when none is due, other organisations untouched; two communities and two organisations.

Rule: §1 rule 4; ADR 0020/0021 pattern.

## Task 7: the count column

Files: `PI/household-list.ts` (`life_event_count`: `count(*)` of the family's unhidden family events plus unhidden events of unhidden adults; computed only when the caller holds `people.restricted.read`); `API/household-routes.ts` (omit the field otherwise); `C/households.ts` (`householdListItem`) and `C/households.test.ts`; `ADM/family-records.tsx` parser (around :146) reads `lifeEventCount` (no rendering yet); tests `PI/household-list.integration.test.ts` and the household routes test.

Test first: count includes family and adults' events; excludes a child's events, hidden events and hidden adults' events (three tests); field absent for a caller with `people.view` and `people.manage` but not `people.restricted.read`; two communities and two organisations.

Rule: §1 rule 4; ADR 0017.

## Task 8: API routes and permissions

Files: `API/life-event-routes.ts` (create with `householdId`, list by `householdId`, list `deleted`, `/delete`, `/restore`, with the spec's permission table: adult and family `people.delete` + `people.restricted.read`, child `community_admin` alone; `people.households` entitlement and denial audit as today); registries: `API/index.test.ts` (route list around :848, count around :994 from 392 to 394, billing kinds around :1107), `API/minor-sweep.integration.test.ts` ROUTES (around :596), `API/second-factor-gate.integration.test.ts` (around :605), `API/billing-guard.integration.test.ts` write-route table; tests `API/life-event-routes.integration.test.ts`, `API/life-event-routes.test.ts`. No OpenAPI file or generator is tracked (spec amendment A1 corrects the spec's line); the PR says so, with the spec's statement that `/v2` is not used. No schema-rls, minor-column-readers or grant-readers change is needed (no new table, contact read or grant read). The `no-encrypted-column-query` rule is type-based through `encryptedColumn`, so it covers `title` with no list to edit.

Test first, per new and changed route: allowed for each permission holder in the spec's table; refused for each missing permission; entitlement off gives the empty 403; both or neither subject 400; a child's event 404 for a non-admin before any 409; error bodies empty or a code only; `Cache-Control: no-store` on lists; two communities and two organisations.

Rule: §1 rules 2 and 4; no control that only 403s.

## Task 9: admin

Implementer: Sonnet (as every task). Files: `ADM/life-events.tsx`; `ADM/family-records.tsx` (Life Events tab replaces per-adult panels; count column; child panel title View and Delete; Deleted filter with Restore; the file is about 2,900 lines, so the brief points at line ranges); `ADM/api.ts`; `ADM/child-view.tsx`; tests `ADM/life-events.test.tsx`, `ADM/family-records.test.tsx`, axe.

Behaviour per spec: title field; "Who is it about" (family default, adults only); the family warning text; delete dialog copy per O1; focus to the list heading and an announced status message after delete or restore; "No title saved"; "Showing the newest 200"; count "N events"; "Family" or the member's name on each card; empty state "No life events recorded" with its button; Edit and Delete by permission; column hidden without `people.restricted.read`; child panel shows "Life event N" and its Views include Title; the add form defaults to today's date in Sydney (test with a fixed fake clock).

Test first: rendering per permission set; dialog copy and focus; warning only for family events; a stub child item carrying a type and a title renders neither without a View; axe clean.

Rule: WCAG 2.2 AA; no control that only 403s; §1 rule 4.

## Task 10: browser check and docs

Browser check (reviewer, in Adnan's Brave via Playwriter, stub API, synthetic data): 1280 and 375, light and dark, every flow in Task 9, axe. Then one docs commit: architecture.md §12.1, §12.2, §12.3 point 6, §12.4 and the module table's family row (routes and grants, around :574); ADR 0017 status note (title View; family events are not a child's events); ADR 0021 status note (`app.purge_deleted_life_events`, the `deleted_at` triggers); `docs/roadmap.md` (this row done, snapshot, "Life events: photos" not started with the O2/O3 photo answers and the S3-at-purge rule); `docs/work-split.md` B6 note.

Rule: §8; docs in the same PR.

## Security-relevant settings: pins

The implementer runs each weakening once on a clean, rebuilt tree, records the failing test, restores the source. Never committed.

| #   | Setting                                     | Pinning test                                                                                      | Weakening that must make it fail                                                                                                   |
| --- | ------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 1   | exactly one subject                         | migration test                                                                                    | drop `life_events_subject_one`                                                                                                     |
| 2   | no UPDATE on subject columns                | migration test, family `household_id` and person `person_id` (42501)                              | add `household_id, person_id` to the UPDATE grant                                                                                  |
| 3   | no DELETE for `app`                         | migration test                                                                                    | `GRANT DELETE` to `app`                                                                                                            |
| 4   | `deleted_at` only `now()` or null (update)  | migration test, three subjects                                                                    | update trigger allows any value                                                                                                    |
| 5   | no hidden insert                            | migration test                                                                                    | drop the insert trigger                                                                                                            |
| 6   | minor trigger guards `title` (column list)  | migration test, title-only update                                                                 | remove `title` from `BEFORE UPDATE OF`                                                                                             |
| 7   | minor trigger guards `title` (body)         | same test                                                                                         | remove `title` from the function's OR chain                                                                                        |
| 8   | household purge removes family events       | migration test                                                                                    | remove its new delete                                                                                                              |
| 9   | self-delete removes family events           | migration test, last adult                                                                        | remove its new delete                                                                                                              |
| 10  | self-delete keeps events of a kept family   | migration test, another adult remains                                                             | move the delete outside the `IF`                                                                                                   |
| 11  | purge only after 720 hours                  | migration test (719 kept)                                                                         | interval `0 hours`                                                                                                                 |
| 12  | purge `p_limit` bound                       | migration test                                                                                    | drop the bound check                                                                                                               |
| 13  | purge needs scope                           | migration test, message asserted                                                                  | drop the scope check                                                                                                               |
| 14  | purge definer catalogue                     | migration test                                                                                    | `GRANT EXECUTE … TO PUBLIC`                                                                                                        |
| 15  | adult title under the community key         | life-event test                                                                                   | seal an adult's title under the household key                                                                                      |
| 16  | child title under the household key         | life-event test                                                                                   | always community key                                                                                                               |
| 17  | child list item exact shape                 | life-event test                                                                                   | include `title` for a child                                                                                                        |
| 18  | title View community_admin only             | minor-view test                                                                                   | `isCommunityAdmin` (`modules/core/access/infrastructure/community-admin.ts`) returns true for a holder of `people.restricted.read` |
| 19  | move re-seals title                         | minor-move test                                                                                   | remove `title` from `MINOR_RESEAL`                                                                                                 |
| 20  | family event under the household key        | life-event test                                                                                   | community key for family events                                                                                                    |
| 21  | household looked up in caller's community   | life-event test, two communities, asserting the exact status and code and that no row was written | skip the household lookup before create                                                                                            |
| 22  | family cap counts visible only              | life-event test                                                                                   | drop the cap check                                                                                                                 |
| 23  | family list excludes children               | life-event test, minor fixture                                                                    | drop `is_minor = false`                                                                                                            |
| 24  | family list excludes hidden persons         | life-event test                                                                                   | drop `persons.deleted_at is null`                                                                                                  |
| 25  | family list excludes hidden events          | life-event test                                                                                   | drop `life_events.deleted_at is null`                                                                                              |
| 26  | hidden family answers missing               | life-event test                                                                                   | drop `households.deleted_at is null`                                                                                               |
| 27  | deleted list by household excludes children | life-event-delete test                                                                            | drop the minor filter in the deleted list                                                                                          |
| 28  | hidden child View missing, factor kept      | minor-view-routes test                                                                            | drop the `deleted_at` filter in `prepareMinorView`                                                                                 |
| 29  | restore window 720 hours                    | life-event-delete test                                                                            | drop the window check                                                                                                              |
| 30  | restore cap 50                              | life-event-delete test                                                                            | drop the cap check                                                                                                                 |
| 31  | restore refuses hidden subject              | life-event-delete test                                                                            | drop the `subject_hidden` check                                                                                                    |
| 32  | count excludes children                     | household-list test                                                                               | drop the minor filter in the count                                                                                                 |
| 33  | count excludes hidden rows                  | household-list test                                                                               | drop the event `deleted_at` filter in the count                                                                                    |
| 34  | count absent without restricted read        | household routes test                                                                             | always include the count                                                                                                           |
| 35  | delete needs `people.delete`                | routes test                                                                                       | check `people.manage` instead                                                                                                      |
| 36  | child delete/restore admin only             | routes test                                                                                       | allow `people.restricted.read` for a child                                                                                         |
| 37  | route entitlement                           | routes test                                                                                       | remove the entitlement guard from `/delete`                                                                                        |
| 38  | no-store on lists                           | routes test                                                                                       | remove the header                                                                                                                  |
| 39  | admin hides count column without permission | family-records test                                                                               | always render it                                                                                                                   |
| 40  | no type or title for a child without View   | life-events test, stub with both                                                                  | render the type for a child                                                                                                        |
| 41  | hidden event missing in `openMinorField`    | minor-field test                                                                                  | drop the `deleted_at` filter in `minor-field.ts`                                                                                   |
| 42  | person purge removes hidden events          | migration test                                                                                    | (already in 0056) weaken by adding `deleted_at is null` to its life_events delete in a scratch copy                                |
| 43  | person list excludes hidden events          | life-event-delete test                                                                            | drop `deleted_at is null` in the person list                                                                                       |
| 44  | update of a hidden event answers missing    | life-event-delete test                                                                            | drop the `deleted_at` check in update                                                                                              |
| 45  | count excludes hidden adults                | household-list test                                                                               | drop the `persons.deleted_at` filter in the count                                                                                  |

## Hard rules for implementers

No AWS credentials, pushes blocked by the environment, synthetic data only, no real identifiers in tests or logs, never disable a lint rule, check, RLS policy or test, commit only the task's files, stop and report if the plan is wrong or a step fails twice.
