# Plan: Groups screen and Contact Details parity

Spec: docs/specs/2026-12-06-groups-screen-contact-details.md
Status: approved (2026-12-06, Adnan Bin Hossen)
Branch: feat/2026-12-06-groups-screen-contact-details

Eleven tasks, one commit each, test first (one over AGENTS.md §3's guide, recorded in the spec's Size section). Every task runs `pnpm gate` (Windows: the drizzle generate ENOENT and the image-publish symlink EPERM are the known allowed failures) and tees every test run to `.superpowers/sdd/logs/`. A fresh worktree runs `pnpm install --frozen-lockfile` and `pnpm build` before the gate. `apps/api` tests use the built `@community-hub/db`, `@community-hub/people` and `@community-hub/groups`: rebuild after changing them. Turbo is bypassed (`--force`) where a test reads a migration file.

Migration wave: **expand only**, one migration `0027_*` in Task 1. No migrate or contract step. If another lane merges `0027` first, follow `docs/work-split.md` (delete ours, merge `origin/main`, regenerate).

Rollback: revert the pull request. `0027` stays: its columns are nullable or defaulted, and its widened checks accept everything the old code writes. Custom roles that were given `groups.manage` or `groups.export` keep the keys harmlessly until a later chunk.

## Task 1 — migration 0027, schema and manifests

Files: `modules/features/groups/db/schema.ts` (takes the injected `encryptedColumn` helper), `packages/db/drizzle.schema.ts:91-94` (passes it), `modules/core/people/db/schema.ts` (`gender` and `address` through its injected `encryptedColumn`), `modules/core/access/db/schema.ts:174-176`, `packages/db/drizzle/0027_*.sql` + snapshot + `_journal.json`, `modules/features/groups/module.manifest.ts`, `modules/core/people/module.manifest.ts`, both `domain/manifest.test.ts`, schema tests next to each schema, `packages/db/test/groups-contact-details-migration.integration.test.ts` (new).

Test first:

- Schema tests: the five `app.groups` columns, `persons.gender` and `persons.address` as `bytea`, `person_activity.detail` as `jsonb`, each check constraint parsed from the migration SQL (category length 1–60, colour in the ten tone keys with default `blue`, `meeting_day` 1–7, `meeting_time` needs `meeting_day`, the 14 activity kinds (five existing plus nine), `detail` is an object).
- `generate.test.ts` still proves no schema file imports a value from `@community-hub/db`.
- Grants: `0027` adds `GRANT UPDATE (gender, address) ON app.persons TO app`; the integration test updates `gender` as the `app` role and succeeds, and an update of a column that has no grant still fails.
- Manifest tests: whole-manifest `toEqual`, `dataClasses` cover every column with the spec's classes (`location`, `gender`, `address` `confidential`; the rest `internal`).
- Migration integration test on the Docker database: the custom-role permission CHECK accepts `groups.manage` and `groups.export` and still refuses an unknown key; an existing row from before `0027` still passes; `relforcerowsecurity` still true on `groups`, `persons`, `person_activity`.

Does not break: no existing column changes type or nullability; the generated DDL adds only. No `DROP` except the CHECK constraints being replaced by wider ones in the same statement group.

## Task 2 — permission catalogue (narrowed by amendment A1: capabilities only)

Files: `packages/contracts/src/access.ts:114-126` (the catalogue and the capabilities permission and entitlement allow-lists: `groups.manage`, `groups.export`, `groups.basic`), `apps/api/src/access-routes.ts:1130, :1161` (capabilities mapping), `packages/policy/src/decide.ts:1-31`, `modules/core/access/domain/role.ts:26-38`, their tests (`packages/contracts/src/access.test.ts`, `packages/policy/src/decide.test.ts`, `modules/core/access/domain/role.test.ts`), `apps/api/src/access-routes.test.ts`.

Test first: the catalogue has 13 keys in a pinned order; `community_admin`, `org_owner`, `org_admin` hold both new keys; `staff`, `safeguarding_officer`, `volunteer_coordinator`, `content_editor`, `finance`, `member` hold neither; a custom role can be created with `groups.export`; an unknown key is refused (400) at the route and by the CHECK; the capabilities answer reports `groups.manage`, `groups.export` and `groups.basic` for a caller who has them and `false` for one who does not.

Does not break: the existing 11 keys and bundles unchanged (whole-object `toEqual`).

## Task 3 — gender and address on adult contacts

Files: `modules/core/people/domain/` (validation), `modules/core/people/infrastructure/person.ts` (create, read), `update-person.ts`, `packages/contracts/src/people.ts:82-113, :338-365`, `apps/api/src/people-routes.ts` (create, read, update bodies), tests next to each, `apps/api/src/people-routes.integration.test.ts`.

Test first:

- Fixtures: minors born about 8 years before the real clock, adults about 40, never a fixed calendar date (all tasks).
- Domain: gender in `male|female|other|null`; address trimmed, ≤500, line breaks kept, empty → null.
- Integration: create and update an adult with both; read decrypts both; the stored bytes are not the plaintext (raw `select`); AAD binds `chub/field/v1`, the label, the row id and the community id: opening an address under the gender label fails, opening it with another person's row id fails, and the same for gender; a minor's gender or address is never written: the people functions refuse both fields for a minor with `invalid_input` before sealing, and the routes keep answering a child's id as not found as today; update with a stale version answers 409 and writes nothing; no value appears in the audit row or captured logs (fixture strings grepped).
- Routes: `people.manage` required for writes (a `people.view` holder sending `gender` gets 403 and nothing changes) and `people.view` for read; cross-organisation and cross-community ids answer 404 for create-into-family, read and update.

Does not break: existing contracts stay strict; old clients that omit the new fields leave them unchanged on update.

## Task 4 — activity: writers, detail and read route

Files: `modules/core/people/infrastructure/activity.ts` (new `recordPersonActivity`, `listPersonActivity` returns `detail`, newest first, limit 100), existing writers moved onto the helper with no behaviour change: `person.ts:280-293`, `guardian.ts:138, :264` (still on the child's row; never returned on an adult's feed), `tags.ts:82, :118`; new writers: `update-person.ts` (`updated` with `{fields}` from the keys of `changes`, `:173`), `person-status.ts:31` (`status_changed` with `{status}`), `household-members.ts:46, :226` (`household_joined`, `household_left`), `life-event.ts:307, :432` (`life_event_added`, `life_event_updated`), `modules/core/people/public/index.ts`, `packages/contracts/src/people.ts` (activity body and response), `apps/api/src/people-routes.ts` (`POST /v1/people/activity`), tests.

Test first:

- The existing guardian writers keep writing on the child's row (`guardian.integration.test.ts:163-165, :250, :272, :408, :918` stay green unchanged); `listPersonActivity` still returns `null` for a minor.
- `recordPersonActivity` accepts only the per-kind detail keys of the spec (`fields` from a fixed list of field names; `groupId`; `role`; `householdId`; `lifeEventId`) and refuses anything else; it writes nothing for a minor.
- Each writer above writes exactly one row of its kind for an adult and none for a minor.
- Route: `people.manage` required (a holder of `people.view` only gets 403); a person in another organisation or another community answers 404 with an empty body; a minor answers 404; `no-store`; at most 100 entries, newest first; `actorName` is the actor's linked adult's name in this community (`readLinkedContacts`, `modules/core/people/infrastructure/linked-contacts.ts:63`), else `null` with `actorKind: "staff"`, or `actorKind: "system"` when there is no actor. Group names are resolved in the route through the groups public API. No family label is ever returned, for any caller (test with a `people.restricted.read` holder too). No guardian kind is ever returned for an adult (test with an adult who is a guardian).

Does not break: existing activity rows (no `detail`) still read; the contact-delete purge still erases activity (`function-sweep` tests unchanged and green).

## Task 5 — groups: fields, list page and detail

Files: `modules/features/groups/domain/` (validation of the new fields, colour keys, meeting time), `infrastructure/groups.ts` (create and update take the new fields and `updatedAt` as version; `listGroupsPage`; `readGroupDetail`), `modules/core/people/public/index.ts` (new `sealCommunityField` / `openCommunityField` over the existing seal, used for `location`, label `groups.group_location`, row id the group id), `infrastructure/members.ts:471` (`activeGroupsForPersons` extended with role and colour; no new `groupsForPerson`), tests.

Test first:

- Validation for each field (category 1–60 after trim, colour keys, day 1–7, time `HH:MM` only with a day, location ≤200).
- `location` stored encrypted (raw bytes differ from plaintext) and decrypted on read; never returned by `listGroupsPage`.
- Update with a stale `updatedAt` raises `stale` and writes nothing; update of an archived group raises `group_archived`; restore when an active group took the name raises `duplicate_name`; create with members adds them in the same transaction and a bad member id rolls back the create.
- Location AAD: opening one group's location with another group's id fails, and opening it under the label `people.person_address` fails.
- `listGroupsPage`: search substring case-insensitive, category exact, status filter, 25 a page, ordered by name then id; counts (total, active, archived, total members); leaders are adults only for every caller; member counts exclude hidden contacts, and exclude children unless `childView` is `"admin"`; two organisations and two communities of one organisation never cross.
- `readGroupDetail`: `group_not_found` for another community's id; members as the spec's adult and child shapes, children only under `"admin"`, hidden contacts never.
- `activeGroupsForPersons`: role and colour returned; a person in another community gives an empty list; a child gets nothing unless `"admin"`.

Does not break: `createGroup` still records `groups.basic` usage last; duplicate-name races still pass (existing tests).

## Task 6 — groups: members and export

Files: `modules/features/groups/infrastructure/members.ts` (`addMembers` batch 1–50, same checks as `addMember`, one transaction; `removeMember` and `setMemberRole` write activity), `infrastructure/export.ts` (columns `given_name,family_name,role,email,phone,gender,address`), `modules/core/people/public/index.ts` (new `readRosterContacts`: adult email, phone, gender, address decrypted with the community key; nothing for minors), tests.

Test first:

- `addMembers`: refuses more than 50 and duplicate ids; any id in another community or organisation, hidden, or a minor fails the whole batch with `person_not_found` and adds nobody; an archived group refuses; each added adult gets one `group_added` activity row with `{groupId}`.
- `removeMember` writes `group_removed`; `setMemberRole` writes `group_role_changed` with `{groupId, role}`; neither writes a row for a child.
- A child target of `removeMember` is refused unless `childView` is `"admin"`, and of `setMemberRole` always (as `person_not_found`).
- Export: header and column order pinned; adults with decrypted values; a Community Admin's export has `Child n` rows with every other cell empty, role included; anyone else's has no child row; a leading `=` in an address or category is neutralised; one `groups.roster.exported` audit row with ids only; no fixture value in the audit row.

Does not break: existing export tests updated for the new header only; minor-members and hidden-members suites stay green.

## Task 7 — group routes and contracts

Files: `packages/contracts/src/groups.ts` (new) and its test, `packages/contracts/src/index.ts`, `apps/api/src/groups-routes.ts` (new), its unit test and `apps/api/src/groups-routes.integration.test.ts` (new), the route table wiring next to `people-routes.ts:828`, `POST /v1/people/groups` in `people-routes.ts`.

Test first (integration, using `createOrgAndCommunity` and `addCommunityToOrg`, `people-routes.integration.test.ts:772-819`):

- Every route: 403 with an empty body when the community lacks `groups.basic`; 403 when the caller lacks its permission (the spec's table), each route with its own test; 401 signed out.
- Every route that takes a group or person id, including `POST /v1/people/groups`: another organisation's and another community's id answers 404 with an empty body, and nothing is written.
- Read routes need `people.view`. The entitlement is checked before the permission on every group route and on export: both answer an empty 403, so the test observes the order with a spy on the permission lookup (`holdsPermission`), which must not be called when the entitlement is missing.
- A child row in `/v1/groups/members/list` (shape `{ kind, personId, label }` only) and in `/v1/people/groups` for a child: present for a Community Admin, absent for a holder of `people.view` and `people.restricted.read` who is not one. Leaders in `/v1/groups/list` are adults only for everyone.
- Role change of a child: 404 for everyone, the Community Admin included.
- Remove or role change of a child: 404 for a `groups.manage` holder who is not a Community Admin, 200 for a Community Admin.
- Restore 409 `duplicate_name`; update of an archived group 409 `group_archived`.
- No fixture value of gender, address or location appears in captured logs or audit rows after a full run of the file.
- `childView` comes from `community_admin` (`modules/core/access/infrastructure/community-admin.ts:8`), never from the body: a body field named `childView` or `includeRestricted` is refused by the strict contract (400).
- Export: `200`, `text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="group-members.csv"`, `no-store`.
- Every data answer `no-store`; a forced repository error answers 500 with an empty body and the log line carries no message or SQL.

Does not break: `apps/api/Dockerfile` and `image.test.ts` already include groups (checked, unchanged).

## Task 8 — packages/ui components

Files: `packages/ui/src/` `stat-card.tsx`, `dropdown-menu.tsx`, `combobox.tsx`, `searchable-list.tsx`, `colour-field.tsx`, `activity-feed.tsx`, their tests, `packages/ui/src/index.ts`. The brief carries each component's README from the design system (props, states, do and don't), copied by the reviewer agent into `.superpowers/sdd/`.

Test first: each component renders its README states; keyboard use (arrow keys, Enter, Escape, Tab out) for `DropdownMenu`, `Combobox`, `SearchableList`, `ColourField`; `ColourField` offers exactly the ten `tone-*` keys read from `packages/tokens` (a test compares against `tokens.json`) with a text name for each (colour is never the only signal); axe passes for each, plus a must-fail fixture where it applies; no hex value in component source (`check-tokens`).

Does not break: existing component exports unchanged.

## Task 9 — admin Groups screen

Files: `apps/admin/src/groups.tsx` (new) and `groups.test.tsx`, `apps/admin/src/shell.tsx:78-97` (routes `/groups`, `/groups/:id` with an opaque id only), `apps/admin/src/nav.tsx` (Groups under Contacts & Members, gated on `groups.basic` and `people.view`), `labels.ts`, `nav.test.tsx`.

Test first:

- Nav item hidden without `groups.basic` or without `people.view`.
- List: four StatCards with the API counts; columns; search, category and status filters send the right body; pagination; empty states.
- Create and edit: field validation, the child-name guidance text under the name, 409 `duplicate_name` under the name, 409 `stale` message.
- Group page: members table; child rows `Child n` with no link for a Community Admin; no Add, Remove, role or Archive controls without `groups.manage`; no Export button without `groups.export`; archived group shows "Restore to change members".
- Add members dialog: search, checkboxes, more than 50 refused, Add New Contact present only with `people.manage` and ticks the created contact.
- Export triggers a download from the response blob; nothing is written to the URL.
- axe on list, form, group page and dialog.

## Task 10 — admin Contact Details parity

Files: `apps/admin/src/all-contacts.tsx:1253-1331` (detail view), `apps/admin/src/contact-fields.tsx` (gender and address), `all-contacts.test.tsx`.

Test first: Gender and Address after Date of birth with "None" when empty; create and edit send both and clear them; Groups & Ministries panel hidden without `groups.basic`, chips in the group's tone with a Leader mark, add and remove only with `groups.manage`; Activity Logs hidden without `people.manage`, shows "n entries", the board's entry format with en-AU date and time, "By:" name or "A staff member" or "System"; no field value ever rendered in an activity title; axe.

**Checkpoint (before Task 11):** browser check in Brave through Playwriter against the local stack with synthetic data, at 1280px and 375px, light and dark: Groups list, create, group page, add members, export, archive and restore; Contact Details with gender, address, groups and activity. Screenshots go in the pull request.

## Task 11 — documentation and roadmap (last commit)

Files: `architecture.md` (§12.1 new classifications, the activity `detail` rule, the groups module note on fields and routes, and the §12.1 sentence that no group table holds a name or contact value, now false for `location`), `docs/roadmap.md` (`Groups screen` and `Contact Details parity` **done**, snapshot Last shipped, Phase 5 section: the importer duty to map Laravel gender values other than Male, Female and Other to `other` and Laravel colours to the nearest tone (O6); Open items: the child-name residual (O5), the deferred activity kinds, the group-name check left as guidance), `docs/work-split.md` (B1 Sensitive `yes (encryption)`).

Test: Prettier and the traceability check pass; the roadmap snapshot names this chunk as Last shipped.

## Amendment A1 (2026-12-06): catalogue with the CHECK, privileges pin with the grant

Found by the Task 1 implementer, who stopped before editing. `modules/core/access/db/schema.test.ts:205-219` (pin 14 of an earlier chunk) requires the custom-role CHECK list to equal `catalogue()` from `@community-hub/policy`, so the CHECK cannot widen in Task 1 while the catalogue widens in Task 2. `modules/core/people/infrastructure/privileges.integration.test.ts:149-208` pins the exact set of `app.persons` columns `app` may update, so the new grant changes it.

- **Task 1 also does the catalogue part of Task 2:** `packages/policy/src/decide.ts` (the 13-key `CATALOGUE`, bundles unchanged apart from the catalogue-derived ones), `modules/core/access/domain/role.ts:26-38`, `packages/contracts/src/access.ts:118` (the catalogue list only), and the tests that pin the catalogue: `packages/policy/src/decide.test.ts`, `modules/core/access/domain/role.test.ts`, `modules/core/access/db/schema.test.ts` (the pin-14 test keeps asserting equality with `catalogue()`; only its expected length becomes 13), `modules/core/access/infrastructure/invitation-accept.integration.test.ts:2635-2714` (the length and its description), `packages/contracts/src/access.test.ts`, `apps/api/src/access-routes.test.ts:381-393`. Task 2's catalogue tests (13 keys in pinned order, built-in role bundles, custom role with `groups.export`, unknown key refused at route and CHECK) move here, and pins 1, 2 and 37 run in Task 1.
- **Task 1 also updates** `modules/core/people/infrastructure/privileges.integration.test.ts` (`allowedColumns` gains `gender` and `address`; the exact-equality assertion stays).
- **Task 2 keeps only the capabilities part:** the capabilities permission and entitlement allow-lists in `packages/contracts/src/access.ts:114-126` (`groups.manage`, `groups.export`, `groups.basic`), the mapping at `apps/api/src/access-routes.ts:1130, :1161`, and their tests; pin 38.
- No other change. Tests that build a role from `[...catalogue()]` (for example `apps/api/src/invitations.integration.test.ts:981`) follow the catalogue and need no edit; no source outside `packages/policy` and `apps/api/src/access-routes.ts:368, :389` reads the catalogue.

## Amendment A2 (2026-12-06): the 0026 migration test stops at 0026

Found by the Task 1 implementer, who stopped before committing. `packages/db/test/staff-2fa-setup-code-migration.integration.test.ts:203, :236-237` applies `0000`–`0025` from a capped copy, then applies the rest of the working tree with `applyProductMigrations` and asserts exactly one migration, `0026_`. With `0027` present it applies two and fails, on CI too.

- **Task 1 also updates that file:** the second step applies a copy of the folder capped at `idx <= 26` with `applyMigrations`, the pattern of `persons-status-source-migration.integration.test.ts:155-176`, so it still proves that exactly `0026` expands existing rows. Its assertions stay.
- **The new `0027` migration test uses the same capped pattern** (`idx <= 26` first, then `idx <= 27`), so the next migration does not break it.

## Amendment A3 (2026-12-06): tests that pin a shape a task changes on purpose

Found by the Task 2 implementer, who stopped before committing: `apps/api/src/access-flow.integration.test.ts:338, :369, :403` compare the live capabilities answer with an exact object, which Task 2 grows by three keys. This is the third stop of this kind (A1, A2).

- **Rule for every task:** when a task changes on purpose an exact list, count, column set, response shape or migration sequence that an existing test pins, that existing test may be updated to the new value, and nothing else in it may change. The implementer lists each such file in the report with the assertion it changed. Relaxing an assertion (for example `toEqual` to `toMatchObject`, or removing a key from the expectation) is still forbidden, and a test that fails for any other reason is still a stop.
- **Task 2 also updates** `apps/api/src/access-flow.integration.test.ts` (the three keys in the three expected objects: `true` for the holder of the catalogue with `groups.basic` on, `false` otherwise).

## Amendment A4 (2026-12-07): a shared Dialog, and a contact link

Found reviewing Task 9 (`2042f58`): the screen needed a form dialog, `packages/ui` has none (its `Drawer` is the dark navigation drawer), and the admin cannot import Base UI directly, so the implementer wrote a local modal with its own focus handling. The members table also has no "View contact" link, because a contact has no address in the admin (All Contacts opens its panel from screen state).

- **Fix C1 (on Task 9):** `packages/ui/src/dialog.tsx` with its test and axe test, a `Dialog` (the design system names it) on the Base UI Dialog primitive: title, description, body, footer actions, focus moves in and returns to the opener, Escape closes, scroll lock, `aria-modal`. `apps/admin/src/groups.tsx` uses it for create, edit and Add members and drops its local modal. Pin `u7`: the Dialog returns focus to the opener on close.
- **Task 10 also:** All Contacts opens a contact's panel from `/contacts?person=<opaque id>` (the id is checked by the API as today: another community's id, a hidden contact or a child the caller may not see answers the same "not found" panel as now, and nothing about the person is put in the URL beyond the id); the group page's adult rows link "View contact" to it. Pin `u8`: a child row never gets the link.
- **Task 9 file list** also covers `apps/admin/src/people-access.tsx` and its test (the admin reads the groups capabilities there).

## Amendment A5 (2026-12-07): merge main after the Bulletins chunk

Found when the pull request opened: it conflicts with `main`. PR #104 (media storage and Bulletins) merged first, with its own migration `0027_media_storage_bulletins` (it widens the custom-role permission CHECK with `bulletins.manage`) and the same catalogue, capabilities, nav, shell, route-count and docs files this chunk changes.

- Merge `origin/main` into the branch with a merge commit (no rebase, no force push).
- This chunk's migration becomes `0028`: delete `0027_last_outlaw_kid.sql`, its snapshot and journal entry, and generate again from the merged schema on top of main's `0027` snapshot; hand-append the same `GRANT UPDATE (gender, address) ON app.persons TO app;`. The CHECK holds the 14 keys: main's 12 (with `bulletins.manage`) plus `groups.manage`, `groups.export`. The SQL is otherwise the same as before.
- The catalogue (`decide.ts`, `role.ts`, the access schema and their tests) keeps main's order and appends `groups.manage`, `groups.export` after `bulletins.manage`; the capabilities allow-lists, the admin nav, shell routes, `people-access.tsx`, the API route list and count, `architecture.md`, `docs/roadmap.md` and `docs/work-split.md` hold both chunks' entries.
- Migration tests: `groups-contact-details-migration.integration.test.ts` caps at `idx <= 27` then `idx <= 28`; the 0026 test keeps a cap (whichever of main's and A2's forms, as long as it proves exactly `0026_` applied).
- Then the full local gate, and every pin of this chunk again through `pinrun` (pins 1, 36, 46 patch the new `0028` file).

## Security-relevant settings: pin and weakening

Each weakening is run once in a scratch tree by the reviewer agent's pin runner, the named test must fail, and the source is restored. Never committed.

| #   | Setting                                                                  | Test that pins it (task)                          | Source change that must make it fail                                    |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------- | ----------------------------------------------------------------------- |
| 1   | Custom-role CHECK has exactly the 13 keys                                | migration integration test (T1)                   | Drop `groups.export` from the CHECK list                                |
| 2   | `staff` does not hold `groups.manage`                                    | `decide.test.ts` (T2)                             | Add `groups.manage` to the `staff` bundle                               |
| 3   | Address and gender sealed with their own AAD labels                      | label-swap must-fail (T3)                         | Use `people.person_gender` for both                                     |
| 4   | Address stored encrypted                                                 | raw-bytes test (T3)                               | Write the plaintext bytes                                               |
| 5   | No gender or address written for a minor                                 | minor write test (T3)                             | Remove the adult-only guard                                             |
| 6   | Activity detail keys per kind                                            | `recordPersonActivity` test (T4)                  | Allow a `value` key on `updated`                                        |
| 7   | No new-kind activity row for a minor                                     | writer tests (T4)                                 | Remove the minor guard for new kinds in `recordPersonActivity`          |
| 8   | Activity route needs `people.manage`                                     | route test (T4)                                   | Check `people.view` instead                                             |
| 9   | Activity route scoped to the community                                   | cross-community test (T4)                         | Drop the person-in-community check                                      |
| 10  | Group location stored encrypted                                          | raw-bytes test (T5)                               | Write the plaintext                                                     |
| 11  | Group update version                                                     | stale test (T5)                                   | Remove the `updated_at` comparison                                      |
| 12  | Children left out of counts unless admin; never leaders                  | list-page minor fixture (T5)                      | Ignore `childView` in the count query; drop the adult filter on leaders |
| 13  | Hidden contacts left out of members and counts                           | hidden fixture (T5)                               | Remove the `deleted_at is null` filter                                  |
| 14  | Batch add checks every id is in the community                            | cross-community batch test (T6)                   | Check only the first id                                                 |
| 15  | Batch size at most 50                                                    | batch test (T6)                                   | Raise the limit to 51                                                   |
| 16  | CSV formula guard on new columns                                         | export test (T6)                                  | Skip the guard for `address`                                            |
| 17  | Export audit append                                                      | export test (T6)                                  | Remove the audit call                                                   |
| 18  | Child rows in export only for a Community Admin                          | export test (T6) and route test (T7)              | Pass `"admin"` regardless of role                                       |
| 19  | Each group write route needs `groups.manage`                             | per-route tests (T7)                              | Check `people.view` on `/v1/groups/members/add`                         |
| 20  | Export needs `groups.export`                                             | route test (T7)                                   | Check `groups.manage` instead                                           |
| 21  | `groups.basic` gate on every group route                                 | per-route tests (T7)                              | Remove the entitlement check on `/v1/groups/list`                       |
| 22  | Group id scoped to the community                                         | cross-organisation and cross-community tests (T7) | Remove the community predicate in `readGroupDetail`                     |
| 23  | `childView` never from the body                                          | strict-contract test (T7)                         | Make the contract non-strict and read `childView` from the body         |
| 24  | `no-store` on data answers                                               | route tests (T7)                                  | Remove `noStore` from the export answer                                 |
| 25  | Admin hides write controls without `groups.manage`                       | `groups.test.tsx` (T9)                            | Show the Add members button for `people.view`                           |
| 26  | Admin hides Activity Logs without `people.manage`                        | `all-contacts.test.tsx` (T10)                     | Gate the panel on `people.view`                                         |
| 27  | Group read routes need `people.view`                                     | per-route tests (T7)                              | Remove the permission check on `/v1/groups/read`                        |
| 28  | Entitlement checked before permission (reads, writes, export)            | spy ordering tests (T7)                           | Swap the order in `/v1/groups/members/add`                              |
| 29  | Child rows (label only) in member list and contact groups only for admin | route tests (T7)                                  | Derive `childView` from `people.restricted.read`; return a child's role |
| 30  | Child remove or role change needs `community_admin`                      | route test (T7), members test (T6)                | Drop the child check in `removeMember`                                  |
| 31  | Gender sealed with its own label and row id                              | AAD tests (T3)                                    | Seal gender with the person's household id as row id                    |
| 32  | Group location label and row id                                          | location AAD must-fail tests (T5)                 | Open and seal location under `people.person_address`                    |
| 33  | No value in audit rows or logs                                           | log and audit grep (T3, T7)                       | Add the address to the `people.person.updated` audit `targetIds`        |
| 34  | `people.manage` on gender and address writes                             | route test (T3)                                   | Accept `people.view` on `/v1/people/update`                             |
| 35  | `/v1/people/groups` scoped to the community                              | cross-community test (T7)                         | Drop the person-in-community check                                      |
| 36  | Check constraints (colour keys, day, time needs day, kinds)              | schema and migration tests (T1)                   | Remove `cyan` from the colour check                                     |
| 37  | `groups.export` withheld from non-catalogue roles                        | `decide.test.ts` (T2)                             | Add `groups.export` to `content_editor`                                 |
| 38  | Capabilities report the new keys                                         | capabilities test (T2)                            | Drop `groups.manage` from the capabilities allow-list                   |
| 39  | No family label in activity                                              | activity route test (T4)                          | Return the household label in the activity answer                       |
| 40  | Reader refuses a minor (guardian rows never shown)                       | activity route and reader tests (T4)              | Remove the minor guard in `listPersonActivity` (`activity.ts:32`)       |
| 43  | Gender and address on create need `people.manage`                        | route test (T3)                                   | Accept `people.view` on `/v1/people/create`                             |
| 44  | No value in logs or error bodies                                         | log and 500-body tests (T3, T7)                   | Log the update body on a stale-version refusal                          |
| 45  | `/v1/people/groups` needs `people.view`                                  | route test (T7)                                   | Remove the permission check on `/v1/people/groups`                      |
| 46  | Column grant on `gender` and `address`                                   | grant test (T1)                                   | Drop the `GRANT UPDATE (gender, address)` line                          |
| 47  | No role change for a child                                               | members test (T6), route test (T7)                | Allow `setMemberRole` on a child under `"admin"`                        |
| 41  | Archived group not editable                                              | update test (T5, T7)                              | Remove the archived check in `updateGroup`                              |
| 42  | Restore refuses a taken name                                             | restore test (T5, T7)                             | Skip the name check in `restoreGroup`                                   |

## Reviews

- Spec and plan drafted by the reviewer agent, Claude Opus 5.5. Independent check (2026-12-06): Claude Haiku 5.5 in a fresh session, round 1 NOT READY (13 findings, all applied), re-check READY WITH FIXES (N1–N14, all applied). No third round (AGENTS.md §2).
- Each task: the reviewer agent (Claude Opus 5.5) reviews the diff against this plan and the spec, re-runs the task's tests and the pins above from tee'd logs, and weakens source in a scratch worktree.
- Spec and plan gate: one independent check in a fresh session, on a model that is neither the reviewer agent's (Opus) nor the implementer's.
- Merge gate: one independent check, plus the second review for a sensitive chunk (encryption) started when the pull request opens, on a model that is none of the implementers' and not Opus.

## Owner decisions

- **Implementer:** Antigravity (agy) on its configured Gemini model; Claude Sonnet 5.5 if agy is out of quota (standing permission). Recorded per task in the pull request.
- **Independent checks and the second review:** Haiku 5.5 or Fable, never Opus or an implementer's model. If Sonnet implements any task, Sonnet is excluded too.
- **Deviations:** an extra attempt, an implementer switch or a plan amendment is recorded in the pull request; amendments follow the reviewer's recommendation (standing permission) and are reported.
- **Project owner (§12):** O1–O6 answered (a) on 2026-12-06, with the notes recorded in the spec.
- **Staging:** not unparked; the next lane A milestone proof covers this chunk.
- **Next chunk:** chosen by the chunk owner after the merge.
