# Plan: Operators and the operator audit view in the ops console

Spec: docs/specs/2026-12-06-ops-operators.md
Status: approved (2026-12-06, Abdus Salam)

Branch: `feat/2026-12-06-ops-operators`. Nine tasks, one commit each, test first. Every task ends with `pnpm gate` green.

## Order with A5 and A6

- **Depends on A5.** A5 task 5 extracts `apps/api/src/ops-guard.ts` (`requireOperator`, `handleOptions`, `verifyAssertionAndRecheck`, taking `rule {permission, requiredRole?}`). This chunk's branch is created from `origin/main` after A5 merges, and uses that guard. That is also the build guide's order (area 1, then area 2). No task here extracts the guard. If the chunk owner wants A4 first, the extraction lands first as its own pull request, and both plans are updated before approval.
- **Migration number.** Written as `0027` here. A2, A5 and A6 also plan new migrations. Whichever merges later renumbers and rebases its `operator_events` check change on the other's (`docs/work-split.md`).
- **ADR number.** 0028, with the same rule.

## Task 1: migration for `actor_user_id`, the two checks and the index

**Files:** `modules/core/identity/db/schema.ts`; `modules/core/identity/module.manifest.ts` (`operator_events.actor_user_id: internal`); `modules/core/identity/domain/manifest.test.ts`; `packages/db/drizzle/0027_*.sql` and its snapshot (generated); `packages/db/test/ops-operators-migration.integration.test.ts`.

**Start from `origin/main` after A5:** read `operator_events_ticket` and `operator_events_action` as A5 left them, and add the console rule to the ticket check (`... or (action in ('granted','revoked','recovery_regrant') and actor_user_id is not null)`). Never rewrite A5's part.

**Test first** (`ops-operators-migration.integration.test.ts`), against the migrated database:

- an old-shape `granted` row (no actor, no ticket) inserts;
- a `granted` row with an actor and a ticket inserts;
- **must-fail:** a `granted` row with an actor and no ticket is refused (`operator_events_ticket`);
- **must-fail:** a `signed_in` row with an actor is refused (`operator_events_actor`);
- **must-fail:** a row whose actor equals its `user_id` is refused;
- `second_factor_reset` and `setup_code_issue` rows still need their ticket, and so does A5's `community_create`;
- the index `operator_events_occurred_at_id_idx` exists on `(occurred_at desc, id desc)`;
- the manifest test lists `operator_events.actor_user_id` as `internal`.

**Change:** add the nullable column with its FK, replace `operator_events_ticket`, add `operator_events_actor`, add the index. Run `pnpm exec drizzle-kit generate` from `packages/db`, then check the SQL by hand: the only drop is `operator_events_ticket`, added again in the same migration with the wider rule; nothing else is dropped, and no `not null` on existing data. Running it again must report no schema changes.

**Must not break:** §1 rule 2 (identity has no `org_id`, and gets none). Existing integration tests that insert operator events stay green unchanged.

**Rollback:** the column, the new check and the index are additive, and the ticket check is replaced with a wider one. The recovery note: `alter table identity.operator_events drop constraint operator_events_actor; drop index operator_events_occurred_at_id_idx; alter table ... drop column actor_user_id;` and restore the old ticket check, in a later PR, only after the code that writes the column is reverted.

## Task 2: identity write functions for the console

**Files:** `modules/core/identity/infrastructure/operator.ts`; `modules/core/identity/infrastructure/operator-console.integration.test.ts` (new); `modules/core/identity/public/index.ts`; `modules/core/identity/domain/enrolment-code.ts` (exists; add `newEnrolmentCode`) and its unit test.

**Test first:**

- `newEnrolmentCode(fill)` returns 32 Base32 characters that `normaliseEnrolmentCode` accepts; with a fixed filler the output is the Base32 of those 20 bytes; the infrastructure call site passes `crypto.getRandomValues` (a test reads the call site's argument through the exported wrapper and checks 1,000 calls give no repeats).
- `grantOperatorAs(sql, kms, keyArn, {actorUserId, email, roleKeys, ticketReference, opsRpId, now, requestId})`:
  - writes the grants and returns `{userId, enrolmentCode, enrolmentExpiresAt}`; the `granted` rows carry the actor and the ticket;
  - refuses `self` when the address is the actor's own;
  - refuses `already_operator` when a requested role is already held, pending inside its window or active (today's same-role rule);
  - **adds a role to an active operator:** the new grant is pending, their ops passkeys are kept, and `verifyOperatorEnrolment` with the new code activates it at once;
  - allows a grant when the only pending grant's window has closed; today's clean-up `revoked` row has **no actor and no ticket**, and the new `granted` rows have both;
  - creates no `identity.users` row when refused for `self` or `already_operator` (the checks use `findUserByEmail` before `findOrCreateUserByEmail`);
  - **D1:** refuses `forbidden` when `platform_security` is requested, or the target holds a live `platform_security` grant, and the actor does not hold it.
- `revokeOperatorAs(sql, {actorUserId, targetUserId, ticketReference, opsRpId, now, requestId})`:
  - revokes as `revokeInTransaction` does, ends `operator` and `enrolment` sessions, deletes ops passkeys; the `revoked` rows carry actor and ticket;
  - refuses `self`, `not_operator` (no live grant), `forbidden` (D1: target holds a live `platform_security` grant, actor lacks the role);
  - **D5:** refuses `last_holder` when the target is the last active `platform_security` or `platform_admin` holder;
  - **D5 concurrency, deterministic:** the test holds `pg_advisory_xact_lock(hashtextextended('operator:roster', 0))` in an outside transaction, starts two `revokeOperatorAs` calls that would each remove one of the last two active `platform_admin` holders, asserts both are waiting on that lock (`pg_locks`), then releases it and expects one success and one `last_holder`. The wait is detected with the same `pg_stat_activity` poll, expecting two waiters. Without the roster lock the first assertion fails;
  - **stale actor:** the test holds the roster lock in an outside transaction, starts the call, polls `pg_stat_activity` until it waits (`wait_event_type = 'Lock'`, `wait_event = 'advisory'`, the pattern at `operator.integration.test.ts:2500-2560`), then revokes the actor inside the holder's own transaction with `revokeInTransaction` (exported for identity's own tests only, like `lockOperatorUser`; never from `public/`), commits, which releases the lock, and expects `forbidden`. The one-off `revokeOperator` is not used here, because it would wait on the held lock. The actor in this test holds only `platform_security`;
  - **`enrolment_open`:** a target with a pending grant inside its window, granted a different role, is refused and keeps its passkeys;
  - the D5 test for revoke covers the reachable case only (`platform_admin`); `platform_security` cannot reach zero by revoke, because the actor holds it and cannot be the target.
- `recoverOperatorAs(...)`: needs `platform_security` among the actor's live active grants (`forbidden` otherwise), refuses `self`, `not_operator`, D1 and D5 as the spec says, writes `revoked`, `recovery_regrant` and `granted` rows with actor and ticket, returns a new code.
- The existing `grantOperator`, `revokeOperator` and `recoverOperator` tests stay green unchanged, and their rows still have no actor.

**Change:**

- `appendOperatorEvent` takes optional `actorUserId`. `grantInTransaction` and `revokeInTransaction` pass `actorUserId` and `ticketReference` to the rows for the target; the clean-up rows for closed windows get neither.
- The `…As` functions take `actorUserId`, not a roles list. Order inside one transaction: the roster lock `pg_advisory_xact_lock(hashtextextended('operator:roster', 0))`; the actor's active grants (refuse `forbidden` if none; they decide D1 and recover); today's per-user lock on the target; then the target's live grants for D1, `already_operator`, `enrolment_open` and D5. No other path takes the roster lock after a per-user lock, so there is no cycle.
- Today's `grantOperator`, `revokeOperator` and `recoverOperator` (the one-off) also take the roster lock first, so a one-off run cannot race a console action. Their behaviour is otherwise unchanged.
- `newEnrolmentCode(fill)` takes the byte filler as an argument, like `eightDigitsFrom`; the infrastructure passes `crypto.getRandomValues`. The unit test passes a fixed filler.
- D5 counts active grants by role after the change, inside the transaction.
- Refusals are `IdentityError` codes: `self`, `already_operator`, `not_operator`, `forbidden`, `last_holder`.
- Export the three functions, `newEnrolmentCode` stays internal.

**Must not break:** ADR 0015's recovery behaviour; the one-off's results; §1 rule 8 (the code is returned, never logged or stored in clear).

## Task 3: identity read functions

**Files:** `modules/core/identity/infrastructure/operator-read.ts` (new) and `operator-read.integration.test.ts`; `modules/core/identity/public/index.ts`.

**Test first:**

- `listOperators(sql, {viewerUserId, now})` returns one row per user with an unrevoked grant: `userId`, roles with status `active`, `pending` or `window_closed`, passkey count on the ops RP ID, last `signed_in` time, newest grant time, `isYou`. A fully revoked user is absent. No field holds an address (the test serialises the result and checks for `@` and for the fixture's address).
- `findOperatorByEmail(sql, kms, keyArn, {email})` returns `{userId}` for an operator, `null` for an unknown address and for a user with no live grant.
- `listOperatorEvents(sql, {subjectId?, includeRoutine, cursor?, limit, now})`:
  - newest first, keyset cursor on `(occurred_at, id)`, stable across inserts made between pages;
  - `subjectId` matches `user_id`, `actor_user_id` and `target_user_id`;
  - `includeRoutine: false` leaves out `signed_in` and `signed_out` and keeps `sign_in_refused`;
  - **must-fail:** `limit` above 100 is clamped to 100;
  - the first page covers the last 30 days; later pages go further back by cursor;
  - an old-shape `granted` row and a closed-window clean-up row both return `actorUserId: null`;
  - it selects a named column list (`id`, `user_id`, `actor_user_id`, `target_user_id`, `target_organisation_id`, `target_community_id`, `action`, `role_key`, `ticket_reference`, `request_id`, `occurred_at`). A6 adds its own columns in its own task;
  - `nextCursor` is returned whenever an older row exists, also past the first 30 days.

**Must not break:** §1 rule 5 (no address in any result).

## Task 4: contracts

**Files:** `packages/contracts/src/ops.ts`, `packages/contracts/src/ops.test.ts`.

**Test first:** request and response schemas for the seven routes; the ticket regex; `roleKeys` non-empty, unique, known; `limit` 1 to 100; `email` only on `grant` and `find` requests; no response schema has an `email` key (a test walks every response schema's shape). `OPERATOR_ACTION_LABELS` covers every action in today's `operator_events_action` check.

**Must not break:** existing ops contract tests.

## Task 5: write routes

**Files:** `apps/api/src/ops-operator-routes.ts` (new); `apps/api/src/ops-routes.ts` (register the routes, extend `DEFAULT_OPS_PERMISSIONS`); `modules/core/tenancy/module.manifest.ts` (the four `ops.*` keys, beside today's) and its manifest test; `apps/api/src/ops-operator-routes.integration.test.ts` (new).

**Permissions,** added to today's map (nothing removed): `platform_admin` gains `ops.operators.view`, `ops.operators.manage`, `ops.audit.view`; `platform_security` gains the same plus `ops.operators.recover`; `platform_support` gains `ops.audit.view`.

**Test first** (through `opsRoutes`, with the test KMS, a real identity database and the test passkey helper the reset tests use):

- `options`, `grant`, `revoke`, `recover`: `platform_support` gets `403`; a bad Origin gets `403`; no cookie gets `401`.
- **Check order:** with a wrong assertion, `grant` answers `403 fresh_required` for a known and an unknown address alike, and the count of `identity.users` rows is unchanged.
- Grant answers `200` with `userId`, `enrolmentCode`, `enrolmentExpiresAt`; the code enrols a new operator through the existing enrolment routes (end to end in the test).
- `self`, `already_operator`, `last_holder` bodies; D1 `403`; recover by `platform_admin` without `platform_security` gets `403`.
- After a console revoke, the revoked operator's `GET /v1/ops/me` answers `401`.
- **Log scan:** every `deps.log` line written during the suite matches `^[a-z_]+(:[a-z_]+)?$`; none contains the fixture address, the code or the ticket.
- Responses carry `cache-control: no-store`.

**Change:** the routes, using A5's guard (`requireOperator`, `handlePasskeyOptions`, `verifyAssertionAndRecheck`) with `rule {permission}` (and `requiredRole: "platform_security"` for recover), in the order the spec lists. D1 is decided in identity, under the lock, not in the route.

## Task 6: read routes

**Files:** `apps/api/src/ops-operator-routes.ts`; `apps/api/src/ops-operator-routes.integration.test.ts`.

**Test first:** `list`, `find`, `audit/events`: permissions per role (`platform_support` gets `403` on `list` and `find`, `200` on `audit/events`); bodies validated by the contracts; `find` answers `404` for unknown and non-operator addresses alike; no response body contains `@`; `audit/events` with `limit: 500` is refused `400` by the contract.

## Task 7: Operators page

**Files:** `apps/ops/src/operators.tsx`, `operators.test.tsx`; `apps/ops/src/shell.tsx` (route and link, gated like the reset screen); `apps/ops/src/api.ts`; `apps/ops/src/messages.ts`.

**Test first:**

- the link and route are hidden and redirect for `platform_support`;
- the table renders statuses, "You", and no Revoke or Recover on your own row; Recover appears only for `platform_security`;
- grant flow: roles named in words before the passkey step; the code shown once with the private-channel wording; leaving the page clears it (unmount, remount, absent); the code is not in `localStorage` or `sessionStorage`;
- find by email: the field is cleared after the answer;
- the error words map to the spec's sentences; passkey cancel shows "Nothing was changed.";
- axe: no violations on the table, the grant dialog and the code panel.

## Task 8: Audit page

**Files:** `apps/ops/src/audit.tsx`, `audit.test.tsx`; `apps/ops/src/shell.tsx`; `apps/ops/src/api.ts`.

**Test first:** defaults (last 30 days, routine off); the ID filter; Load more passes the cursor; the actor rule (an old-shape row and a closed-window clean-up row show "Not from the console", a reset shows its operator as actor); unknown action keys shown raw; empty state; axe clean.

## Task 9: docs and catalogue

**Files:** `docs/adr/0028-operators-in-the-ops-console.md`; `architecture.md` §11.4; `docs/runbooks/ops-operator.md` ("Use the ops console first"; the one-off for self-recovery, a sole `platform_admin` and lock-out; a lost code means revoke and grant again); `docs/ops-console.md` (area 2 implemented, "What exists today" rows); `docs/work-split.md` (A4 done); `docs/roadmap.md` (A4 done, snapshot); `AGENTS.md` line 9 (counts and names).

**Check:** `pnpm gate`; the traceability check finds this spec and plan with `approved`.

## Security settings: test and the change that must make it fail

The implementer makes each change once, sees the named test fail, restores the source, and reports the failure in session scratch. The weakened tree is never committed.

| #   | Setting                            | Test                                                           | Change that must make it fail                                                          |
| --- | ---------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | `platform_support` refused         | task 5 and 6 role tests                                        | add `ops.operators.view` to `platform_support` in `DEFAULT_OPS_PERMISSIONS`            |
| 2   | D1                                 | task 2 `forbidden` tests; task 5 D1 `403`                      | remove the `platform_security` check in `grantOperatorAs`                              |
| 3   | Recover needs the role             | task 5 recover by `platform_admin`                             | drop `requiredRole` from the recover route's rule                                      |
| 4   | No self action                     | task 2 and 5 `self` tests                                      | remove the self comparison in `revokeOperatorAs`                                       |
| 5   | Check order                        | task 5 wrong-assertion test                                    | move the address lookup before the assertion check                                     |
| 6   | Enrolment code                     | task 2 random-source test; task 5 log scan                     | replace `crypto.getRandomValues` with `Math.random`; add the code to a `deps.log` line |
| 7   | D5 with concurrency                | task 2 deterministic concurrent revoke test                    | remove the roster lock from the `…As` functions                                        |
| 8   | Actor and ticket on console rows   | task 1 must-fail row; task 2 row assertions                    | drop `ticketReference` from `revokeInTransaction`'s event call                         |
| 9   | No address, body filters, page cap | task 3 and 6 `@` scans; task 3 clamp                           | return the decrypted address in `listOperators`; remove the clamp                      |
| 10  | Revoke ends sessions               | task 2 revoke test (sessions ended); task 5 `/me` after revoke | remove the session update from `revokeInTransaction`                                   |
| 11  | Actor roles read under the lock    | task 2 stale-actor test                                        | use roles passed in from the route instead of reading them in the transaction          |
| 12  | Clean-up rows have no actor        | task 2 closed-window test; task 8 label test                   | pass `actorUserId` to the clean-up `revoked` rows                                      |

## Rollback

Revert the pull request. The migration is additive and old code ignores the column, so it can stay until a later contract PR removes it (task 1's note). Operators granted from the console stay valid: they are ordinary grants. The one-off works throughout.

## Proof

Named in the pull request body: the next milestone staging proof after merge covers this chunk, with an A1 harness journey that grants a synthetic operator, enrols them with two virtual passkeys, checks the Audit page, and revokes them. Staging is not unparked in this chunk.
