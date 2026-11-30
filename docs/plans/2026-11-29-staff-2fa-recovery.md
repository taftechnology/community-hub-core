Spec: docs/specs/2026-11-29-staff-2fa-recovery.md

# Staff 2FA recovery Implementation Plan

Slug: staff-2fa-recovery
Status: approved (2026-11-29, Adnan Bin Hossen)

Amendment A8 (2026-11-30, approved by Adnan Bin Hossen, standing instruction of 2026-11-28): the pull request's second review (Claude Haiku 5.5, APPROVE WITH NOTES, 0 High, 1 Medium, 4 Low; range `eb6406d..b49533d`). Fix commit C4 (Claude Sonnet 5.5):

- M1: in `app.record_support_factor_reset`, for each organisation (in the existing sorted order), right after `set_config('app.org_id', …)`, take the same organisation lock `lockOrganisation` takes: `pg_advisory_xact_lock(hashtextextended('access.org:' || current_setting('app.org_id'), 0))`. A `community_admin` grant to P that races S2 then either commits before S2 scans that organisation (and is removed) or waits until S2 commits (a grant after S2, D10). `0025` is not yet released, so the function is changed in `0025` itself. Pin 74 and a barrier test: with S2 blocked on a held lock after taking the organisation lock, a `grantRole` of `community_admin` to P waits.
- L1: `identity.support_reset_records.organisation_count` is renamed `audit_row_count` in `0025` (unreleased), the schema, the manifest and the tests.
- L2: ADR 0023 records that `app.user_in_other_organisation` lets any `app` transaction learn, as a boolean, whether a member of its own organisation belongs to another organisation; only the admin reset route calls it; accepted.
- L3: the runbook notes that an admin reset can commit in identity without its access audit row if transaction A fails (the route answers `500`; the `reset_by_admin` identity event names R and P); accepted.
- L4: no change (the fixture account id is AWS's public documentation example).

| #   | Setting                           | Weakening                                                         | File | The failing test asserts                                                                     |
| --- | --------------------------------- | ----------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------- |
| 74  | S2 takes each organisation's lock | Remove the organisation lock in `app.record_support_factor_reset` | MG   | a `grantRole` of `community_admin` to P waits while S2 holds the organisation lock (P7 seam) |

Amendment A7 (2026-11-30, approved by Adnan Bin Hossen, standing instruction of 2026-11-28): Checkpoint 3 (Claude Haiku 5.5, APPROVE WITH NOTES, 0 High, 2 Medium, 5 Low; range `8dba67c..6e79a02`). Fix commit C3 (Claude Sonnet 5.5), before Task 13:

- M1: the focus-trap tests can fail. With no new dependency, each test opens the dialog, focuses an element outside it, and asserts focus is returned inside the dialog (or that the outside element cannot take focus) while it is open; it fails when the trap is removed. For both the ops reset dialog and the admin reset dialog.
- M2: the ops screen clears the address after every outcome, including an options failure, a cancelled or failed passkey prompt, and a lost response. Test: the field is empty after a passkey failure.
- L1: the comment in `apps/ops/src/session.ts` says that a 401 always comes before any write, and that a repeated assertion is refused because the challenge is single use.
- L2: a screen test where the reset POST answers 401, refresh answers 200 and the repeat answers 204 (one passkey prompt, the 204 message), and one where refresh answers 401 (the ended state, no reset sent again).
- L3: the ops navigation link and the route show only when `GET /v1/ops/me` grants `ops.second_factor.reset`; others see neither.
- L4: a `400` whose ticket reference is valid shows "Check the address and try again." instead of the address-only message; the extra copy (`RESET_INTRO_MESSAGE`, `RESET_FORBIDDEN_MESSAGE`, the admin FreshCheck reason, the admin `422` message) is recorded in the pull request.
- L5: on the ops screen, a network failure or lost response after the reset was sent shows "We couldn't confirm the result. Check the runbook before trying again." instead of the `500` message.

Amendment A6 (2026-11-30, approved by Adnan Bin Hossen, standing instruction of 2026-11-28): Task 11 stopped a second time (Antigravity) on file-list questions. Decisions:

- Any test file whose change is only the capabilities answer's new `userId` field (its type literals, mocks or `toEqual` assertions) joins Task 11's files, including `apps/api/src/access-flow.integration.test.ts` and the admin tests that mock `/v1/access/capabilities` or build a `PeopleAccess` value. No such test's other expectations change.
- `packages/ui` does not change and no dependency is added (it exports only `ConfirmDialog` and `Drawer` as overlays). The confirmation uses `ConfirmDialog` (title "Reset two-factor?", the spec's description, buttons "Reset two-factor" and "Cancel", danger tone). Confirm sends the reset. On `403 fresh_required` the dialog closes and the `FreshCheck` renders on the page, exactly as the child View hosts it (`apps/admin/src/child-view.tsx:101-110,274-285`); when it passes, the reset is retried once; on cancel nothing changes. Every answer's message is shown in a status or alert region on the page, and focus returns to the row's action button after success, cancel or a refusal. This replaces A5's "inside the dialog" wording.
- When `access.userId` is null, both the action and the owner note are hidden.
- For the rest of Task 11, the implementer decides small layout and wording questions itself, within the spec's messages and WCAG 2.2 AA, and records each in its report instead of stopping.

Amendment A5 (2026-11-30, approved by Adnan Bin Hossen, standing instruction of 2026-11-28): Task 11 stopped correctly (Antigravity): the admin cannot know the caller's own user id. Decisions:

- The capabilities answer (`packages/contracts/src/access.ts` `capabilitiesResponse`, `apps/api/src/access-routes.ts`) gains `userId`, the caller's own id (their own data; never another person's). `apps/admin/src/people-access.tsx` parses it; when it is missing, the reset action is hidden everywhere (fail closed). Those files, `packages/contracts/src/access.test.ts`, `apps/api/src/access-routes.test.ts`, and any admin test that mocks capabilities join Task 11's files.
- The action appears once per person, on that person's first row in the Users & Roles grants list (`directory.grants`). "An owner's row" means the person holds any `org_owner` grant in `directory.grants`, so an `org_admin` sees the owner note, not the action, on every one of an owner's rows. A person with no grant listed in this community gets no action here. The existing list-item count test changes only if the layout must; prefer no new list.
- Billing read-only: the action stays visible (D7), unlike the other write controls hidden by `hideWrites`.
- The dialog uses `packages/ui` `ConfirmDialog` with title "Reset two-factor?", the spec's description and buttons. Confirm sends the reset; on `403 fresh_required` the `FreshCheck` opens inside the dialog and the reset is retried once after it passes; on `204` the dialog closes and focus returns to the row's action button; every other answer shows the spec's message in the dialog.

Amendment A4 (2026-11-30, approved by Adnan Bin Hossen, standing instruction of 2026-11-28): Checkpoint 2 (Claude Haiku 5.5, CHANGES NEEDED, 1 High, 2 Medium, 3 Low; range `40f8638..1697f63`) and two items from Task 10. Fix commit C2, before Task 11:

- H1: a user id in upper case took a different advisory lock from the same id in lower case, so an admin reset with an upper-case `userId` did not wait for P's refresh or set-up (shown by a probe). `lockSecondFactor` and `lockOperatorUser` key on `${userId}::uuid::text`, so every caller gets the canonical form; the admin route lowercases `body.userId` once and uses that everywhere. Tests: the route answers an upper-case id exactly as the lower-case one, and the 13(c) race holds with an upper-case id. Pin 73.
- M1: `authoriseSecondFactorReset` writes the denial row for `self_reset` too (spec "Admin answers": refusals 2.1 to 2.4 write the denial row); the AR assertion that said "without denial row" flips.
- M2: the support reset's passkey verification is pinned for `requireUserVerified` (pin 71) and `requireUvFlag` (pin 72): an assertion with the UV flag clear answers `403 fresh_required` and changes nothing.
- Inferred by Checkpoint 2, now tested: a schema-valid but malformed assertion answers `403 fresh_required`, not `500`; if `verifyPasskeyAssertion` throws for it, the route maps that throw to `403 fresh_required`.
- Task 10: runbook query (b) also excludes an event whose person has a later `reset_by_support` row, so an attempt that stopped at S3 is not listed once a later support reset of that person completed. OF's constant and its assertion change with it.
- Recorded, no change: L1 (the admin route's step-3 freshness read is not observable; the fresh check is still enforced inside identity transaction B), L2 (the reviewer runs package builds before direct `apps/api` test runs), L3 (the barrier's wait predicate does not name the lock; per-request pid grouping bounds it).

| #   | Setting                                   | Weakening                                       | File | The failing test asserts                                                          |
| --- | ----------------------------------------- | ----------------------------------------------- | ---- | --------------------------------------------------------------------------------- |
| 71  | Support verify requires user verification | `requireUserVerified: false` in the reset route | OR   | an assertion with the UV flag clear answers `403 fresh_required`, nothing changed |
| 72  | Support verify requires the UV flag       | `requireUvFlag: false` in the reset route       | OR   | the same                                                                          |
| 73  | Lock keys are canonical                   | Key `lockSecondFactor` on the raw text again    | RT   | an upper-case `userId` reset waits on P's held `2fa:` lock like a lower-case one  |

Amendment A3 (2026-11-30, approved by Adnan Bin Hossen, standing instruction of 2026-11-28): Task 6 stopped correctly (implementer Claude Sonnet 5.5, after Antigravity's quota ran out): `lockOrganisation` is internal to access and `apps/api` cannot take it. Decision: `authoriseSecondFactorReset` takes `lockOrganisation(tx)` as its first statement, so the route's transaction A holds the organisation lock from its first access call; the lock stays internal to access and is the same lock `grantRole`, `revokeRole` and `acceptInvitation` take. `modules/core/access/infrastructure/second-factor-reset.ts` joins Task 6's files. Pin 60's weakening becomes "remove the `lockOrganisation` call in `authoriseSecondFactorReset`". `notice` and `adminOrigin` may be optional route dependencies so test files that build `accessRoutes({...})` by hand need no change; the route answers `500` when either is missing at a reset (fail closed).

Amendment A2 (2026-11-30, approved by Adnan Bin Hossen, standing instruction of 2026-11-28): Checkpoint 1 (Claude Haiku 5.5, APPROVE WITH NOTES, 0 High, 1 Medium, 4 Low; range `5219d27..40f8638`). Fix commit C1, before Task 5:

- M1: `clearTenantFactorsAndSessions` throws `IdentityError("invalid_input")` when `adminRpId` is null or empty, before any delete; `runAdminResetB` and `runSupportResetS3` therefore never report `reset` without removing admin-origin passkeys. Pin 69.
- L2: `runAdminResetB` throws `IdentityError("invalid_input")` when R's resolved user id equals the target, before any lock or write. Pin 70.
- L3: `withUnscopedAppTransaction` first runs `set_config('app.org_id', '', true)` and `set_config('app.community_id', '', true)`. Pin 20 still applies.
- L4: `checkEmailFormat` returns `{ ok: true, email } | { ok: false }`.
- L1, recorded, no code change: `acceptInvitation` takes the organisation lock after its invitation row lock (`invitations.ts:702`, `:732-734`), not at the top. Checkpoint 1 and the reviewer both found no path that takes the organisation lock and then an invitation row lock, so there is no cycle. The spec's and this plan's "at the top" wording is read as "before `loadActor` and the membership insert".
- Informational, for Task 13 and the pull request: a `community_admin` grant committed by P's own owner, admin or Community Admin between S2's read and S2's commit survives, as D10 accepts.

| #   | Setting                              | Weakening                                                | File | The failing test asserts                                                                                     |
| --- | ------------------------------------ | -------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------ |
| 69  | Reset refuses without an admin rp id | Remove the null check in `clearTenantFactorsAndSessions` | SR   | with `adminRpId` null, `runAdminResetB` throws and P's admin-rp passkey, TOTP and backup codes are unchanged |
| 70  | Identity refuses a self reset        | Remove the self check in `runAdminResetB`                | SR   | with R as the target, `runAdminResetB` throws and R's factors and fresh check are unchanged                  |

Amendment A1 (2026-11-29, approved by Adnan Bin Hossen, standing instruction of 2026-11-28): Task 2 stopped correctly on three points.

- `packages/db/test/two-factor-migration.integration.test.ts` asserts the exact column list of `identity.second_factor_events` (`:534`), which `0025` extends. Task 2 adds `actor_user_id` and `operator_event_id` (uuid, nullable) to that exact list, with a comment naming `0025`. The assertion stays exact; `expect.arrayContaining` is not used.
- `packages/db/drizzle.schema.ts` joins Task 2's files: it exports the new `supportResetRecords` table so `drizzle-kit generate` includes it, as `0024` did.
- The O6 audit rows carry purpose `access.role.revoked_by_support`, the same as their action, as every other access audit row does.

Revision 4 (2026-11-29) applies plan check 3 (Claude Haiku 5.5, NOT READY, 1 High, 4 Medium, 7 Low): pin 14's counters are sequences (not rolled back); the admin route joins `accessRoutes` so the billing guard is real; spec tests 10 and 17 are amended in the spec (revision 9), signed with this plan; pins 38 and 65 use credentials with `sign_count` 0; the address is checked by the route through an identity export, not in `packages/contracts`; the lock-wait predicate, the `ops.reset:` lock, the D6 test's name and pin 66b are added.

Revision 3 (2026-11-29) applies plan check 2 (Claude Haiku 5.5, NOT READY, 3 High, 7 Medium, 12 Low): pins 9, 14 and 64 now fail on an assertion (named messages, an attempt counter, a seam between steps 2 and 5); pins 37, 60, 62 and 63 distinguish; the `afterSupportStep` route dep is replaced by a test-only trigger and the admin route gains no hook (spec test 10's mid-flight spend is covered at identity level, P8); `findUserByEmail` is reused; Task 8 is split, so 13 tasks; P8 records one spec clarification (test 17's revoked-role answer).

Revision 2 (2026-11-29) applies plan check 1 (Claude Haiku 5.5, NOT READY, 5 High, 11 Medium, 12 Low): H1 (the access service is two calls, so the freshness read sits between them), H2 (identity owns its transactions and locks; `apps/api` calls `runAdminResetB`, `runSupportResetS1` and `runSupportResetS3`), H3 to H5 and M8 (pins added), M1 to M7, M9 to M11 (Tasks 6 and 7 split, so 12 tasks), L1 to L12.

## Who does what

- **Implementer:** Antigravity on **Gemini 4 Hydrogen xhigh** (`agy --model gemini-4-hydrogen-xhigh`), in `C:\Recovered\Taftech\wt-2fa-recovery` on branch `feat/2026-11-29-staff-2fa-recovery`. Fallback when it is out of quota or fails the same step twice: Claude Sonnet 5.5. Each model used is named in the task report.
  - Tests first, one commit per task. It commits locally and never pushes. One plan task per run.
  - For every Security pins row its task names, it writes the weakening as a `.patch` under `.superpowers/sdd/pins/` (with `git diff --output`, UTF-8, LF) and a row in `.superpowers/sdd/pins/manifest.json` in the `pinrun.mjs` format, with a `"build"` list where the pin weakens a package another package's test reads through `dist`. It never commits a weakened tree.
  - Every test result it claims points to a log it wrote with `tee` under `.superpowers/sdd/task-N-logs/`, UTF-8. A claim without a log counts as not run.
  - It starts with no AWS credentials. Pushes are blocked by the push URL and the pre-push hook.
- **Reviewer agent:** this session, on Claude Opus 5.5 for the whole chunk. Each task is reviewed by its diff, with the named tests re-run and every named pin run through `node ~/.claude/crew/bin/pinrun.mjs .superpowers/sdd/pins/manifest.json --only <id>`. The reviewer pushes each accepted task.
- **Owner's checks and the second review:** a fresh session on a model that is not Opus, not Gemini, and not Sonnet if the fallback ran: Claude Haiku 5.5 or Fable. The spec and plan checks ran on Claude Haiku 5.5.
- **Docker test database:** one run at a time. Tasks 1 to 10 need it, as does any full local gate. `pinrun` never runs while an implementer is editing the tree.

## Checkpoints

- **After Task 4** (refresh fix, migration, organisation lock, identity transactions): every pin named in Tasks 1 to 4, and an owner's check of `git diff <plan-sha>..<task-4-sha>`. Task 5 starts after that check.
- **After Task 10** (access service, admin route, support routes): every pin named in Tasks 5 to 10, the barrier tests (spec test 13) five times green, and an owner's check of `git diff <task-4-sha>..<task-10-sha>`.
- **After Task 12** (admin and ops UI): every pin named in Tasks 11 and 12, the UI tests five times green, then a browser check by the reviewer at 1280px and 375px, light and dark, through Playwriter on Brave against a scratch API stub (Adnan opens Brave first):
  - an owner resets a staff member: confirm, fresh check, the success message, focus back on the row's action;
  - an `org_admin` sees the owner-row note and no action on an owner's row;
  - the `409 support_required` and `403 recovery_session` messages;
  - the ops screen: ticket and address fields, confirm, passkey prompt, the `404`, `422 operator_target` and success messages, the address cleared afterwards;
  - axe is 0 on each screen.

  Screenshots for the pull request use synthetic names and `.example.test` addresses only.

## Global constraints

- AGENTS.md §1 throughout. Synthetic data only; any email ends in `.example.test`. No real person, organisation or ticket.
- One migration, `0025`, in Task 2 only. No other task touches `packages/db/drizzle/`. Do not touch `infra/`, the Dockerfile or `package.json` dependencies. A task that finds it needs one stops and reports.
- Expand only (AGENTS.md §7). Every existing row passes every changed CHECK.
- Tenant scope through `packages/db` helpers only. No session-level `SET`. The only transaction without tenant scope is `withUnscopedAppTransaction`, used only by the support reset route (pin 40).
- Identity owns every identity transaction and lock. `lockSecondFactor`, `lockOperatorUser`, `resolveSessionBeforeLock` and `consumeFreshFactorInTx` stay internal; `apps/api` calls only the identity `public/` functions P1 names.
- No address, name, ticket reference (outside the operator event), SQL text, hostname or stack in a log line, error body or audit row. Codes only.
- A flipped test is changed in the task that changes its behaviour and never deleted without a replacement. The existing test "does not carry fresh_factor_at or recovery_until on refresh" (`session.integration.test.ts:1963`, the two-factor chunk's pin 20, not this plan's pin 20) is flipped in Task 1 for `recovery_until`, on purpose, and the commit message says so. The task report lists each flip as old title → new title.
- Each task's gate includes `pnpm typecheck`, which covers test files, so a test caller of a changed signature is updated in the same commit.
- Lock order everywhere: the organisation lock (in the `app` transaction) before any identity lock; then `2fa:` locks in sorted user-id order; then family; then `operator:`. No path takes them in another order. The record function's `ops.reset:` advisory lock is taken only in S2, in a transaction that holds no organisation or identity lock, so it cannot invert the order.
- LF line endings. `pnpm gate` before each report. Allowed failures are the known Windows ones (drizzle `generate.test.ts` ENOENT, image-publish symlink EPERM), named as such in the report.
- Concurrency and failure tests use the seams in P7, never sleeps or timing.
- Tasks 7 and 10 are test-only commits (barrier and failure tests that need the routes to exist); the pull request records the `pinrun` evidence for every pin they carry.
- The pull request records two AGENTS.md exceptions the chunk owner chose: 13 tasks (above the 3 to 10 guide, because the admin and support routes each needed more than one commit to stay reviewable) and one PR across more than two modules with a security fix (Task 1) alongside the feature (spec scope note).

## Decisions fixed by the spec (do not reopen)

D1 to D10, O0 to O6 and O1a in the spec header. In short:

- only `org_owner` and `org_admin` reset; an owner is reset only by another owner;
- a person in another organisation, a sole owner, or a person with a live operator grant goes to support (or, for an operator, to the project owner's one-off first);
- both resets touch tenant factors and `tenant` and `second_factor` sessions only;
- the two definer functions are `migrator`-owned, with one `migrator`-only `FOR SELECT` policy on `app.organisation_members`;
- the support reset runs S1 (operator event), S2 (role removal and audit), S3 (factors and sessions), in that order;
- a backup-code session never passes a fresh check, refreshed or not.

## Plan additions to the spec

- **P1. Where the reset code lives.**
  - The database functions' messages are fixed so the tests can assert them: `user_in_other_organisation` raises `app.org_id is not set` and `user is not a member`; `record_support_factor_reset` raises `app.org_id is set`, `operator event not found` and `operator event already recorded`.
  - `@community-hub/access` (`modules/core/access/infrastructure/second-factor-reset.ts`, new) has two calls, both inside the route's transaction A after `lockOrganisation`: `authoriseSecondFactorReset(tx, { actorUserId, targetUserId })` runs spec steps 2.1 to 2.4 and returns `forbidden`, `self_reset`, `not_found` or `ok`, writing the denial row on refusal and returning (never throwing) so the row commits; `targetInOtherOrganisation(tx, targetUserId)` calls `app.user_in_other_organisation` (step 4). The route calls the second only after the freshness read (step 3). `recordAdminReset(tx, { actorUserId, targetUserId })` writes the success row (step 6) and `recordSupportRequired(tx, …)` the `409` denial row.
  - `@community-hub/identity` (`modules/core/identity/infrastructure/second-factor-reset.ts`, new) owns its transactions and locks and exports through `public/`:
    - `readSessionFreshness(sql, kms, keyArn, { accessToken, now })` → `{ fresh, recovery }`, no lock (the object form is the implemented signature; the spec's positional form describes the same inputs);
    - `runAdminResetB(sql, kms, keyArn, { accessToken, targetUserId, otherOrganisation, now })` (it contains the spec's `consumeFreshFactorForSession` step; no separate wrapper is exported) → `reset`, `fresh_required`, `recovery_session` or `support_required`: resolves R's session before locking, takes the `2fa:` locks of R and P in sorted order, then `lockOperatorUser(P)`, reads the live grant, consumes R's fresh check conditionally (`support_required` commits with only that spent), else resets P's tenant factors, ends P's tenant sessions and writes `reset_by_admin`;
    - `runSupportResetS1(sql, { operatorUserId, targetUserId, ticketReference, now })` → `{ eventId }` or `operator_target`;
    - `runSupportResetS3(sql, { operatorUserId, targetUserId, eventId, now })` → `reset` or `operator_target`;
    - `checkEmailFormat(email)` → the normalised address or `invalid`, wrapping `normaliseEmail` (`domain/email.ts:6-22`) without throwing, so the ops route can answer `400` at step 3 (M-4); `packages/contracts` checks only that `email` is a string of 1 to 254 characters and imports nothing from a module;
    - `sendResetNotice(sql, kms, keyArn, deps, { userId, kind })`, which decrypts the address inside identity and sends through the existing notice port; a failure is logged with the kind only.
  - The address lookup reuses `findUserByEmail` (`modules/core/identity/infrastructure/email-lookup.ts:178-192`, already in `public/`), which normalises and uses the blind index.
  - `apps/api` orders the calls, as `minor-view-routes.ts` does. The admin route is added to the list `accessRoutes(deps)` returns (`access-routes.ts:389`), so it uses `sessionUser`, `communityScope` and `transact` (`:397`, `:414`, `:424`) and its `billing` setting reaches `guardWrite`. Access gains no identity dependency.
- **P2. The support route's `app` checkout.** `ops-routes.ts:55` types its checkout for the `identity` role. The support reset route takes a second, `app`-typed checkout passed in from `apps/api/src/index.ts`, used only for the S2 call through `withUnscopedAppTransaction`. No other ops route receives it (pin 40).
- **P3. Live operator grant.** `revoked_at is null and (activated_at is not null or enrolment_expires_at > now)` on `identity.operator_grants`, read only after `lockOperatorUser` in the same transaction (internal helper `hasLiveOperatorGrant`).
- **P4. Notice body.** `noticeBody` in `apps/api/src/mail/ses-second-factor-notice.ts` takes the closing sentence from a per-kind map: the two reset kinds use the spec's closings; every other kind keeps today's owner sentence unchanged.
- **P5. Migration test harness.** MG follows `packages/db/test/two-factor-migration.integration.test.ts:61-79`: copy `drizzle` to a temp folder, truncate the journal, apply up to `0024`, seed, then apply `0025` through the real `migrate` path, which runs `set role migrator` with `NOCREATEROLE` (`migrate.ts:103-104`, `bootstrap.ts:42`). It does not use `migrate-test.ts` `applyTestMigrations` (`drizzle-test`). A statement only a superuser could run fails this test. `migrator` owns `identity.operator_events` and `platform.communities` (journal tables), which MG confirms.
- **P6. The membership probe.** MG runs the query that finds `app.community_role_grants` rows with no matching `app.organisation_members` row (the `NOT VALID` foreign key, `0020`); the runbook (Task 13) carries it for the project owner to run before the first support reset in production.
- **P8. Spec revision 9 (signed by the chunk owner with this plan).** Spec test 17's "revoked between options and reset: `403`" is tested as: `403` at step 5 when the `platform_security` role is revoked during the check while another operator grant keeps the session valid (P7 seam); `401` at step 2 when no active operator grant remains (`readOperatorSession` returns null, `operator.ts:896-930`, as every ops route answers). Spec test 10's "a fresh check spent by another request between steps 3 and 5" is tested at identity level in SR (`runAdminResetB` with the check spent before it runs gives `fresh_required`); the admin route gains no test hook. The spec file carries both changes as revision 9, committed with this plan.
- **P7. Test seams.** Named here so no task invents its own:
  - **Lock waits** (pins 21 to 23, test 13): the test holds the lock on a second connection, starts the writer, polls `pg_stat_activity` until the writer's backend shows `wait_event_type = 'Lock'`, asserts the writer has not returned, then releases and asserts it completes.
  - **Forced S2 failure:** a test-only trigger, created by the test on the test database, on `app.audit_events` `BEFORE INSERT` that raises when `target_ids` contains a sentinel user id; dropped in `afterEach`.
  - **Forced S3 failure:** a test-only `BEFORE INSERT` trigger on `identity.second_factor_events` that raises when `NEW.user_id` is the sentinel P and `NEW.event = 'reset_by_support'`.
  - **A grant activated between S1 and S3** (pin 42): a test-only `AFTER INSERT` trigger on `app.audit_events` that, for P's `access.second_factor.reset_started_by_support` row, inserts an activated operator grant for P. It runs inside S2, so S3 sees the grant. No production code carries a hook.
  - **A role revoked between step 2 and step 5 of the ops order** (pin 64): a test-only `AFTER UPDATE` trigger on `identity.passkey_challenges` for the challenge the test created, which sets `revoked_at` on the operator's `platform_security` grant while leaving another active grant (`platform_support`) so the session stays valid. The verify's challenge update fires it; step 5 then re-reads the roles.
  - **The reset's own organisation lock** (pins 21 and 60): the test holds P's `2fa:` lock on a second connection, starts the reset request, polls `pg_stat_activity` until the reset's backend waits for that lock (so B is blocked and A, with the organisation lock, is open), then starts `grantRole` for P and asserts it has not returned; it releases and asserts both finish.
  - **Retry counting** (pin 14): the test's `BEFORE INSERT` trigger calls `nextval('test_attempts')`. Sequences are not rolled back with the function's sub-block or the test's transaction, so the test reads `last_value` afterwards in a separate statement. Both sequences are created and dropped by the test.
  - **Lock-wait predicate:** the test identifies the blocked backend by the pid of the connection that started the request and polls `pg_stat_activity` for that pid with `wait_event_type = 'Lock' and wait_event = 'advisory'`. Spec tests 13(c) (a refresh racing the reset) and 13(d) (two admins resetting each other) use it: hold P's `2fa:` lock, queue both requests, release, assert both finish.
  - **Sign counts for binding pins** (pins 38 and 65): the credential a pin uses is inserted or updated with `sign_count = 0`, so the counter check (`passkey.ts:510-515`, applied at `:352` before the expected-user check at `:355`) cannot refuse the weakened run.
  - **Forced audit violations** (pin 14, test 15): for the other-constraint case, the test creates a temporary unique index on `app.audit_events (request_id)`, inserts one row carrying the call's request id, then calls the function, so the function's insert hits that index. For seq collisions, a test-only `BEFORE INSERT` trigger raises `unique_violation` with `CONSTRAINT = 'audit_events_org_id_seq_unique'` while `nextval('test_collisions') <= N`. This simulated collision stands in for spec test 15's concurrent insert; the pull request says so.
  - **Session reads in the same transaction** (pin 15): the test calls the record function and reads `current_setting('app.org_id', true)` and `current_setting('app.community_id', true)` inside the same `sql.begin`.

## Security pins

Each row is a weakening the implementer writes as a patch and the reviewer runs with `pinrun.mjs`. The weakened run must fail **on an assertion** in the named test; the restored run must pass. Exact `it` titles are the implementer's, written into the manifest.

Pins 3 to 6 and 49 to 50 each test one guard alone: the test sets the session's columns by hand so that the other guard does not apply, because the guards overlap on purpose and a weakening of one would otherwise be hidden by the other.

Tests only (the database guards them, not source the implementer could weaken): the CHECK constraints of `0025` (spec test 26); `community_isolation` hiding grants until both settings are set; the `migrator` policy invisible to other roles (also pinned by 51 for its role).

Files:

- **SI** = `modules/core/identity/infrastructure/session.integration.test.ts`
- **FC** = `modules/core/identity/infrastructure/fresh-consume.integration.test.ts`
- **SR** = `modules/core/identity/infrastructure/second-factor-reset.integration.test.ts` (new)
- **MG** = `packages/db/test/staff-2fa-recovery-migration.integration.test.ts` (new)
- **UT** = `packages/db/test/unscoped-transaction.integration.test.ts` (new)
- **GL** = `modules/core/access/infrastructure/grants-lock.integration.test.ts` (new)
- **IA** = `modules/core/access/infrastructure/invitation-accept.integration.test.ts`
- **AR** = `modules/core/access/infrastructure/second-factor-reset.integration.test.ts` (new)
- **SFR** = `apps/api/src/second-factor-routes.integration.test.ts`
- **RT** = `apps/api/src/second-factor-reset-routes.integration.test.ts` (new)
- **RB** = `apps/api/src/second-factor-reset-barriers.integration.test.ts` (new)
- **OR** = `apps/api/src/ops-second-factor-reset.integration.test.ts` (new)
- **OF** = `apps/api/src/ops-second-factor-reset-failures.integration.test.ts` (new)
- **OS** = `apps/api/src/ops-isolation.test.ts` (static)
- **NT** = `apps/api/src/mail/ses-second-factor-notice.test.ts`
- **GT** = `apps/api/src/second-factor-gate.integration.test.ts`
- **AU** = `apps/admin/src/users-roles.test.tsx`
- **OU** = `apps/ops/src/second-factor-reset.test.tsx` (new)

| #   | Setting                                                                 | Weakening                                                                                                                                            | File | The failing test asserts                                                                                                                                                                       |
| --- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Refresh carries `recovery_until`                                        | Drop `recovery_until` from the successor insert                                                                                                      | SI   | a refreshed backup-code session still has `recovery_until` set                                                                                                                                 |
| 2   | Refresh carries the attempt count                                       | Drop `second_factor_attempts` from the successor insert                                                                                              | SI   | the successor's `second_factor_attempts` equals the predecessor's                                                                                                                              |
| 3   | `freshCheckTotp` refuses on `recovery_until` alone                      | Remove the `recovery_until !== null` condition in `freshCheckTotp`                                                                                   | FC   | a session with `recovery_until` set and `factor = 'otp_totp'` (set by hand) gives `recovery`                                                                                                   |
| 4   | Factor guard in `isFreshFactor`                                         | Remove the `otp_backup_code` condition                                                                                                               | FC   | through `removePasskey` (`second-factor.ts:1174`, guard at `:1192`): a session with `factor = 'otp_backup_code'`, `recovery_until` null and a recent `fresh_factor_at` cannot remove a passkey |
| 5   | Factor guard in the consume update                                      | Remove `and factor is distinct from 'otp_backup_code'`                                                                                               | FC   | consume on such a session gives `recovery`, `fresh_factor_at` unchanged                                                                                                                        |
| 6   | Factor guard in `verifyFreshPasskey`                                    | Remove the guard there                                                                                                                               | FC   | `verifyFreshPasskey` gives `recovery` for such a session                                                                                                                                       |
| 49  | Factor guard in `freshCheckTotp`                                        | Remove the guard there                                                                                                                               | FC   | `freshCheckTotp` with a valid code gives `recovery` for such a session                                                                                                                         |
| 50  | Factor guard in `beginFreshPasskey`                                     | Remove the guard there                                                                                                                               | FC   | `beginFreshPasskey` gives `recovery` for such a session                                                                                                                                        |
| 7   | Fresh route answer unchanged                                            | Map `recovery` to 403 in `REFUSAL_STATUS`                                                                                                            | SFR  | `POST` to the fresh TOTP route for a recovery session answers `401`                                                                                                                            |
| 8   | Definer read policy is `FOR SELECT`                                     | Change the policy to `FOR ALL`                                                                                                                       | MG   | the policy's command (`pg_policies.cmd`) is `SELECT`                                                                                                                                           |
| 51  | Definer read policy is `TO migrator`                                    | Change it to `TO public`                                                                                                                             | MG   | as `app` with `app.org_id` set, only that organisation's members are visible                                                                                                                   |
| 52  | Functions are `SECURITY DEFINER`                                        | Drop `SECURITY DEFINER` from `user_in_other_organisation`                                                                                            | MG   | as `app`, a member of two organisations gives `true`                                                                                                                                           |
| 53  | Search path pinned                                                      | Drop `SET search_path`                                                                                                                               | MG   | `proconfig` of both functions is `search_path=pg_catalog, app`                                                                                                                                 |
| 54  | `PUBLIC` has no `EXECUTE`                                               | Remove `REVOKE ALL … FROM PUBLIC`                                                                                                                    | MG   | `has_function_privilege('identity', …, 'EXECUTE')` and the same for `platform` are false for both functions                                                                                    |
| 9   | `user_in_other_organisation` needs tenant scope                         | Remove the unset-`app.org_id` raise                                                                                                                  | MG   | the call with `app.org_id` unset raises with message `app.org_id is not set` (the non-member case raises `user is not a member`; the test asserts the message)                                 |
| 10  | Answers only for own members                                            | Remove the membership check                                                                                                                          | MG   | a non-member of `app.org_id` raises                                                                                                                                                            |
| 11  | Record function refuses tenant scope                                    | Remove the set-`app.org_id` raise                                                                                                                    | MG   | the call with `app.org_id` set raises and writes nothing                                                                                                                                       |
| 12  | Record function needs a matching event                                  | Remove the `target_user_id = P` condition                                                                                                            | MG   | an event for another person raises                                                                                                                                                             |
| 13  | One record per event                                                    | Drop the `support_reset_records` insert                                                                                                              | MG   | a second call for the same event raises and writes nothing                                                                                                                                     |
| 14  | Retry only on the seq constraint                                        | Retry on every `unique_violation`                                                                                                                    | MG   | a forced violation of another constraint (P7) raises with that constraint's name, and `test_attempts` shows exactly one attempt (weakened: more than one)                                      |
| 15  | Scope cleared on return                                                 | Remove the final `set_config` of both settings                                                                                                       | MG   | inside the same transaction, `app.org_id` and `app.community_id` are `''` after the call                                                                                                       |
| 16  | O6 removes `community_admin`                                            | Skip the per-community delete                                                                                                                        | MG   | P's `community_admin` grants in both organisations are gone                                                                                                                                    |
| 17  | O6 removes only P's `community_admin`                                   | Delete every grant of P in the community                                                                                                             | MG   | P's `staff` grant in that community stays                                                                                                                                                      |
| 18  | `EXECUTE` only for `app`                                                | Grant `EXECUTE` on both functions to `identity`                                                                                                      | MG   | `identity` has no `EXECUTE`                                                                                                                                                                    |
| 19  | New table closed to runtime roles                                       | Remove the `REVOKE ALL … FROM identity, PUBLIC`                                                                                                      | MG   | `has_table_privilege('identity', 'identity.support_reset_records', 'SELECT')` is false                                                                                                         |
| 20  | Unscoped helper sets no scope                                           | Make `withUnscopedAppTransaction` set `app.org_id`                                                                                                   | UT   | `current_setting('app.org_id', true)` is null or `''` inside it                                                                                                                                |
| 21  | `grantRole` takes the organisation lock                                 | Remove the lock call                                                                                                                                 | GL   | a grant waits while the lock is held (P7)                                                                                                                                                      |
| 22  | Organisation revoke takes the lock                                      | Restore the `org_owner`-only condition                                                                                                               | GL   | an `org_admin` revoke waits while the lock is held                                                                                                                                             |
| 23  | `acceptInvitation` takes the lock                                       | Remove the lock call                                                                                                                                 | GL   | an acceptance waits while the lock is held                                                                                                                                                     |
| 24  | Invitation follow-up                                                    | At `invitations.ts:745-752`, check the builtin row with `roleGrantAllowed(inviter, { kind: "custom", permissions: <the 11 catalogue permissions> })` | IA   | the invitation is void when the inviter is Community Admin only in another community, with a custom role holding all 11 permissions here                                                       |
| 25  | Live grant includes open enrolment                                      | Use `activated_at is not null` only                                                                                                                  | SR   | an unactivated grant with an open window counts as live                                                                                                                                        |
| 26  | Reset ends tenant sessions only                                         | Drop the `kind in ('tenant', 'second_factor')` filter                                                                                                | SR   | P's `operator` session (fixture: signed in as operator, then the grant revoked, so no live grant) survives `runAdminResetB`                                                                    |
| 27  | Reset keeps ops passkeys                                                | Delete every passkey of P                                                                                                                            | SR   | P's ops-`rp_id` passkey survives                                                                                                                                                               |
| 28  | Reset deletes legacy passkeys                                           | Delete only admin-`rp_id` rows                                                                                                                       | SR   | P's null-`rp_id` passkey is gone                                                                                                                                                               |
| 55  | Reset deletes TOTP and backup codes                                     | Skip the backup-code delete                                                                                                                          | SR   | P has no TOTP row and no backup code after a reset                                                                                                                                             |
| 56  | Admin B consumes on success                                             | Skip the consume on the reset path                                                                                                                   | SR   | after a reset, R's `fresh_factor_at` is null                                                                                                                                                   |
| 57  | Admin B refuses without freshness                                       | In `runAdminResetB`, drop the freshness predicate from the conditional consume                                                                       | SR   | R with no fresh check, or with the check spent before B runs (P8), gets `fresh_required`, P unchanged                                                                                          |
| 58  | Admin B refuses a recovery session                                      | In `runAdminResetB`, map the consume's `recovery` outcome to `reset`                                                                                 | SR   | R on a backup-code session gets `recovery_session`, P unchanged                                                                                                                                |
| 29  | Only owner or admin resets                                              | Allow a holder of `access.users.manage`                                                                                                              | AR   | a custom role with all 11 permissions gets `forbidden` and one denial row                                                                                                                      |
| 30  | Only an owner resets an owner                                           | Treat `org_admin` as enough for an owner target                                                                                                      | AR   | an `org_admin` resetting an owner gets `forbidden` and one denial row                                                                                                                          |
| 31  | Non-member answers like unknown                                         | Skip the membership check                                                                                                                            | AR   | a member of another organisation only gives `not_found` and one denial row                                                                                                                     |
| 59  | Denial rows commit                                                      | Throw instead of return on refusal                                                                                                                   | AR   | after a `forbidden`, the denial row is present once the transaction ends                                                                                                                       |
| 32  | Freshness before the 409                                                | In the route, call `targetInOtherOrganisation` and answer `409` before `readSessionFreshness`                                                        | RT   | a multi-organisation target with no fresh check answers `403` with body `{"error":"fresh_required"}`                                                                                           |
| 33  | A 409 spends the fresh check                                            | Skip the consume on the `support_required` path                                                                                                      | RT   | a second attempt after a `409` answers `403 fresh_required`                                                                                                                                    |
| 34  | A 409 is audited                                                        | Skip `recordSupportRequired`                                                                                                                         | RT   | one denial row with purpose `access.second_factor.reset` and target P after a `409`                                                                                                            |
| 35  | Self reset refused                                                      | Remove the self check                                                                                                                                | RT   | resetting yourself answers `422 self_reset`                                                                                                                                                    |
| 36  | Admin reset refuses a live operator                                     | Skip the live-grant read in `runAdminResetB`                                                                                                         | RT   | a target with a live operator grant answers `409`, factors kept                                                                                                                                |
| 60  | The reset's own organisation lock                                       | Remove the `lockOrganisation` call in `authoriseSecondFactorReset` (A3)                                                                              | RB   | with the P7 seam, an owner's grant of `org_owner` to P has not returned while the reset is blocked, and the reset never removes an owner's factors for an `org_admin`                          |
| 61  | Nothing for the resetter                                                | Return a new session token for P in the body                                                                                                         | RT   | the `204` body is empty and P has no new session, challenge or code row                                                                                                                        |
| 62  | Billing read guard                                                      | Use `billing: "write"`                                                                                                                               | RT   | an owner of a read-only organisation resets a colleague: `204` (weakened: `402`)                                                                                                               |
| 45  | Route gate lists                                                        | Remove the admin reset route from `SESSION_ROUTES`                                                                                                   | GT   | the walk fails on a route on no list                                                                                                                                                           |
| 37  | Support options refuse non-`platform_security`                          | Allow `platform_support` and `platform_admin` on the options route                                                                                   | OR   | `POST /v1/ops/second-factor/reset/options` answers `403` for both and no new `identity.passkey_challenges` row exists                                                                          |
| 38  | Support passkey bound to the operator                                   | Pass no `expectedUserId`                                                                                                                             | OR   | operator A's challenge answered with operator B's passkey (`sign_count` 0, P7) gives `403 fresh_required`                                                                                      |
| 39  | 404 only after the passkey                                              | Look the address up before verifying the assertion                                                                                                   | OR   | an unknown address with a schema-valid wrong assertion answers `403 fresh_required`                                                                                                            |
| 63  | Challenge single use                                                    | Skip marking the challenge used                                                                                                                      | OR   | after the first reset, the challenge row's `consumed_at` is set; the same assertion sent again answers `403 fresh_required`                                                                    |
| 64  | Role re-read after the passkey                                          | Skip step (5)                                                                                                                                        | OR   | with the P7 seam (role revoked during the verify, another grant keeps the session), the reset answers `403` and P is unchanged (weakened: `204`)                                               |
| 65  | `acceptLegacy` false on ops verify                                      | Pass `acceptLegacy: true`                                                                                                                            | OR   | an operator credential with `rp_id` null and `sign_count` 0 (inserted by SQL in the test; production never writes one) gives `403 fresh_required`                                              |
| 66  | Origin check on the reset route                                         | Skip `originAllowed` on the reset route                                                                                                              | OR   | an otherwise valid request (valid cookie, body and assertion) with a wrong `Origin` is refused as other ops POST routes, and P is unchanged                                                    |
| 66b | Origin check on the options route                                       | Skip `originAllowed` on the options route                                                                                                            | OR   | an otherwise valid options request with a wrong `Origin` is refused and no `passkey_challenges` row is created                                                                                 |
| 67  | S1 live-grant refusal                                                   | Skip the live-grant read in `runSupportResetS1`                                                                                                      | OR   | a person with a live operator grant gives `422 operator_target`, no operator event written                                                                                                     |
| 40  | Only the support route uses the unscoped helper and the record function | Call `withUnscopedAppTransaction` from the directory route                                                                                           | OS   | the static check lists exactly one caller of each                                                                                                                                              |
| 41  | S2 before S3                                                            | Run S3 before S2                                                                                                                                     | OF   | a forced S2 failure leaves P's factors and sessions unchanged                                                                                                                                  |
| 42  | S3 re-checks a live grant                                               | Skip the S3 check                                                                                                                                    | OF   | a grant activated after S2 (P7) gives `422 operator_target`, factors kept                                                                                                                      |
| 43  | Support touches no operator session                                     | Drop the kind filter in S3                                                                                                                           | OF   | P's `enrolment` session (fixture: enrolment started, then the grant revoked, so no live grant) survives a support reset                                                                        |
| 68  | No personal data in logs or bodies                                      | Log the address on the `404` path                                                                                                                    | OF   | the captured logs and every body contain no address, ticket (outside the operator event), SQL text or stack                                                                                    |
| 44  | Support notice text                                                     | Use the owner closing for `reset_by_support`                                                                                                         | NT   | the `reset_by_support` body contains no "owner"                                                                                                                                                |
| 46  | Reset action only for owner or admin                                    | Show it for `roles.communityAdmin`                                                                                                                   | AU   | a Community Admin sees no "Reset two-factor" action                                                                                                                                            |
| 47  | No action on own row or an owner's row for an admin                     | Show it on every row                                                                                                                                 | AU   | the caller's own row has no action; an `org_admin` sees the note on an owner's row                                                                                                             |
| 48  | Ops address cleared                                                     | Keep the address in the form after the answer                                                                                                        | OU   | the email field is empty after a `204` and after a `404`                                                                                                                                       |

## Tasks

### Task 1: The refresh fix and the backup-code guard (D6, O0)

**Files:** `modules/core/identity/infrastructure/session.ts` (claim `RETURNING` and successor insert, `:340-371`); `modules/core/identity/infrastructure/second-factor.ts` (`isFreshFactor` `:164`, `freshCheckTotp` `:996-997`, `beginFreshPasskey` `:1613`, `verifyFreshPasskey` `:1646`, `consumeFreshFactorInTx` `:1046-1061`, their outcome types); `apps/api/src/second-factor-routes.ts` (`REFUSAL_STATUS` `:50`, `recovery: 401`); SI (pin 20 flipped), FC, SFR.

- [ ] Write the failing tests first: spec test 1 (backup-code sign-in, TOTP set up in the window, refresh, then `freshCheckTotp` gives `recovery`, a child View answers `403 recovery_session`, and the successor row carries both columns); pins 1 to 7, 49, 50; spec test 12's guard part.
- [ ] Flip the existing test at `session.integration.test.ts:1963`: "does not carry fresh_factor_at or recovery_until on refresh" → "carries recovery_until and second_factor_attempts on refresh, not fresh_factor_at". The commit message names it.
- [ ] Classify other tests that refresh a backup-code session (grep `recovery_until` and `otp_backup_code` in identity and `apps/api` tests); list each in the report.
- [ ] Gate.

**Must not break:** sign-in with a backup code and its 10-minute window (set up, add passkey, remove a lost passkey, new codes still work in the window); operator refresh; the fresh route's `401` answers for every other refusal.

### Task 2: Migration `0025`, the schema, the manifest and the unscoped helper

**Files:** `packages/db/drizzle/0025_*.sql` and its snapshot and journal entry; `modules/core/identity/db/schema.ts` (`operator_events` `:188-205`: `target_user_id`, `ticket_reference`, CHECKs; `second_factor_events`: `actor_user_id`, `operator_event_id`, CHECKs; new `support_reset_records`); `modules/core/identity/module.manifest.ts` and its test (`dataClasses`, all `internal`); `packages/db/src/app-transaction.ts` (`withUnscopedAppTransaction`) and `packages/db/src/index.ts`; MG, UT.

- [ ] Write MG and UT first (P5, P6, P7): spec tests 14, 15 (the function-level parts, including the unset and `''` cases on a fresh connection), 16, 24, 26, and pins 8 to 20, 51 to 54.
- [ ] `0025`: the `migrator` `FOR SELECT` policy; both functions exactly as the spec's Data rows, with `SET search_path = pg_catalog, app`, `REVOKE ALL … FROM PUBLIC`, `GRANT EXECUTE … TO app`; the columns, CHECKs and table; `REVOKE ALL ON identity.support_reset_records FROM identity, PUBLIC`; the action CHECK dropped and re-added with `second_factor_reset`.
- [ ] The migration recovery note (AGENTS.md §7) goes in the commit message and matches this plan's Rollback section.
- [ ] Gate.

**Must not break:** `two-factor-migration.integration.test.ts` (identity cannot update or delete event rows), the `family-delete-migration` and `contact-delete-migration` definer pins, `privileges.integration.test.ts`, `rls.integration.test.ts`.

### Task 3: The organisation lock on role writers, and the invitation follow-up

**Files:** `modules/core/access/infrastructure/grants.ts` (`grantRole` `:685-722`, `revokeRole` organisation branch `:760-761`); `modules/core/access/infrastructure/invitations.ts` (`acceptInvitation`, before `loadActor` at `:732`); GL, IA.

- [ ] Tests first: pins 21 to 24, and spec test 23 in IA.
- [ ] `grantRole` takes `lockOrganisation` first for every role; `revokeRole`'s organisation branch takes it unconditionally; `acceptInvitation` takes it at the top of its `app` transaction. The community branch of `revokeRole` is unchanged.
- [ ] Gate, with `invitations.integration.test.ts`, `grants.integration.test.ts` and IA each run five times (lock waits must not flake).

**Must not break:** bootstrap (`grants.ts:386` already takes the lock; a second take in one transaction is harmless for an advisory transaction lock); every existing grant and invitation test.

### Task 4: Identity reset transactions and notice kinds

**Files:** `modules/core/identity/infrastructure/second-factor-reset.ts` (new, P1 and P3); `modules/core/identity/infrastructure/operator.ts` (`appendOperatorEvent` `:61-89` returns the id and takes `targetUserId`, `ticketReference`; `OperatorAction` gains `second_factor_reset`); `second-factor.ts` (`appendSecondFactorEvent` `:235-245` takes `actorUserId`, `operatorEventId`; event union); `modules/core/identity/domain/second-factor-notice.ts`; `apps/api/src/mail/ses-second-factor-notice.ts` (P4); `modules/core/identity/public/index.ts`; SR, NT.

- [ ] Tests first: pins 25 to 28, 44, 55 to 58; spec test 10's mid-flight spend at identity level (P8); spec test 11 at identity level (no session, challenge, set-up secret or code row for P after `runAdminResetB`, and P's next email sign-in gives a restricted session only, in SR through the existing email sign-in functions); spec test 12's identity part; the exact notice bodies (spec test 19) in NT; `runSupportResetS1` and `runSupportResetS3` each with a live-grant case.
- [ ] Gate.

**Must not break:** operator sign-in, enrolment and their events; the existing notice kinds' text (asserted unchanged).

### Task 5: Access reset service and capabilities

**Files:** `modules/core/access/infrastructure/second-factor-reset.ts` (new, P1); `modules/core/access/public/index.ts` (register action `access.second_factor.reset` and purpose `access.second_factor.reset`; export the four calls); the kernel audit names list; `packages/contracts/src/access.ts` (`secondFactorResetRequest`; capabilities `roles` gains `orgOwner`, `orgAdmin`); `apps/api/src/access-routes.ts` (capabilities answer only); AR.

- [ ] Tests first: pins 29 to 31 and 59; spec tests 3 to 6, 8 and 9 at the service level, each with a denial-row assertion; two organisations in every test.
- [ ] Gate.

**Must not break:** the capabilities contract for existing callers (`communityAdmin` unchanged); `access-routes.test.ts`. The admin parses `roles` by hand (`apps/admin/src/people-access.tsx:30,48,89`), so it keeps working until Task 11 reads the new fields.

### Task 6: The admin reset route

**Files:** `apps/api/src/access-routes.ts` (the reset route added to the list `accessRoutes(deps)` returns; the notice deps wired from the existing SES notice sender through `apps/api/src/index.ts`); GT (`SESSION_ROUTES`); RT.

- [ ] Tests first: pins 32 to 36, 45, 61, 62; spec tests 2 to 10 at route level (each answer's status, body and `Cache-Control: no-store`; the no-factor-yet person still gets `204`), 11 (route half: the `204` body is empty and P has no new `identity.sessions`, `passkey_challenges` or email code row), 18 (admin), 19 (send failure), 20 and 25.
- [ ] The route follows the spec's steps 1 to 7: `sessionUser` and `communityScope` (P1); transaction A with the organisation lock and `authoriseSecondFactorReset`; `readSessionFreshness`; `targetInOtherOrganisation`; `runAdminResetB`; `recordSupportRequired` or `recordAdminReset` in A; commit; `sendResetNotice`.
- [ ] Gate.

**Must not break:** the child View route; every other `SESSION_ROUTES` entry.

### Task 7: The admin reset's barrier tests

**Files:** RB (new). No source change unless a barrier test finds a defect, which is then a reported stop, not an improvised fix.

- [ ] Spec test 13 (a) to (e) with the P7 lock-wait seam, and pin 60.
- [ ] Gate; RB five times green.

**Must not break:** RT.

### Task 8: The support reset routes: order, role and passkey

**Files:** `apps/api/src/ops-routes.ts` (two routes; `DEFAULT_OPS_PERMISSIONS` `:45-50`); P2 wiring in `apps/api/src/index.ts`; `modules/core/tenancy/module.manifest.ts` and its test (`ops.second_factor.reset`); `packages/contracts/src/ops.ts` (`opsSecondFactorResetOptionsBody`, `opsSecondFactorResetBody` with `email` a string of 1 to 254 characters and the ticket pattern, importing nothing from a module; `assertion` reuses `passkeyAuthenticateVerifyBody`, defined in `packages/contracts/src/auth.ts:90` and re-exported by `ops.ts`); GT (`OPS_ROUTES`); OR, OS.

- [ ] Tests first: pins 37 to 40, 63 to 67 and 66b; spec test 17's order, role, passkey, ticket, address, self and `operator_target` cases; P8's `401` case.
- [ ] Check order exactly as the spec: `Origin`, session and role and permission, body and `checkEmailFormat` (`400`), passkey (`403 fresh_required`), role re-read, `findUserByEmail` (`404`, `422 self_reset`), `runSupportResetS1` (`422 operator_target`), S2 through `withUnscopedAppTransaction`, `runSupportResetS3`, `sendResetNotice`.
- [ ] Gate.

**Must not break:** `ops-flow.integration.test.ts` (it builds `opsRoutes` with its own deps at `:376`; update them for the P2 checkout), `ops-isolation.test.ts` (extended, not loosened), operator sign-in.

### Task 9: The support reset's success path and answer bodies

**Files:** OR (extended). Source changes only to finish what Task 8's tests did not reach.

- [ ] Tests first: the success path writes the operator event, the started rows in both organisations of P, the `community_admin` removal and its rows, the recorded-event row and the `reset_by_support` row with its `operator_event_id`; the ops answer bodies (`{ "error": … }` for `422` and `403 fresh_required`, empty otherwise); spec test 12's support part.
- [ ] Gate.

**Must not break:** Task 8's tests.

### Task 10: The support reset's failure and reconciliation tests

**Files:** OF (new). No source change unless a test finds a defect (a reported stop).

- [ ] Pins 41 to 43 and 68 with the P7 seams; spec test 17's forced S2 and S3 failures; runbook queries (a) and (b), whose SQL text lives in OF and is copied verbatim into the runbook in Task 13; spec test 18 (ops).
- [ ] Gate; OF five times green.

**Must not break:** OR.

### Task 11: Admin UI

**Files:** `apps/admin/src/users-roles.tsx` (the row action, owner note, confirm dialog, `FreshCheck` with one retry, messages); `apps/admin/src/people-access.tsx` (parse `roles.orgOwner` and `roles.orgAdmin`); a small reset client in the admin API module; AU.

- [ ] Tests first: pins 46 and 47; spec test 21 (every answer's message, focus return, axe on the dialog).
- [ ] Gate.

**Must not break:** grant, revoke and invitation flows on the same screen; `fresh-check.test.tsx`.

### Task 12: Ops UI

**Files:** `apps/ops/src/second-factor-reset.tsx` (new), its route in `apps/ops/src/shell.tsx`, the passkey step through `apps/ops/src/webauthn.ts`, `apps/ops/src/messages.ts`; OU.

- [ ] Tests first: pin 48; spec test 22 (screen, confirm, passkey prompt, every message, address cleared, axe).
- [ ] Gate; then the Checkpoint 3 browser check (reviewer).

**Must not break:** sign-in, enrolment and the directory screens; `no-console.test.ts`, `no-injected-style.test.tsx`.

### Task 13: Documents, roadmap and final checks

**Files:** `docs/adr/0023-staff-2fa-recovery.md` (new); `docs/adr/0022-second-factor-for-staff.md` (status notes on points 6 and 7); `architecture.md` §11.1 and §11.4; `docs/ops-console.md`; `docs/runbooks/ops-second-factor-reset.md` (new); `docs/roadmap.md`.

- [ ] ADR 0023: D1 to D10, the two functions and why `migrator` owns them (O1, option A, with its four conditions), the `app` definer writing `identity` and reading `platform` (AGENTS.md §6), O6 option C and its residual as the project owner worded it, the S1 to S3 order, the accepted residuals (O3).
- [ ] The runbook: when to use the support reset, the call-back identity check, never ask for a code or sign in as the person, the two reconciliation queries (copied from OF), the `operator_target` case (the owner revokes the operator grant first), the O6 step (ask for `community_admin` again), the P6 membership probe.
- [ ] Roadmap: this row **done**; a new row for the Laravel-import set-up code, gated before any client import (O5); the A9 open items (the revoke decision; the empty-label family, roadmap only; acceptance by an inviter who is Community Admin only in another community, now tested); the snapshot (last shipped, next chunk, counts); an open item that staging verification waits for the next unpark (View one child field and check its audit row, the PR 94 steps, one admin and one support reset).
- [ ] Spec test 28: run the Dockerfile build-list test and the schema-import guard (`--force`), log both.
- [ ] `rm -f docs/plans/*-report.md`; `git status --short` shows nothing from `.superpowers/`.
- [ ] Gate.

## Owner decisions

- All recorded in the spec (O0 to O6, O1a, D9). Implementer: Antigravity Gemini 4 Hydrogen xhigh, with Claude Sonnet 5.5 as fallback. Reviewer agent: Claude Opus 5.5. Owner's checks and the second review: Claude Haiku 5.5 or Fable.
- Deviations (extra attempts, a fallback model, a fix commit between tasks) are recorded as amendments in this plan and in the pull request.
- Staging stays parked. There is no apply. The project owner is told of the D10 step order in the pull request.

## Rollback

Revert the merge. Migration `0025` only adds: two functions, one policy, one table, four nullable columns and widened CHECKs. Old code ignores all of them, so the revert needs no database change, and the recommended course is to leave them in place: the widened CHECKs keep the record of resets valid, and `identity.support_reset_records` keeps the reconciliation record. Removing them by hand is possible but not recommended: drop `app.user_in_other_organisation`, `app.record_support_factor_reset`, the policy `organisation_members_definer_read`, the table `identity.support_reset_records`, the four columns, and re-add `operator_events_action` and the `second_factor_events` event CHECK with their `0012` and `0024` lists, which first requires deleting every reset row from both event tables and so destroys the record of resets. Sessions refreshed under the new code keep `recovery_until`, which old code reads correctly. Users reset before a revert set up a factor at their next sign-in.
