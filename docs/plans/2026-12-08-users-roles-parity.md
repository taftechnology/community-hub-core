# Plan: Users & Roles parity

Spec: docs/specs/2026-12-08-users-roles-parity.md
Status: approved (2026-12-08, Adnan Bin Hossen)
Branch: feat/2026-12-08-users-roles-parity

Ten tasks, one commit each, test first. Every task runs `pnpm gate` and tees every test run to `.superpowers/sdd/logs/<task>/`. Allowed failures on Windows are only the known ones: the drizzle generate ENOENT, the image-publish symlink EPERM, the `migrate.integration` and `plaintext-dist` timeouts, and the `tooling/local-stack` certificate and `tooling/proof` tests that also fail on plain `main` on Windows. Any other failure is reported with its log, and the reviewer checks it against plain `main` before it is accepted; the pull request lists every exception (AGENTS.md §9). A fresh worktree runs `pnpm install --frozen-lockfile` and `pnpm build` before the gate. `apps/api` tests run against the built `@community-hub/db` and `@community-hub/access`; rebuild them after Tasks 1 to 5. Turbo cache is bypassed (`--force`) for tests that read files outside their package (the migration SQL, the scan tests).

Tests use the injected clock (`now`) and fixed instants, never the real clock. New tests are named `b2b pin N: …` for the pins below. Two-organisation fixtures for everything tenant-scoped: organisations A and B, communities A1 and A2 in A, B1 in B, and one user who is a member of both A and B.

Migration wave: **expand only**, one migration `0033_*` in Task 1: three new columns (one with a default), a unique partial index, two column `UPDATE` grants to `app`, a replaced function, a new function and three new policies. If another lane merges `0033` first, follow `docs/work-split.md` (delete ours, its snapshot and journal entry, merge `origin/main`, regenerate).

Rollback: revert the pull request. `0033` stays: with the code reverted nothing writes `status` (rows stay as they are, and the old code ignores the column), nothing reads `name` or `description`, nothing calls the removal function, and the replaced `app.user_role_communities` returns what it did before for active members. A member deactivated at rollback time regains access, so the pull request's rollback note says to reactivate or remove deactivated members before reverting. The new policies only let `migrator` read and delete rows of the organisation set in the transaction, and only the removal function runs as `migrator`.

## Task 1 — migration 0033, schema and manifest

Files: `modules/core/access/db/schema.ts` (`organisation_members.status`, `custom_roles.name`, `custom_roles.description`, their CHECKs and the unique index), `packages/db/drizzle/0033_*.sql` + snapshot + `_journal.json` (columns and index generated with `pnpm --filter @community-hub/db exec drizzle-kit generate`; the column grants `GRANT UPDATE (status) ON app.organisation_members TO app` and `GRANT UPDATE (name, description) ON app.custom_roles TO app`, the functions and the policies hand-written below, as `0019`, `0025` and `0030` did), `modules/core/access/module.manifest.ts`, `modules/core/access/domain/manifest.test.ts`, a new `packages/db/test/users-roles-parity-migration.integration.test.ts`. Existing migration tests that assert "the last migration is N" are capped at their own index, and only that.

Test first:

- Schema test: the three columns, types, default, CHECKs and the unique index `(org_id, community_id, lower(name)) where name is not null`.
- Migration integration test (Docker database):
  - Column grants: `has_column_privilege('app', 'app.organisation_members', 'status', 'UPDATE')` and the same for `custom_roles.name` and `custom_roles.description` are true; for `organisation_members.source` and `custom_roles.key` false; `has_table_privilege('app', …, 'UPDATE')` stays false on both tables.
  - Existing `organisation_members` rows read `active`; `status = 'suspended'` is refused; `name = ''`, a 101-character name, `description = ''` and a 501-character description are refused; `null` is accepted for both; two roles in one community named `Leaders` and `leaders` are refused; the same name in two communities is accepted.
  - `app.user_role_communities`: a user with a community grant in A1 and an organisation grant in B gets `{A1, B1}`; with their A membership `deactivated` they get `{B1}`; with their B membership `deactivated` instead, `{A1}` (both branches); set back to `active`, `{A1, B1}`. The existing B2 migration test passes unchanged.
  - `app.remove_organisation_member`: `prosecdef` true, owner `migrator`, `proconfig` holds `search_path=pg_catalog, app`, `EXECUTE` held by `app` only (not `PUBLIC`, `identity`, `platform`). It raises with its own message `remove_organisation_member needs a tenant scope` (asserted by text, so a cast error does not pass) with `app.org_id` unset (`NULL`); through `withUnscopedAppTransaction` (`''`); with `app.org_id` set and `app.community_id` unset; and a null-argument message with a null argument.
  - Scoped to A1, for user U who holds an organisation grant in A, community grants in A1 and A2, links in A1 and A2, and a membership with a grant and a link in B: it returns 1; U has no grant, link or membership left in A (checked as `migrator` with no scope, both communities); every B row of U is unchanged; another user's A1 and A2 rows are unchanged. Called again it returns 0.
  - Policies: `user_links_definer_read` is `FOR SELECT TO migrator` with the `app.org_id` predicate (as `migrator` scoped to A it sees A's links in A1 and A2 and none of B's); `community_role_grants_definer_delete` and `user_links_definer_delete` are `FOR DELETE TO migrator` with the `app.org_id` predicate; `relforcerowsecurity` is still true on the four tables; `app` scoped to A1 still sees only A1's links and grants.
- Manifest test: whole-manifest `toEqual`; `dataClasses` has `organisation_members.status`, `custom_roles.name` and `custom_roles.description`, all `internal`.
- `packages/db/src/generate.test.ts` still proves no schema file imports a value from `@community-hub/db`.

Does not break: no existing column changes type; the B2 function keeps its signature and grants.

## Task 2 — grant readers ignore deactivated members; last active owner; scans

Files: `modules/core/access/infrastructure/grants.ts` (`loadActor` at `:143`, `revokeRole` owner count at `:767-773`), `holds-permission.ts`, `holds-any-grant.ts`, `community-admin.ts`, `second-factor-reset.ts` (actor side; target side unchanged), `apps/api/src/access-routes.ts` (`allows()` at `:280-299`), their tests, a new `modules/core/access/infrastructure/grant-readers.test.ts` (the reader scan) and a new `modules/core/access/infrastructure/member-removal-caller.test.ts` (the single-caller scan: the name `remove_organisation_member` may appear only in migration `0033` and, from Task 5, in `member-removal.ts`; the test excludes its own file).

Each reader joins `app.organisation_members` on `(org_id, user_id)` with `status = 'active'` for the grants it decides from. `loadDirectory`'s listing does not filter; `allows()` skips the grants of users whose status is not `active` (the directory carries each user's status for that).

Test first, each with a member who holds the role and is then deactivated:

- `loadActor`: no organisation or community role and no custom permission; `allows` false.
- `holdsPermission`: false for a permission the role gives.
- `holdsAnyGrant`: false; the billing guard and the capabilities route (`access-routes.ts:1169`) treat them as holding nothing.
- `community-admin.ts`: a deactivated `community_admin` is not a community admin; `POST /v1/people/minors/view` (`minor-view-routes.ts:169`) and `/life-events/view` (`:181`) refuse them.
- `second-factor-reset.ts`: a deactivated `org_owner` may not reset; an `org_admin` still may not reset a deactivated `org_owner` (target read without the filter).
- `allows()` in `access-routes.ts`: a deactivated holder of `access.roles.manage` cannot create a role; the users list still shows their grants.
- A member deactivated in A keeps their permissions in B.
- `revokeRole`: owners O1 active and O2 deactivated: revoking O1's `org_owner` is refused `last_owner`; revoking O2's succeeds; with O1 and O3 both active, revoking O1's succeeds.
- Reader scan: every non-test `.ts` file under `modules/`, `apps/` and `packages/` (excluding `dist/`, `node_modules/` and `packages/db/drizzle/`) whose text names `organisation_role_grants`, `community_role_grants`, `user_links`, `guardian_links`, `organisationRoleGrants`, `communityRoleGrants`, `userLinks` or `guardianLinks`. The set equals an allow-list built from the tree as it is at this task, each file with one class and a one-line reason (spec, Rules touched): decision reader (the six above, each with its pin), display or data (at least `bulletin-routes.ts`, `people-routes.ts`, `invitations.ts`, `delete-blockers.ts`, `guardian.ts`, `household.ts`, `household-members.ts`, `person-delete.ts` and `access-facts.ts` with the note "`hasGuardianView` has no caller; the first caller adds the status rule"), writer (`grants.ts`, `custom-roles.ts`, the removal and status modules from Tasks 4 and 5) or schema (schema files, `drizzle.schema.ts`, `module.manifest.ts`). A new file fails until it is classified. The test does not check classes by text; the per-reader pins do.
- Roadmap open items (in Task 10): "The first caller of `hasGuardianView` must ignore a deactivated member (ADR 0029)."

Does not break: an active member's permissions are unchanged (existing tests pass untouched).

## Task 3 — edit a custom role; name and description

Files: `packages/contracts/src/access.ts` (create body `name`, `description`; `updateCustomRoleBody`; role view `name`, `description`), `modules/core/access/domain/role.ts` (`parseRoleName`, `parseRoleDescription`), `modules/core/access/infrastructure/custom-roles.ts` (`updateCustomRole`, name and description on create), `modules/core/access/public/index.ts` (`access.custom_role.updated` action and purpose), `modules/core/access/infrastructure/audit-registration.test.ts`, `apps/api/src/access-routes.ts` (`POST /v1/access/custom-roles/update`, `billing: "write"`; name and description in `CustomRoleView` at `:111`), tests beside each.

Test first:

- Domain: name trimmed 1 to 100 else `invalid_name`; description trimmed 1 to 500 else `invalid_description`.
- Repository (Docker database): update takes `lockOrganisation` before `loadActor`; replaces name, description and the permission set in one transaction; writes one `access.custom_role.updated` row with the role id only; `Leaders` when `leaders` exists in this community → `duplicate_name`; the same name in another community is fine; create stores both fields and refuses a duplicate name.
- Authorisation: without `access.roles.manage` → 403 with a denial row; D1: an actor with `access.roles.manage` but without `people.restricted.read` cannot add it (403), and cannot remove it from a role that has it (403); with it, both succeed.
- Tenancy: a role id from A2, scoped to A1 → `not_found`; a role id from organisation B, scoped to A → `not_found`.
- Route: strict body (an extra field → `400`); with billing read-only, update is refused as other writes are; create without name or description → `400`; the role view carries `name` and `description` (`null` for a legacy row).

## Task 4 — deactivate and reactivate; status on the users list

Files: `packages/contracts/src/access.ts` (`memberActionBody`, `userListItem.status`), a new `modules/core/access/infrastructure/member-status.ts` (`setMemberStatus`), `modules/core/access/public/index.ts` (`access.member.deactivated`, `access.member.reactivated`, actions and purposes), `audit-registration.test.ts`, `modules/core/access/infrastructure/second-factor-reset.ts` (the authorisation helper's purpose type, `:17-18`, widened to the new purposes so deactivate, reactivate and remove reuse it), `apps/api/src/access-routes.ts` (the two routes, deactivate `billing: "read"`, reactivate `billing: "write"`; `status` on users list rows), tests beside each.

Test first:

- Lock before `loadActor`.
- Authorisation (D2), for both deactivate and reactivate, each refusal writing `access.permission.denied` with the action's purpose: an `org_admin` acts on a `staff` member (200); an `org_admin` on an `org_owner` (403), active or deactivated; an `org_admin` reactivates another `org_admin` (200); a holder of a custom role with every catalogue permission, including `access.users.manage`, and no organisation role (403); self (422); a user who is a member of B only (404).
- Effect: after deactivation the member's next request to the household list route (`household-routes.ts:309`, `holdsPermission`) in A1 and in A2 is refused; their request in B succeeds; `POST /v1/access/communities/list` omits A1 and A2; after reactivation all succeed with the same roles.
- Repeat deactivate and repeat reactivate are `200` with no new audit row.
- Audit rows carry the target user id only.
- Users list: `status` is `active`, `deactivated`, or `null` for a link holder with no membership row; on hidden rows too.
- D4: granting a role to a deactivated member succeeds and gives nothing until reactivation; a deactivated member who accepts an invitation gets its grant and stays deactivated.
- A deactivated member's pending invitation, sent before deactivation, is voided on accept (inviter no longer holds the role).
- Billing: with billing read-only, deactivate succeeds and reactivate is refused as other writes are.

## Task 5 — remove from organisation

Files: `packages/contracts/src/access.ts`, a new `modules/core/access/infrastructure/member-removal.ts` (`removeMember`), `modules/core/access/public/index.ts` (`access.member.removed` action and purpose), `audit-registration.test.ts`, `apps/api/src/access-routes.ts` (`POST /v1/access/members/remove`, `billing: "read"`: inside the app transaction authorise, then `readFreshnessRefusal`, then `consumeFreshFactor` through `deps.checkout("identity", …)`, which commits on its own as the reset's spend does (`:642-667`), then `removeMember`, then audit), the single-caller scan updated to name `member-removal.ts`, tests beside each.

Test first:

- Same authorisation cases as Task 4 (D2).
- Fresh check (D3): without a fresh second factor `403 fresh_required`; from a backup-code session `403 recovery_session`; nothing is deleted in either case; after one successful removal, a second removal in the same five-minute window is refused `fresh_required` (the factor was spent).
- Order: a refused authorisation leaves the fresh factor unspent and the rows intact. A `not_fresh` or `recovery` outcome from the spend itself returns the matching `403` and removes nothing.
- Billing: with billing read-only, remove still succeeds.
- Effect (two organisations): the member's grants and links in A1 and A2 and their A membership are gone; their B membership, grants and links remain; their person record, `identity.users` row and sessions remain; their next request in A is refused and in B succeeds; one `access.member.removed` row with the user id only.
- A failure injected after the spend (the function raising) removes nothing and the factor stays spent.
- A user with no membership row → `404`; removing twice → `404` the second time.
- The organisation's invitation rows are unchanged.

## Task 6 — admin: role name, description and edit

Files: `apps/admin/src/users-roles.tsx` (or a new `apps/admin/src/role-editor.tsx` it imports), `apps/admin/src/users-roles.test.tsx`, and wherever the grant and invitation forms label a custom role (`apps/admin/src/invitations.tsx`, `role-labels.ts`).

Test first (stale-response rules: a generation guard on every response, after writes and after `json()`; each guard pinned by a test that fails without it; non-200 responses with JSON bodies; a StrictMode render test; no real waits; exact request counts):

- Create form has required Name and Description beside "Custom role key"; the request carries them; `409 duplicate_name` shows under Name.
- Each custom role shows its name (or key), the key in muted text, and its description or "No description".
- Edit is rendered only when the caller holds `access.roles.manage` and every permission of the role; opens the dialog filled in; switches for permissions the caller does not hold are disabled with the note; Save sends name, description and permissions once; success closes, toasts "Role <name> updated." and reloads; `409` under Name; `404` shows "This role no longer exists." and reloads; `403` shows the permission message. Escape closes with no request; focus returns to Edit.
- Grant form, invitation form and users list show the custom role's name.
- axe passes on the open dialog.

## Task 7 — admin: status, row menu, deactivate, reactivate, remove

Files: `apps/admin/src/users-roles.tsx` (or a new `apps/admin/src/member-actions.tsx`), `apps/admin/src/users-roles.test.tsx`.

Test first (same stale-response rules):

- Status badge "Active" or "Inactive" with the word; "Not a member" with no menu for `status: null`.
- Row menu rendered only for an `org_owner` or `org_admin` caller; not on the caller's own row; not on an owner's row for an `org_admin`; labelled "Actions for <name>" or "Actions for this user".
- Deactivate: the dialog's title and body as the spec; Cancel sends nothing; confirm sends one request; success toasts "<name> deactivated." and the badge reads "Inactive"; focus returns to the menu button.
- Reactivate: one click, one request, toast.
- Remove: runs the fresh-check flow first, then the dialog; success toasts and drops the row; `fresh_required` and `recovery_session` show the reset's messages and the row stays.
- axe passes with the menu and each dialog open.

## Task 8 — admin: count cards, search, role filter

Files: `apps/admin/src/users-roles.tsx`, `apps/admin/src/users-roles.test.tsx`.

Test first:

- Four cards with exact counts from a fixture that includes a deactivated admin and a link holder with no membership: Total users, Active users, Roles, Admins (spec definitions, D5).
- "Search users" filters by name or email, case-insensitive; a hidden row never matches a term; clearing restores the list in the same order.
- "Filter by role" lists All roles, then the roles held here, built-in labels first, custom roles by name; filtering combines with search.
- Empty result shows "No users match your search." and Clear filters restores everything.
- Inside `#invite-user`, `getByLabelText("Role", { exact: true })` still finds exactly one field (the proof harness's scoped selector, `tooling/proof/journeys/lib/invite.ts:17-20`).

## Task 9 — browser check

No commit unless a fix is needed (a fix is its own task commit with its test, reviewed as an amendment). The reviewer agent drives the open Brave through Playwriter against a local stub or local stack with synthetic data: Settings → Users & Roles at 1280px and 375px, light and dark; create and edit a role; deactivate, reactivate and remove (with the fresh check); search and filter; keyboard only through the row menu and each dialog; axe on each view. Screenshots (codes and keys blurred) and results in `.superpowers/browser-check/`, linked in the pull request body.

## Task 10 — documentation and roadmap (last commit)

Files: `docs/adr/0029-member-status-and-removal.md` (O1, O2, O3, the residuals: sessions stay valid elsewhere, the removal function's organisation binding, a rollback reactivates deactivated members), `architecture.md` §11.1, `docs/roadmap.md` (row `Users & Roles parity` **done**, snapshot "Last shipped"), `docs/work-split.md` (B2b **Done.**). Prettier check.

Before the pull request: grep `tooling/proof` and the open pull requests' diffs for every admin label this chunk adds or changes ("Name", "Description", "Filter by role", "Search users", "Status", the row menu labels), and name any hit in the pull request body.

## Security-relevant settings: pin and weakening

Each weakening is run once in a scratch tree by the reviewer agent's pin runner; the named test must fail; the source is restored. Never committed.

| #       | Setting                                                                                 | Test that pins it (task)                                                                              | Source change that must make it fail                                                                                                                                                                                                                                                              |
| ------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1       | Status values are closed                                                                | migration test (T1)                                                                                   | Add `suspended` to the CHECK                                                                                                                                                                                                                                                                      |
| 2       | Name and description lengths                                                            | migration test (T1)                                                                                   | Drop the name CHECK; separately the description CHECK                                                                                                                                                                                                                                             |
| 3       | Role names unique per community, ignoring case                                          | migration test (T1)                                                                                   | Index on `name` instead of `lower(name)`                                                                                                                                                                                                                                                          |
| 4a      | Memberships list skips a deactivated organisation (community branch)                    | migration test (T1)                                                                                   | Drop the status condition from the community-grant branch                                                                                                                                                                                                                                         |
| 4b      | Same (organisation branch)                                                              | migration test (T1)                                                                                   | Drop it from the organisation-grant branch                                                                                                                                                                                                                                                        |
| 5       | Removal function is bound to the organisation                                           | migration test with `NULL`, `''` and community-unset scope, asserting the function's own message (T1) | Remove the `app.org_id` guard; separately the `app.community_id` guard                                                                                                                                                                                                                            |
| 6a–6b   | Removal touches one organisation only                                                   | B rows survive (T1)                                                                                   | Drop the `org_id` predicate from the `community_role_grants` delete **and** set its `…_definer_delete` policy to `USING (true)`; the same for `user_links` (one each). The organisation tables are held by their `org_isolation` policy as well; that is defence in depth, not pinned separately. |
| 7       | Removal reaches every community of the organisation                                     | A2 rows gone (T1)                                                                                     | Drop `user_links_definer_read`                                                                                                                                                                                                                                                                    |
| 8       | Removal policies are `SELECT`/`DELETE` to `migrator` only, each limited to `app.org_id` | migration test (T1)                                                                                   | `FOR ALL` instead of `FOR DELETE`; separately `TO PUBLIC`; separately `user_links_definer_read` `USING (true)` (the test that `migrator` scoped to A sees none of B's links fails)                                                                                                                |
| 9       | Removal function executable by `app` only, fixed search path, definer                   | migration test (T1)                                                                                   | `GRANT EXECUTE … TO PUBLIC`; drop `SET search_path`; drop `SECURITY DEFINER` (one each)                                                                                                                                                                                                           |
| 10a–10f | Each grant reader ignores a deactivated member                                          | the reader's test (T2)                                                                                | Remove the status join from `loadActor`; `holdsPermission`; `holdsAnyGrant`; `community-admin.ts`; `second-factor-reset.ts` actor side; `allows()` (one each)                                                                                                                                     |
| 11      | A new grant or link reader is caught                                                    | reader scan (T2)                                                                                      | Add a file under `modules/core/access/infrastructure/` that selects from `app.community_role_grants`                                                                                                                                                                                              |
| 12      | A second caller of the removal function is caught                                       | single-caller scan (T2, T5)                                                                           | Call `app.remove_organisation_member` from `grants.ts`                                                                                                                                                                                                                                            |
| 13      | Deactivated community admin cannot View a child's field                                 | both View route tests (T2)                                                                            | Remove the status join from `community-admin.ts`                                                                                                                                                                                                                                                  |
| 14      | Last owner counts active owners and the revoked holder's status                         | revoke tests (T2)                                                                                     | Count all owners; separately refuse whenever one active owner remains                                                                                                                                                                                                                             |
| 15      | Target owner check reads the record                                                     | admin vs deactivated owner (T2, T4)                                                                   | Apply the status filter to the target's roles                                                                                                                                                                                                                                                     |
| 16      | Edit role needs `access.roles.manage`                                                   | route test (T3)                                                                                       | Remove the `MANAGE` check from `updateCustomRole`                                                                                                                                                                                                                                                 |
| 17      | Edit role: new set held by the editor                                                   | repository test (T3)                                                                                  | Skip the new-set loop                                                                                                                                                                                                                                                                             |
| 18      | Edit role: current set held by the editor                                               | repository test (T3)                                                                                  | Skip the current-set loop                                                                                                                                                                                                                                                                         |
| 20      | Deactivate and reactivate need an organisation role                                     | custom-role holder refused (T4)                                                                       | Accept `access.users.manage` (deactivate); separately (reactivate)                                                                                                                                                                                                                                |
| 21      | Admin cannot act on an owner                                                            | test (T4)                                                                                             | Remove the owner check                                                                                                                                                                                                                                                                            |
| 22      | No self action                                                                          | test (T4, T5)                                                                                         | Remove the self check                                                                                                                                                                                                                                                                             |
| 24      | Deactivation refuses at the next request                                                | `people` route refused (T4)                                                                           | Remove the status join from `holdsPermission`                                                                                                                                                                                                                                                     |
| 25      | Remove needs a fresh second factor                                                      | test (T5)                                                                                             | Remove the `readFreshnessRefusal` call                                                                                                                                                                                                                                                            |
| 26      | Remove refused from a recovery session                                                  | test (T5)                                                                                             | Accept a backup-code session                                                                                                                                                                                                                                                                      |
| 27      | Remove spends the fresh factor                                                          | second removal refused (T5)                                                                           | Remove the `consumeFreshFactor` call                                                                                                                                                                                                                                                              |
| 28      | Remove authorised before anything is spent or deleted                                   | 403 leaves factor and rows intact (T5)                                                                | Move the authorisation after the function call                                                                                                                                                                                                                                                    |
| 29      | Audit rows are ids only                                                                 | each new action's test (T3–T5)                                                                        | Put the role name in `targetIds`                                                                                                                                                                                                                                                                  |
| 30      | Edit hidden unless the caller holds the role's permissions                              | admin test (T6)                                                                                       | Render Edit for every `access.roles.manage` holder                                                                                                                                                                                                                                                |
| 31      | Row menu hidden for non-admins, self and (for admins) owners                            | admin test (T7)                                                                                       | Render the menu for every row                                                                                                                                                                                                                                                                     |
| 32      | Remove runs the fresh check first                                                       | admin test (T7)                                                                                       | Skip the fresh-check step                                                                                                                                                                                                                                                                         |
| 33      | Hidden rows never match a search                                                        | admin test (T8)                                                                                       | Match on the user id or a hidden field                                                                                                                                                                                                                                                            |
| 34      | `app` may update only the new columns                                                   | column-privilege test (T1); Task 3 and 4 integration tests                                            | Remove either `GRANT UPDATE (…)` (the update fails with permission denied); separately grant table-wide `UPDATE` (the privilege test fails)                                                                                                                                                       |

Not pinned, because row level security also holds them and no single source change can make their test fail: the role lookup's `community_id` predicate in edit role (`custom_roles` `community_isolation`, `0007:65`) and the membership update's `org_id` predicate (`organisation_members` `org_isolation`, `0019:55`). Their two-community and two-organisation tests stay as regression tests.

## Reviews

- Spec and plan drafted by the reviewer agent, Claude Opus 5.5. Independent check round 1 (2026-12-08): Claude Haiku 5.5 in a fresh session, NOT READY (3 High, 11 Medium, 9 Low), all applied in revision 2. Re-check (2026-12-08): Claude Haiku 5.5 in a fresh session, NOT READY (3 High: missing column grants, reader-scan classification, `hasGuardianView`; 5 Medium; 8 Low), all applied in revision 3 without a third round (AGENTS.md §2); the reviewer agent recorded the changes in the session scratch.
- Each task: the reviewer agent reviews the diff against this plan and the spec, re-runs the task's tests and the pins above from tee'd logs, and weakens source in a scratch worktree.
- Spec and plan gate: one independent check in a fresh session on Claude Haiku 5.5 (neither Opus nor an implementer's model), plus at most one re-check.
- Merge gate: one independent check, plus the second review for a sensitive chunk (authentication, tenancy), started when the pull request opens, on a model that is none of the implementers' and not Opus.

## Owner decisions

- **Implementer:** Antigravity (agy), one task per run; Claude Sonnet 5.5 if agy is out of quota, hangs or misbehaves (standing permission). Recorded per task in the pull request.
- **Independent checks and the second review:** Haiku 5.5, never Opus or an implementer's model.
- **Deviations:** an extra attempt, an implementer switch or a plan amendment is recorded in the pull request; amendments follow the reviewer's recommendation (standing permission) and are reported.
- **Project owner (§12):** O1, O2 and O3 answered (a), with ADR 0029, on 2026-12-08; the conditions are in the spec and pinned (O1: pins 4a, 4b, 10a–10f, 13, 14; O2: pins 5–9, 12, and the deletion order in Task 1's test; O3: the parity table).
- **Staging:** not unparked; the next lane A milestone proof covers this chunk.
- **Next chunk:** chosen by the chunk owner after the merge.
