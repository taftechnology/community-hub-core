# Plan: Community memberships and tenant session audit

Spec: docs/specs/2026-12-07-community-memberships-session-audit.md
Status: approved (2026-12-07, Adnan Bin Hossen)
Branch: feat/2026-12-07-community-memberships-session-audit

Nine tasks, one commit each, test first. Every task runs `pnpm gate` and tees every test run to `.superpowers/sdd/logs/<task>/`. Allowed failures on Windows are only the known ones: the drizzle generate ENOENT, the image-publish symlink EPERM, and the `migrate.integration` and `plaintext-dist` timeouts. Any other failure is reported with its log, and the reviewer checks it against plain `main` before it is accepted; the pull request lists every exception (AGENTS.md §9). A fresh worktree runs `pnpm install --frozen-lockfile` and `pnpm build` before the gate. `apps/api` tests run against the built `@community-hub/db`; rebuild it after Task 1. Turbo cache is bypassed (`--force`) for tests that read files outside their package (the migration SQL, `ops-isolation.test.ts`).

Tests use the injected clock (`now`) for every time they compare, and fixed instants, never the real clock. Formatting tests fix the time zone. New tests are named `b2 pin N: …` for the pins below, so they never clash with the existing `pin N` names in `session.integration.test.ts`.

Migration wave: **expand only**, one migration `0030_*` in Task 1: a new table, a new function and two new `SELECT` policies. No column on an existing table changes. If another lane merges `0030` first, follow `docs/work-split.md` (delete ours, its snapshot and journal entry, merge `origin/main`, regenerate).

Rollback: revert the pull request. `0030` stays: nothing reads the table or calls the function once the code is reverted, and the policies only let `migrator` read rows it already owns. A later chunk may drop them.

## Task 1 — migration 0030, schema and manifest

Files: `modules/core/identity/db/schema.ts` (`session_events`), `packages/db/drizzle.schema.ts` (export it with `identityTables`), `packages/db/drizzle/0030_*.sql` + snapshot + `_journal.json` (table DDL generated with `pnpm --filter @community-hub/db exec drizzle-kit generate` on this machine, as `0027` and `0028` were; the Windows ENOENT is only `generate.test.ts` spawning drizzle-kit without its shim. Then hand-written SQL below it for the revokes, the function and the policies, as `0025` did), `modules/core/identity/module.manifest.ts`, `modules/core/identity/domain/manifest.test.ts`, a new `packages/db/test/memberships-session-audit-migration.integration.test.ts`. Existing migration tests that assert "the last migration is N" are capped at their own index (as amendment A2 of B1 did), and only that.

Test first:

- Schema test: `identity.session_events` columns and types as the spec's table (six columns, no `request_id`, no `org_id`); the three CHECKs parsed from the SQL; the index on `(user_id, occurred_at)`.
- Migration integration test (Docker database):
  - `identity` can `INSERT` and `SELECT`; `UPDATE`, `DELETE` and `TRUNCATE` as `identity` fail; `PUBLIC` holds no privilege on the table (`has_table_privilege`); `app` and `platform` hold no privilege on the table (`has_table_privilege`, so the test does not depend on schema `USAGE`).
  - Inserting `action = 'refreshed'` by name is refused; an unknown `method` is refused; a `signed_in` row with no method and a `signed_out` row with a method are refused.
  - `app.user_role_communities`: `prosecdef` true, owner `migrator`, `proconfig` holds `search_path=pg_catalog, app`, `EXECUTE` held by `app` only (not `PUBLIC`, `identity`, `platform`).
  - Fixtures: organisations A and B; communities A1 in A, B1 and B2 in B; user U with a community grant on A1; user V with an organisation grant in B and a community grant on A1 under a different role; user W with only a user link in A. Called as `app` through `withUnscopedAppTransaction`: U gets exactly `{A1}`; V gets exactly `{A1, B1, B2}`; W gets the empty set; each row carries the right slug; a null argument raises.
  - Scope cases: on a plain `app` connection with nothing set (`NULL`) it runs; through `withUnscopedAppTransaction` (`''`) it runs; with `app.org_id` set to a real organisation id it raises; with only `app.community_id` set it raises.
  - The organisation-grant expansion goes through `platform.communities`: adding a community B3 to organisation B adds it to V's set with no grant change.
  - The two new policies are `FOR SELECT TO migrator`; `relforcerowsecurity` is still true on both grant tables; `app` scoped to A still sees only A's grants.
- Manifest test: whole-manifest `toEqual`; `dataClasses` has the six `session_events.*` columns, all `internal`.
- `generate.test.ts` still proves no schema file imports a value from `@community-hub/db`.

Does not break: no existing column, check or policy changes.

## Task 2 — record tenant sign-ins

Files: `modules/core/identity/infrastructure/session.ts:151-183` (`createSessionInTransaction` takes an optional `record: { method }`; when given and the kind is `tenant`, it inserts the `signed_in` row with the family id it used (`input.refreshFamily ?? newId()`, `:162`), in the same transaction; `createSession` at `:115` gets no `record`), `modules/core/identity/infrastructure/session-events.ts` (new: the insert, used only by `session.ts`), `passkey.ts:490`, `second-factor.ts:600, :763, :775, :1558, :1690` (each passes its method), new `modules/core/identity/infrastructure/session-events.integration.test.ts`, and the existing passkey and second-factor integration tests.

Test first (integration, Docker database):

- Each of the six sites writes exactly one `signed_in` row with the right `method` (`passkey` at `passkey.ts:490` and `second-factor.ts:1690`, `totp` at `:763`, `backup_code` at `:775`, `factor_setup` at `:600` and `:1558`) and the new session's `refresh_family`. One test per site, so removing any one call fails one named test.
- Same transaction: with a test seam that makes the event insert throw, the session row is not created and the sign-in answers as a failure.
- A refused second step (wrong app code, used backup code, refused passkey assertion) writes no `signed_in`.
- An email code alone (`email-otp.ts:135`) writes nothing.
- Operator (`operator.ts:617`, `:871`) and enrolment sessions write nothing to `session_events`.
- The inserted row has only the spec's columns set.

Does not break: sign-in responses and status codes stay as they are; existing second-factor and operator event tests pass unchanged.

## Task 3 — record sign-out and refresh reuse; last sign-in reader

Files: `modules/core/identity/infrastructure/session.ts:380-393` (reuse branch), `:407-442` (`endSession`), `modules/core/identity/infrastructure/session-events.ts` (`lastSignIns(sql, userIds): Map<string, Date>`), `modules/core/identity/public/index.ts` (export the reader), their tests.

Test first:

- `endSession` on a live tenant session writes one `signed_out` row for its family. Ending an already ended session writes nothing. Ending a `second_factor` session writes nothing.
- Tenant refresh reuse that revokes the family writes one `family_revoked` row. Reuse after sign-out (nothing left to revoke) writes nothing. Operator reuse (`kinds: ["operator"]`) writes nothing. A normal rotation writes nothing.
- The writes use the `returning` rows of the revoking `UPDATE`, in the same transaction.
- `lastSignIns` returns the latest `signed_in` time per user, ignores `signed_out` and `family_revoked` rows (a fixture has a later sign-out), returns no entry for a user with none, and reads only the ids it was given.
- `endOtherSessions` (`session.ts:445`) is not changed: B3 decides what it records.

## Task 4 — memberships route and contracts

Files: `packages/contracts/src/access.ts` (`listCommunitiesBody`, `communityListItem`, `listCommunitiesResponse`), `packages/contracts/src/access.test.ts`, `modules/core/access/infrastructure/user-communities.ts` (new: `listUserCommunities(sql, userId)` runs the function on the `sql` it is given; it opens no transaction itself), `modules/core/access/public/index.ts` (export it), `apps/api/src/access-routes.ts` (the route: `surface: "tenant"`, `billing: "exempt"`, `foreignHost` first, `sessionUser` (active tenant session only), then `withUnscopedAppTransaction` called in the handler itself and `listUserCommunities` inside it; every answer `Cache-Control: no-store`), `apps/api/src/ops-isolation.test.ts`, new `apps/api/src/communities-list.integration.test.ts`.

Test first:

- Contracts: body strict and empty (`{ userId }` and `{ communitySlug }` refused); response item `{ id, slug, label }` strict.
- Route integration (the Task 1 fixtures):
  - U's session gets exactly A1; V's session gets A1, B1, B2, sorted by label then id; `label` equals `slug`.
  - V's session sending `{ userId: U }` gets `400`. Under the pin 19 weakening (a schema that accepts `userId` and a handler that prefers it) the same request returns U's set, so this test fails.
  - No bearer, an expired session (injected clock), or a `second_factor` session gets `401` with an empty body.
  - A body with any field gets `400`; a foreign host gets the existing foreign-host answer.
  - W gets `{ communities: [] }`.
  - Every answer (200, 400, 401) carries `Cache-Control: no-store`.
  - Allowed while V's organisation is billing read-only.
  - No captured log line contains a slug or a community id.
- `ops-isolation.test.ts` (the ADR 0023 repository scan): `helperUses` and `recordFunctionUses` take the searched name as a parameter, and `productionSource` keeps files containing any searched name. Pin 40 then expects exactly two (file, route) pairs for `withUnscopedAppTransaction`: the support reset route (unchanged) and `POST /v1/access/communities/list` in `access-routes.ts`; exactly one call of the identifier `listUserCommunities`, in `access-routes.ts` under `/v1/access/communities/list`; and exactly one occurrence of the SQL name `user_role_communities`, in `modules/core/access/infrastructure/user-communities.ts`, with route `undefined`, stated in the test. The support reset expectations are unchanged. The pull request names this loosening.

## Task 5 — last sign-in on the users list (API)

Files: `packages/contracts/src/access.ts:23-45` (`lastSignedInAt: string | null`, required), `apps/api/src/access-routes.ts:883-1095` (read `lastSignIns(emailUserIds)` in the identity checkout at `:993-1000`; `null` on both hidden branches, the non-admin one beside `awaitingSetupCode: false`), `apps/api/src/users-list.integration.test.ts`.

Test first:

- A visible user who signed in has `lastSignedInAt` equal to the latest `signed_in` time; one with none has `null`; a later `signed_out` does not change it.
- A minor-linked user and an unreadable-link user, each with a recorded `signed_in` row in the fixture, have `lastSignedInAt: null`, for both admin and non-admin callers.
- The identity read receives exactly `emailUserIds` (spy).
- No captured log line carries the time.

## Task 6 — `AppSidebar` community name

Files: `packages/ui/src/app-sidebar.tsx` (optional `communityName` rendered at the bottom after visually hidden "Current community:" text, no `aria-label`), `packages/ui/src/app-sidebar.test.tsx`, its a11y test.

Test first: the name renders at the bottom when given and nothing when absent; its accessible text reads "Current community: <name>"; it is not focusable; axe passes in light and dark; the phone drawer variant shows it too.

## Task 7 — admin: communities instead of the slug field

Files: `apps/admin/src/community.tsx` (the provider loads `POST /v1/access/communities/list`, stores the selected id, exposes the selected slug and label; `CommunityPicker` is removed), `apps/admin/src/shell-layout.tsx:63-76, :111-118`, `apps/admin/src/nav.tsx:186-191`, `apps/admin/src/users-roles.tsx:177-203, :223-267` ("Last sign-in": `en-AU` date only, "Never" for `null`, nothing on a row that is `minor: true` or has no email; the parser requires a string or `null`), a new shared test helper `apps/admin/src/test-support/communities-list.ts` (adds a list response to a URL-routed fetch mock), and every test that renders the real provider, each given a list response through that helper: `billing-banner.test.tsx` (it also renders `CommunityPicker` today, `:562, :628, :703`), `community.test.tsx` (imports `CommunityPicker`, `:4, :146`), `family-records.test.tsx`, `life-events.test.tsx`, `general-settings.test.tsx`, `service-times.test.tsx`, `emergency-contacts-panel.test.tsx` and `test-support/bulletins-harness.tsx`. Those tests change only their set-up, never an assertion.

While the list is loading, the provider renders a loading state in the content area (no screen, no community call) and the shell without nav items.

Test first (the stale-response rules: a generation guard on every response, including after writes and `json()`, each pinned by a test that fails without it; non-200 with JSON bodies; a StrictMode render test; no real waits; exact counts):

- No community: the message and a Sign out button; no nav items; no community route is called.
- One: selected, no switcher, its label at the bottom of the sidebar.
- Several: the stored id is used when it is in the list; a stored id not in the list, or a stored slug from before this chunk, falls back to the first; the switcher is shown in the sidebar and the drawer.
- A role with no permissions: the community is listed and selected, and only the Dashboard shows.
- Switching stores the id, routes to the Dashboard, and a response from the previous community that arrives after the switch is ignored.
- The list call fails: the error message with Try again and Sign out; Try again calls it exactly once more; a `401` signs out.
- The slug text field is gone (no textbox named "Community").
- Users & Roles: "Last sign-in" with a fixed instant in the `Australia/Sydney` time zone shows the date only; "Never" for `null`; no "Last sign-in" term on a `minor: true` row or a row with no email.
- While loading: no community route is called and no screen renders.

## Task 8 — admin: invitation and Mass Times paths

Files: `apps/admin/src/accept-invitation.tsx:136`, `apps/admin/src/service-times.tsx:159`, their tests.

Test first:

- Accepting an invitation reloads the list and selects the invited community; if the reload fails, the error state of Task 7 shows.
- Whatever set the slug directly in `service-times.tsx` selects from the list instead, and does nothing for a community not in the list.

Browser check after this task, on the chunk owner's Brave through Playwriter, at 1280px and 375px in light and dark: one community, two communities and a switch, no community, the error state, and Users & Roles with "Last sign-in" and a hidden row; axe on each view.

## Task 9 — documentation and roadmap (last commit)

Files: `docs/adr/0026-community-memberships-and-session-record.md` (O1, O2, O3 as the project owner answered, the accepted residual, the pin 40 change), `architecture.md` §11.1 ("Sessions": one sentence on `identity.session_events`; "Organisation membership": the definer read), `docs/roadmap.md` (`Community memberships endpoint` and `Tenant session audit` done, snapshot "Last shipped", the `Community Info` row notes that its Site Title becomes the memberships label), and the spec's and plan's `Status:` lines if they changed.

Test first: `pnpm format:check` and the traceability check locally.

## Amendment A1 (2026-12-07): no foreign key from session events to users

Task 2's first run stopped correctly before committing: with sign-ins recorded, the cleanup in about 33 existing integration test files (`delete from identity.users`) fails on the `session_events` foreign key, and the `identity` role cannot delete `session_events` rows (pin 1). `identity.second_factor_events.user_id` has no foreign key to `identity.users` for the same reason: an append-only event record outlives the user. `session_events.user_id` follows it. This also removes the erasure block the round-1 check named (L2).

Task 2 therefore also changes, in the same commit: `modules/core/identity/db/schema.ts` (drop `.references(() => users.id)` on `session_events.user_id`), `packages/db/drizzle/0030_legal_multiple_man.sql` (the file was `0029_closed_quentin_quire.sql` at the time; renumbered by A2) (drop the `ADD CONSTRAINT "session_events_user_id_users_id_fk"` statement) and `packages/db/drizzle/meta/0030_snapshot.json` (drop that foreign key entry), so that `drizzle-kit generate` then reports no change; and `packages/db/test/memberships-session-audit-migration.integration.test.ts` gains `b2 pin 1b: …`, asserting `identity.session_events` has no foreign key and that deleting a user with session events as `identity` succeeds and leaves the rows. `0030` is not on `main`, so editing it on this branch is allowed (AGENTS.md §7 and `docs/work-split.md` forbid editing a migration already on `main`). No existing test file's cleanup changes.

A2 (2026-12-08): main took migration 0029 (bc2d74b); ours is renumbered 0030 with the same SQL after merging main.

A3 (2026-12-08): browser check fixes — focus after Try again (B1), status role on loading (B2), the drawer closes after a switch (B3).

A4 (2026-12-08): second-review fixes — invitation holder without a community sees no nav (M1, pin 35), the route's own foreign-host check tested (L1, pin 36), the definer's same-organisation join tested (L2, pin 37), `createSession` takes non-tenant sessions only (L5).

## Security-relevant settings: pin and weakening

Each weakening is run once in a scratch tree by the reviewer agent's pin runner, the named test must fail, and the source is restored. Never committed.

| #       | Setting                                                                 | Test that pins it (task)                                 | Source change that must make it fail                                                                                |
| ------- | ----------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1       | `identity` cannot update or delete session events                       | migration test (T1)                                      | Remove the `REVOKE UPDATE, DELETE, TRUNCATE` line                                                                   |
| 2       | Action set is closed                                                    | migration test inserting `refreshed` (T1)                | Add `refreshed` to the CHECK                                                                                        |
| 3       | Method exactly when signed in                                           | migration test (T1)                                      | Drop the method CHECK                                                                                               |
| 4       | Function executable by `app` only                                       | migration test (T1)                                      | `GRANT EXECUTE … TO PUBLIC`                                                                                         |
| 5       | Function refuses tenant scope                                           | migration test with a real org id (T1)                   | Remove the `app.org_id` guard                                                                                       |
| 6       | Function runs from the unscoped helper                                  | migration test through `withUnscopedAppTransaction` (T1) | Guard with `current_setting('app.org_id', true) is not null`                                                        |
| 7       | Definer policies are `SELECT` only                                      | migration test (T1)                                      | `FOR ALL` instead of `FOR SELECT`                                                                                   |
| 8       | Function returns one user's communities only                            | U and V exact sets (T1)                                  | Drop the `user_id = p_user_id` filter on organisation grants                                                        |
| 9       | A link without a role does not count                                    | W empty (T1)                                             | Add a `user_links` branch                                                                                           |
| 10      | An organisation grant counts for all its communities                    | V gets B1 and B2 (T1)                                    | Remove the organisation-grant branch                                                                                |
| 11      | Function is a definer with a fixed search path                          | migration test (T1)                                      | Drop `SECURITY DEFINER`; separately, drop the `SET search_path`                                                     |
| 12      | Function refuses a null user                                            | migration test (T1)                                      | Remove the null check                                                                                               |
| 13      | Grant tables keep forced row security                                   | migration test (T1)                                      | `ALTER TABLE app.community_role_grants NO FORCE ROW LEVEL SECURITY` in `0030`                                       |
| 14      | `app` and `platform` cannot read session events                         | migration test (T1)                                      | Add `GRANT SELECT ON identity.session_events TO app` to `0030`                                                      |
| 15a–15f | Each of the six sign-in sites writes `signed_in`                        | one test per site (T2)                                   | Remove the `record` argument at that site (six runs)                                                                |
| 16      | Method recorded correctly                                               | backup-code test (T2)                                    | Record `totp` for a backup code                                                                                     |
| 17      | Refused second step writes nothing                                      | second-factor test (T2)                                  | Write the row before the code check                                                                                 |
| 18      | Sign-in and its record share one transaction                            | seam test (T2)                                           | Insert the row in a separate checkout after commit                                                                  |
| 19      | Memberships route uses the session's user id                            | route test (T4)                                          | Accept an optional `userId` in the body schema and use `body.userId ?? session.userId`                              |
| 20      | Email code alone writes nothing                                         | email-otp test (T2)                                      | Add a `record` parameter to `createSession` that writes `signed_in` for any kind, and pass it at `email-otp.ts:135` |
| 21      | Sign-out writes once, only when it revoked                              | double sign-out test (T3)                                | Write `signed_out` without checking the returned rows                                                               |
| 21a     | Sign-out writes for tenant sessions only                                | `second_factor` sign-out test (T3)                       | Write `signed_out` for any kind                                                                                     |
| 22      | Refresh reuse writes `family_revoked` for tenants only                  | operator reuse test (T3)                                 | Remove the kind check, so operator reuse writes                                                                     |
| 22a     | Refresh reuse writes only when it revoked                               | reuse-after-sign-out test (T3)                           | Write `family_revoked` without checking the returned rows                                                           |
| 23      | Last sign-in ignores sign-outs                                          | reader test (T3)                                         | Drop the `action = 'signed_in'` filter                                                                              |
| 24      | Memberships body is strict                                              | contracts + route test (T4)                              | `.passthrough()` on the body                                                                                        |
| 25      | Memberships route needs a full tenant session                           | route test (T4)                                          | Pass `kinds: ["tenant", "second_factor"]`                                                                           |
| 26      | Only the memberships route uses the function                            | `ops-isolation.test.ts` (T4)                             | Call `listUserCommunities` from another handler                                                                     |
| 27      | No log line carries a slug, community id or sign-in time                | route log tests (T4, T5)                                 | Log the response body at `info`                                                                                     |
| 28      | No last sign-in read or returned for a hidden user                      | users-list test (T5)                                     | Pass `userIds` instead of `emailUserIds`, and set the read value on hidden rows                                     |
| 28a     | Memberships route answers `no-store`                                    | route test (T4)                                          | Drop the `Cache-Control` header                                                                                     |
| 28b     | Scope guard also covers `app.community_id`                              | migration test (T1)                                      | Check only `app.org_id`                                                                                             |
| 28c     | Admin never shows "Never" on a hidden row                               | users-roles test (T7)                                    | Render "Last sign-in" whenever the value is `null`                                                                  |
| 29      | Stale response after a switch is ignored                                | admin community test (T7)                                | Remove the generation check                                                                                         |
| 30      | A stored id not in the list is not used                                 | admin community test (T7)                                | Trust the stored id                                                                                                 |
| 31      | No community means no nav and no community call                         | admin community test (T7)                                | Render the shell with an empty slug                                                                                 |
| 32      | Switching returns to the Dashboard                                      | admin community test (T7)                                | Keep the current route on switch                                                                                    |
| 35      | A person with no community who holds an invitation sees no nav items    | admin accept-invitation test (A4)                        | Show the nav while an invitation is held                                                                            |
| 36      | The communities route refuses a hostname the gate lets through          | api access-routes test (A4)                              | Remove the route's `foreignHost` check                                                                              |
| 37      | The definer joins a community grant to its own organisation's community | db migration test (A4)                                   | Drop `AND c.organisation_id = crg.org_id`                                                                           |

## Reviews

- Spec and plan drafted by the reviewer agent, Claude Opus 5.5. Independent check round 1 (2026-12-07): Claude Haiku 5.5 in a fresh session, READY WITH FIXES (1 High, 12 Medium, 8 Low), all applied in revision 2. Re-check (2026-12-07): Claude Haiku 5.5 in a fresh session, READY WITH FIXES (0 High, 4 Medium, 6 Low), all applied in revision 3; N3 resolved by keeping Laravel's date-only list (no owner question). No third round.
- Each task: the reviewer agent reviews the diff against this plan and the spec, re-runs the task's tests and the pins above from tee'd logs, and weakens source in a scratch worktree.
- Spec and plan gate: one independent check in a fresh session on Claude Haiku 5.5 (neither Opus nor an implementer's model), plus at most one re-check.
- Merge gate: one independent check, plus the second review for a sensitive chunk (authentication, tenancy) started when the pull request opens, on a model that is none of the implementers' and not Opus.

## Owner decisions

- **Implementer:** Antigravity (agy) on its configured Gemini model, one task per run; Claude Sonnet 5.5 if agy is out of quota or hangs (standing permission). Recorded per task in the pull request.
- **Independent checks and the second review:** Haiku 5.5, never Opus or an implementer's model.
- **Deviations:** an extra attempt, an implementer switch or a plan amendment is recorded in the pull request; amendments follow the reviewer's recommendation (standing permission) and are reported.
- **Project owner (§12):** O1–O3 answered (a), with ADR 0026, on 2026-12-07; the conditions are in the spec and pinned above (pins 4–7, 11, 13, 14, 15a–15f, 21, 21a, 26, 28, 28a, 28b).
- **Staging:** not unparked; the next lane A milestone proof covers this chunk.
- **Next chunk:** chosen by the chunk owner after the merge.
