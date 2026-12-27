# Plan: Keep working staff signed in

Spec: docs/specs/2026-12-25-staff-session-length.md
Slug: staff-session-length
Status: approved (2026-12-25, Abdus Salam)

Branch: `feat/2026-12-25-staff-session-length`, from `origin/main`. Four tasks, one commit each. No staging apply: the next milestone proof covers it.

## Task 1: Let a staff session hold a daily limit

- **Files:** `packages/db/drizzle/0066_staff_session_length.sql` with its journal and snapshot (or the next free number), `modules/core/identity/db/schema.ts`, the identity schema integration tests.
- **Test first:** a `tenant` row is accepted with and without `absolute_expires_at`. An `operator` or `support` row without it is refused. A `member`, `enrolment` or `second_factor` row with it is refused.
- **Wave:** expand. The check is replaced in one statement. Old code, which writes null, keeps working.
- **Must not break:** the other five kinds. The migration runs before the new code, which writes a value the old check refuses.

## Task 2: Give new staff sessions the two limits

- **Files:** `modules/core/identity/infrastructure/session.ts`, `session.integration.test.ts`, and the tests that pin 900 seconds for a `tenant` session.
- `computeSessionExpiries` for `tenant`: access and refresh expiry `now + STAFF_IDLE_MS`, absolute expiry `now + STAFF_MAX_MS`. The caller still can't pass an absolute expiry for `tenant`. A session made with a backup code keeps 15 minutes for both, with no absolute expiry. `createSessionInTransaction` already has the factor, and passes it in.
- `refreshSession` for a `tenant` row with an absolute expiry: both expiries are `least(now + STAFF_IDLE_MS, absolute)`, and the successor carries the same absolute expiry. A row without one is refused, so an old sign-in can't be renewed for 30 days.
- `readSession` and `refreshSession` also refuse a row whose absolute expiry has passed.
- `accessExpiresInSeconds` stops capping a `tenant` token at 900. `createSessionInTransaction` and `refreshSession` don't pass it the kind today, so they start to.
- **Test first:** a new session's three times, at each of the six places that make one. A chain of renewals ends at 12 hours. An old row isn't renewed. A row past its absolute expiry, with a later access expiry put there by the test, is refused by both. A backup-code session has 15 minutes and isn't renewed. Operator, member and support times are unchanged.

## Task 3: Extend a session when it's used

- **Files:** `modules/core/identity/infrastructure/session.ts` (`readSession`), `session.integration.test.ts`, one route test in `apps/api/src/account-routes.integration.test.ts`.
- After a good read of a `tenant` row with an absolute expiry, if the new expiry is at least 5 minutes later than the stored one, one `UPDATE` sets `access_expires_at` and `refresh_expires_at` to `least(now + STAFF_IDLE_MS, absolute_expires_at)` where the id matches, `revoked_at is null`, `absolute_expires_at is not null`, the kind is `tenant`, the row hasn't expired and the stored value is earlier. It is one function, so a test can call it after a sign-out.
- **Test first:** used at 1 h 59 min, it still works at 3 h 50 min. Unused for 2 hours, it's refused, and the refused request doesn't extend it. Used all day, it's refused at 12 hours. Two reads a minute apart make one write. Calling the extension on a row that was signed out, or that has expired, changes none of its times. An old row, a backup-code session and, read with `kinds` that include them, a member, an operator and a support session keep their stored times. A child View still needs a fresh second factor in a session that was extended.
- **Must not break:** a request where the update changes no row still succeeds, because the read already passed.

## Task 4: Documents

- **Files:** `docs/adr/0049-staff-session-length.md`, `architecture.md` §11.1 and its line on refresh-token rotation, `docs/work-split.md`, `docs/roadmap.md` (done, snapshot), and the runbook lines that say access tokens last 15 minutes for staff.

## Settings and the change that must fail each test

| Setting                                  | Weakened source                                          | Test that must fail                                       |
| ---------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------- |
| 2 hours without use                      | `STAFF_IDLE_MS` set to 3 hours                           | Unused for 2 hours is refused                             |
| 12 hours in all                          | Leave the absolute-expiry condition out of `readSession` | A row past its absolute expiry is refused                 |
| 12 hours in all, as written              | Leave `least(…, absolute)` out of the extension          | The stored time never passes 12 hours                     |
| Renewal keeps the daily limit            | Give the successor `now + STAFF_MAX_MS`                  | A chain of renewals ends at 12 hours                      |
| A revoked session is never extended      | Drop `revoked_at is null` from the update                | A signed-out row's times don't change                     |
| An expired session is never brought back | Drop the expiry condition from the update                | An expired row's times don't change                       |
| Only staff sessions are extended         | Drop the kind condition                                  | A support and an operator session keep their stored times |
| An old sign-in isn't extended            | Drop `absolute_expires_at is not null`                   | An old row isn't extended                                 |
| A backup-code sign-in stays short        | Give it the two staff limits                             | A backup-code session has 15 minutes                      |
| At most one write in 5 minutes           | Drop the 5-minute condition                              | Two reads a minute apart make one write                   |
| A fresh second factor stays 5 minutes    | Move `fresh_factor_at` in the extension                  | A child View after an extension needs a new one           |

Each change is made once, seen to fail, and put back. The weakened tree is never committed.

## Checks

`pnpm gate`, the identity and API integration suites, then a local browser check with a short idle limit set only in the scratch copy: work past the old 15 minutes with no sign-in, then stop, and see the sign-in page.

## Rollback

Revert the pull request. Old code reads the longer times as they stand, so a session made before the revert ends within 2 hours without the admin renewing it. The renewal route goes back to what it does today, 30 days, which the admin has never used. To close that too, sign all staff out once after the revert. The wider check can stay.
