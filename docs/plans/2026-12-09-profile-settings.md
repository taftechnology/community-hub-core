# Plan: Profile Settings

Spec: docs/specs/2026-12-09-profile-settings.md
Status: approved (2026-12-09, Adnan Bin Hossen)

Branch `feat/2026-12-09-profile-settings` from `origin/main`. One commit per task, test first. Migration wave: **expand only** (`0034` adds a nullable column, a new table and an index; nothing is dropped or narrowed). Rollback: revert the merge; the column and table stay unused, and a later contract migration drops them if wanted. Each task runs `pnpm gate` (known Windows-only failures allowed: drizzle generate ENOENT, image-publish symlink EPERM, `packages/ui` text-primary path, local-stack certs, proof file modes) and tees its logs to `.superpowers/sdd/`. Tests that involve time inject `now`; none reads the real clock against a fixed date.

The project owner answered O1 (b), O2 (b) and O3 (a) on 2026-12-09; his conditions are in the spec's Owner decisions.

## Task 1 — migration 0034, schema and manifest

Files: `modules/core/identity/db/schema.ts` (`users.name`, `emailChanges` with the partial unique index `email_changes_live_user` on `(user_id) where consumed_at is null` and the index on `(user_id, created_at)`), `packages/db/drizzle.schema.ts` (wiring, if the factory's table list needs it), `packages/db/drizzle/0034_*.sql` + snapshot + journal (generated, then hand-added lines as in `0030`: `REVOKE DELETE, TRUNCATE ON identity.email_changes FROM identity` and `REVOKE ALL ON identity.email_changes FROM app, platform, PUBLIC`), `modules/core/identity/module.manifest.ts` dataClasses, `manifest.test.ts`, `packages/db/test/profile-settings-migration.integration.test.ts` (new, beside and in the style of `users-roles-parity-migration.integration.test.ts`).

Test first:

- the migration applies on an empty database and on one at `0033`;
- `has_table_privilege`: `identity` has select, insert and update and not delete on `identity.email_changes`; `app`, `platform` and `PUBLIC` have none. The probe is proved by the same query returning true for `identity` select on `identity.otp_challenges`;
- the partial unique index refuses a second live row for one user, and accepts a live row after a spent one;
- the manifest test lists every new column with its class.

Rule: no `org_id` on identity tables; no value imports from `@community-hub/db` in the schema file.

## Task 2 — identity: account name and sign out of all devices

Files: `modules/core/identity/infrastructure/account-profile.ts` (new), `session.ts` (`readSession` also returns `sessionId`, public, so the route can pass the bearer session's id as `keepSessionId`; `endAllTenantSessions`; `endOtherSessions` gains `returning kind, refresh_family` so callers can write events), `user-emails.ts` (`readUserProfiles`: email and name for a set of ids, same 500 cap and validation as `readUserEmails`), `public/index.ts`, tests.

- `readOwnProfile(userId)`, `updateOwnName(userId, name)`: encrypt with AAD label `identity.users.name`, row id = user id, under the AU identity key. Validation: trim, 1 to 255 Unicode code points (`[...name].length`), no control characters (`\p{Cc}`), else `IdentityError("invalid_input")`.
- `endAllTenantSessions(sql, userId, now)`: one transaction, `lockSecondFactor(tx, userId)` first, then revoke the user's `tenant` and `second_factor` sessions (`revoked_at is null`), `returning kind, refresh_family`, and write one `signed_out` event per distinct family. `operator` and `enrolment` sessions are never touched.

Tests (integration, Docker database):

- the name round-trip, with the stored bytes not containing the plaintext;
- the validation: empty, 256 code points (and 255 four-byte emoji accepted), a control character;
- with two users, updating A never changes B;
- end-all revokes every family of A, the current one included, and a refresh with any of A's tokens then returns null;
- B's sessions, an operator session and an enrolment session stay live;
- the event count equals the number of revoked families, `second_factor` families included;
- **the lock** (no timing): hoist `waitForAdvisoryLockWaiter` from `fresh-consume.integration.test.ts:298` into a shared identity test helper (it polls `pg_locks`, no sleep). Connection 1 opens a transaction, takes `lockSecondFactor(A)` and rotates A's session by raw SQL as a refresh does (marks the row replaced and revoked, inserts a live successor in the same family), uncommitted. End-all starts on connection 2; the helper sees it waiting on the advisory lock; the test commits connection 1, awaits end-all, then asserts the successor is revoked.
- `readSession` returns the session id.

## Task 3 — identity: change sign-in email

Files: `modules/core/identity/infrastructure/email-change.ts` (new), `email-otp.ts` (the sweep call in `startEmailOtp`), `domain/otp-mail.ts` (a `purpose` on `send`: `sign_in` | `operator_enrolment` | `email_change`), the SES OTP adapter (`ses-otp-mail.ts:72-78`, the email-change subject and body from the spec), `domain/second-factor-notice.ts` (`email_changed`), the SES notice adapter (`apps/api/src/mail/ses-second-factor-notice.ts`: the `email_changed` text and closing, and `SUBJECT` becomes a per-kind map, existing kinds unchanged), `invitation-email.ts` (`closeInvitationEmailsForAddress(tx, emailBidx)`), `public/index.ts`, tests.

- `startEmailChange(sql, kms, keyArn, mail, { userId, newEmail, now })`:
  1. Normalise with `checkEmailFormat` (`invalid_input` before anything else).
  2. Refuse a user with an operator grant that has `revoked_at is null`, pending or active (`operator.ts:1009-1018`) (`operator_account`).
  3. Derive the keys. In one transaction:
     - take `lockSecondFactor`;
     - run `sweepExpiredEmailChanges(tx, now)`: clear `new_email` and `new_email_bidx` on rows past `expires_at`, `order by id for update skip locked` (as `sweepInvitationEmails`, `invitation-email.ts:218-260`); the same sweep runs in confirm and in `startEmailOtp`;
     - count this user's rows created in the last hour (3 or more: commit and return `sent` without mail);
     - spend and clear the user's live row;
     - spend the fresh factor with `consumeFreshFactorInTx` (`second-factor.ts:1130`) in this transaction (the route passes the session; `not_fresh` rolls the whole start back with `fresh_required`);
     - insert the new row: `new_email` with AAD label `identity.email_changes.new_email` and row id = row id, `new_email_bidx`, and the HMAC code under label `identity.email_change`, valid for 10 minutes.
  4. After commit, send with purpose `email_change`. If sending throws, spend and clear the row, log the kind only, and still return `sent`.
  5. The result is the same for free, taken and same-as-current addresses.
- `cancelEmailChange(sql, { userId, now })`: spend and clear the live row.
- `confirmEmailChange(sql, kms, keyArn, notice, { userId, keepSessionId, code, now })`:
  1. Read the old address first.
  2. In one transaction under `lockSecondFactor`, run the sweep, repeat the operator-grant check, and apply the `verifyEmailOtp` attempt pattern (`email-otp.ts:84-140`) to the user's live row (`user_id = $1 and consumed_at is null and expires_at >= now and attempts < 5`, `for update`), clearing `new_email` and `new_email_bidx` whenever it spends the row.
  3. On a match:
     - if `new_email_bidx` is the user's own current one, commit the spend and return `unchanged` (no session ended, no notice);
     - if `new_email_bidx` belongs to another user, return `email_unavailable` (the row is spent);
     - otherwise update `email` (re-encrypted, label `identity.users.email`, row id = user id) and `email_bidx`;
     - run `endOtherSessions` and write one `signed_out` per revoked family;
     - run `closeInvitationEmailsForAddress(oldBidx)`;
     - run the email update inside a savepoint (`tx.savepoint`); on `isUsersEmailConflict` roll back to the savepoint, commit the spend, and return `email_unavailable`.
  4. After commit, send the `email_changed` notice to the old address. On failure log the kind only.

Tests (inject `now`):

- the code is bound to the user: B's session cannot spend A's code;
- 5 wrong tries spend it, and a 6th try with the right code fails;
- an expired code is refused;
- a spent code is refused: a second confirm with the same code, and a confirm after `email_unavailable`;
- a new start spends the previous code (the old code then fails);
- a taken address is refused only at confirm, with `email_unavailable`, and the start result is deep-equal for free and taken;
- the 4th start in an hour sends no mail;
- a provider refusal still returns `sent`, and the row is spent and cleared;
- after success, a sign-in OTP for the old address finds no user, and the new address finds A;
- other sessions are revoked, the kept one stays live, and one `signed_out` event is written per revoked family;
- the notice goes to the old address with kind `email_changed`, and the code mail goes to the new address with purpose `email_change`;
- an open invitation to the old address is closed and cleared: after the change a second account signs in with the old address (`verifyEmailOtp` creates it), its accept is refused, and the invitation row's `email_bidx` is null;
- `new_email` is null after spend, cancel and success, and after expiry once any start, confirm or sign-in code start has run (injected clock);
- a same-address confirm answers `unchanged`, ends no session and sends no notice;
- the race path: a second user takes the new address between the pre-check and the update (stubbed by inserting it inside the test's hook before the savepoint), the answer is `email_unavailable` and the code stays spent;
- the email-change lock: the same two-connection pattern as Task 2 (connection 1 holds A's `2fa:` lock and rotates a session by raw SQL; confirm waits; after commit the successor is revoked);
- the notice body never contains the new address, and the stored ciphertexts decrypt only with their own AAD labels (`identity.users.name`, `identity.email_changes.new_email`, `identity.users.email`);
- a grant and a user link of A are unchanged by the change;
- a user with a pending or active operator grant gets `operator_account` and no mail is sent; a grant created between start and confirm makes confirm refuse.

## Task 4 — API: account routes

Files: `apps/api/src/account-routes.ts` (new), its registration beside the other route groups, `packages/contracts` (strict zod schemas), `apps/api/src/index.test.ts` (route count 135 → 141 and the marking map), `apps/api/src/__snapshots__/production-routes.txt`, `apps/api/src/account-routes.integration.test.ts`.

Routes as the spec's Contracts table.

- The session comes from `readSession`, as `sessionUser` does (`access-routes.ts:471-486`). A `second_factor` session answers 401.
- The host gate is `foreignHost`, as `access-routes.ts:464-469` uses it.
- Email start order:
  1. Parse the body (400 `email_invalid` for a bad address) before anything else.
  2. Check the operator grant.
  3. Read freshness: a backup code or a recovery session gives 403 `recovery_session`; not fresh gives 403 `fresh_required` (`access-routes.ts:611-621`, `948-967`).
  4. Call the identity start, which spends the fresh factor in its own transaction.
- `keepSessionId` for confirm is the `sessionId` that `readSession` now returns.
- Every answer carries `no-store`. Errors are fixed codes only. Logs carry route and status only.

Tests:

- each route with no bearer (401), with a `second_factor` session (401), and on a foreign host (404);
- a body with an extra `userId` gives 400 `invalid_request`;
- email start:
  - a bad address gives 400 and the fresh factor stays unspent;
  - without freshness, 403 with body `fresh_required`;
  - with backup-code freshness, 403 `recovery_session`;
  - with a recovery session, 403 `recovery_session`;
  - with a fresh factor, 202;
  - a second start without a new fresh factor, 403 `fresh_required`;
  - an operator, 409 `operator_account`;
- end-all, then a refresh fails (401);
- `Cache-Control: no-store` on every answer, the error answers included;
- a log spy sees no name, email or code;
- every error answer's body is one of the fixed codes in the spec's table (a table-driven test).

## Task 5 — API: account name on Users & Roles

Files: `apps/api/src/access-routes.ts` (the users/list handler and its minor branch at `1196-1215`, which sets `accountName: null` explicitly), the `readUserProfiles` call in place of `readUserEmails`, `packages/contracts` (`accountName`), a scan test, tests, and the existing tests that spy on or mock `readUserEmails`: `users-list.integration.test.ts:1663-1681` and `:1994`, `invitations.integration.test.ts:694-708`, `access-routes.test.ts:18` and `:80`. They are re-pointed to `readUserProfiles` and each asserts the id set it was called with (minor-linked, withheld and other-organisation ids absent), so none can pass with zero calls.

`accountName` goes through the same id set as the email (the inline filter at `access-routes.ts:1153-1160`). It is only set for a member with no linked adult contact; when there is one, its name wins. Sort order: contact name, then account name, then email. A scan test asserts that no file under `modules/ops*`, `apps/ops*` or the ops routes in `apps/api/src` imports `readUserProfiles` or reads `users.name`.

Tests:

- a member with no contact shows the account name;
- a member with a linked adult contact shows the contact name;
- a withheld row and a minor-linked user show `null`, and a spy asserts their ids never reach `readUserProfiles`, also when the caller is a `community_admin` (O4);
- a user in another organisation is never decrypted (two organisations);
- the scan test.

## Task 6 — admin: account menu and Profile Settings (name, sign out of all devices)

Files:

- `packages/ui/src/user-menu.tsx`: an optional header slot and link items.
- `apps/admin/src/shell-layout.tsx`: the header from profile/read, a skeleton while loading, items only on failure, a refresh after a save.
- `apps/admin/src/shell.tsx`: route `/profile`, title "Profile Settings".
- `apps/admin/src/profile-settings.tsx` (new).
- `apps/admin/src/sign-out.ts`: the end-all path. It clears tokens and goes to `/sign-in?signout=everywhere`. A 401 counts as done. A network error or 5xx keeps the session and returns an error.
- `apps/admin/src/sign-in.tsx`: the `signout=everywhere` notice beside `signout=unconfirmed` (`sign-in.tsx:42,173`).
- The proof harness callers whose selectors the menu changes: `tooling/proof/journeys/lib/sign-in.ts:122`, `tooling/proof/journeys/lib/sign-in.test.ts:21-39`, `tooling/proof/journeys/lib/invitee.ts:48`, `tooling/proof/journeys/auth-invite-passkey.ts:41`. Also grep `apps/admin/src/*.test.tsx` and the open pull requests for "Sign out" and the user menu.
- Tests.

Tests:

- the menu header shows the name, "No name set" when there is none, and the email; it shows a skeleton while loading;
- Profile Settings navigates to the screen;
- saving the name shows "Saved.", moves focus to it, and updates the header;
- an empty name and a 256-code-point name show the field errors;
- Sign out of all devices opens the ConfirmDialog, and Cancel keeps the session;
- confirming calls end-all, clears the tokens and lands on `/sign-in` with the notice;
- a 5xx keeps the dialog open with the error message and keeps the tokens;
- a 401 counts as done;
- axe on the screen and the dialog.

## Task 7 — admin: change sign-in email; Users & Roles name

Files: `apps/admin/src/profile-settings.tsx` (email panel), the `fresh-check.tsx` use, `apps/admin/src/users-roles.tsx` (`accountName` in place of "No contact linked" at `297-301`; `UserDetailView` gains `accountName`; `userOptionLabel` at `327-338` orders contact name, then `accountName`, then email, then "User without details"), tests.

Tests:

- 403 `fresh_required` opens the fresh-check dialog and retries once; a second `fresh_required` shows its message;
- `recovery_session` and `operator_account` show their messages;
- the code step works;
- a wrong code shows its message;
- `email_unavailable` shows its message;
- Cancel calls email/cancel and restores the panel and focus;
- success shows the message and updates the header email;
- a network error or 5xx on start, confirm and name save shows "Something went wrong. Try again." and keeps what was typed;
- Users & Roles shows `accountName` in the row and in the role picker for a member with no contact.

## Task 8 — browser check

Brave through Playwriter against a stub API (the B2b stub pattern), at 1280 and 375 wide, in light and dark. Check:

- the menu and Profile Settings;
- saving the name;
- the email change with a fresh check (synthetic codes);
- sign out of all devices and the sign-in notice;
- the Users & Roles fallback;
- keyboard through the menu and both dialogs;
- axe.

Results go in `.superpowers/browser-check/results.md`. Nothing is committed unless a fix is needed, and a fix gets its own commit.

## Task 9 — documentation and roadmap (last commit)

- **ADR 0030:** the account name and the sign-in email change, with the project owner's O3 conditions and O4 (children do not hold admin accounts today; a future member-portal chunk that lets a minor sign in must revisit `users.name` under §1 rule 4); the operator refusal (D5) and the invitation close (D6).
- **architecture.md:** §11.1 (the account name, the email change, sign out of all devices); §12.1 if it lists identity columns; §12.4 retention for `email_changes`.
- **docs/roadmap.md:**
  - Profile Settings marked done.
  - Help & Support stays not started, with "split from B3; O1 decided: support requests in core".
  - Admin self-delete recorded as dropped (moves to the member account, O2).
  - The snapshot.
- **docs/work-split.md** (O1, agreed by the project owner 2026-12-09):
  - the B3 note;
  - a new lane B row "Help & Support (support requests)";
  - its paired lane A row "Support requests in the ops console".

## Security-relevant settings: pin and weakening

| #   | Setting                                     | Test that pins it                        | Weakening that must make it fail                                                          |
| --- | ------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1   | email_changes privileges                    | T1 privilege test                        | add `GRANT SELECT ON identity.email_changes TO app`                                       |
| 1b  | identity cannot delete                      | T1 privilege test                        | drop the `REVOKE DELETE` line                                                             |
| 2   | manifest classes                            | T1 manifest test                         | delete the `users.name` entry                                                             |
| 3   | one live change per user                    | T1 partial unique index (both cases)     | drop the `where consumed_at is null` clause (a full unique index)                         |
| 4   | name encrypted                              | T2 stored bytes                          | store `TextEncoder().encode(name)` unencrypted                                            |
| 5   | name validated on the server                | T2 validation                            | remove the code-point and control-character checks                                        |
| 6   | name update is self only                    | T2 two users                             | update without the `id =` predicate                                                       |
| 7   | end-all scoped to the user                  | T2 user B live                           | drop `user_id =`                                                                          |
| 8   | end-all leaves operator and enrolment       | T2 operator and enrolment live           | drop the `kind in (...)` filter                                                           |
| 9   | end-all includes this session               | T2 current refresh fails                 | add `and id <> current`                                                                   |
| 10  | end-all audit                               | T2 event count                           | skip the event insert                                                                     |
| 11  | end-all lock                                | T2 two-connection lock test              | remove `lockSecondFactor` from `endAllTenantSessions`                                     |
| 12  | code bound to user                          | T3 B cannot spend A's                    | drop `user_id =` from the confirm lookup                                                  |
| 13  | 5 tries                                     | T3 6th try with right code fails         | change both 5s to 10 (the `attempts < 5` predicate and the `attempts + 1 >= 5` spend)     |
| 14  | expiry                                      | T3 expired (injected clock)              | remove the `expires_at` predicate                                                         |
| 15  | single use                                  | T3 second confirm; confirm after refusal | remove `consumed_at is null`                                                              |
| 16  | new start spends the old code               | T3 old code fails                        | skip the spend in start                                                                   |
| 17  | no oracle at start                          | T3 identical start result                | return `email_unavailable` from start when taken                                          |
| 18  | taken refused cleanly at confirm            | T3 taken gives `email_unavailable`       | skip the other-user check and remove the `isUsersEmailConflict` catch (test sees a throw) |
| 19  | hourly limit                                | T3 4th start no mail                     | remove the count check                                                                    |
| 20  | provider refusal is no oracle               | T3 refusal returns `sent`                | rethrow the send error                                                                    |
| 21  | blind index swapped                         | T3 old address finds no user             | update `email` only                                                                       |
| 22  | other sessions end, this one kept           | T3 sessions                              | skip `endOtherSessions`                                                                   |
| 23  | email change audit                          | T3 event count                           | skip the event insert                                                                     |
| 24  | old address told                            | T3 notice                                | send the notice to the new address                                                        |
| 25  | old-address invitations cleared             | T3 row `email_bidx` null                 | skip `closeInvitationEmailsForAddress`                                                    |
| 26  | new address cleared                         | T3 `new_email` null                      | skip the clearing on spend                                                                |
| 27  | operators refused                           | T3 and T4 `operator_account`             | remove the operator-grant check                                                           |
| 28  | full session only                           | T4 `second_factor` 401                   | accept `second_factor` in the account routes                                              |
| 29  | host gate                                   | T4 foreign host 404                      | remove `foreignHost`                                                                      |
| 30  | fresh factor required                       | T4 `fresh_required`                      | skip the freshness read                                                                   |
| 31  | backup code and recovery not fresh          | T4 `recovery_session` (both)             | in `account-routes.ts`, skip the `recovery_session` branch and treat the session as fresh |
| 32  | fresh factor spent                          | T4 second start 403                      | skip `consumeFreshFactor`                                                                 |
| 33  | validation before spend                     | T4 bad address keeps the fresh factor    | consume the factor before parsing                                                         |
| 34  | strict bodies                               | T4 extra `userId` 400                    | `.passthrough()` on the schema                                                            |
| 35  | no-store                                    | T4 headers                               | drop the header on error answers                                                          |
| 36  | logs carry no personal data                 | T4 log spy                               | log the new email                                                                         |
| 37  | fallback respects withheld and minor rows   | T5 output `null` and the spy's id set    | pass every listed id to `readUserProfiles` / drop the explicit null in the minor branch   |
| 38  | fallback is tenant-scoped                   | T5 two organisations                     | read profiles for ids from both organisations                                             |
| 39  | contact name wins                           | T5 linked adult contact                  | prefer the account name                                                                   |
| 40  | operators never read the account name       | T5 scan test                             | import `readUserProfiles` in an ops route                                                 |
| 41  | sign out everywhere clears local tokens     | T6 admin test                            | skip the token clear                                                                      |
| 42  | failed end-all keeps the session honest     | T6 5xx test                              | navigate to sign-in on any answer                                                         |
| 43  | email-change lock                           | T3 two-connection test                   | remove `lockSecondFactor` from `confirmEmailChange`                                       |
| 44  | conflict race keeps the code spent          | T3 race path                             | catch the conflict without a savepoint                                                    |
| 45  | expired new address swept                   | T3 expiry clearing                       | drop the sweep call from `startEmailOtp`                                                  |
| 46  | fresh factor spent in the start transaction | T3 and T4                                | spend it after commit, in a separate call                                                 |
| 47  | operator grant re-checked at confirm        | T3 grant between start and confirm       | drop the check from confirm                                                               |
| 48  | same address is a no-op                     | T3 `unchanged`                           | remove the same-address branch                                                            |
| 49  | notice never carries the new address        | T3 notice body                           | add the new address to the notice                                                         |
| 50  | AAD labels                                  | T3 decrypt with the wrong label fails    | use `identity.users.email` as the label for `name`                                        |
| 51  | grants and links unchanged                  | T3 grant and link                        | close the user's grants on change                                                         |
| 52  | fixed error codes                           | T4 table-driven                          | return `error.message` on one path                                                        |
| 53  | name never logged                           | T4 log spy (profile/update)              | log the name on update                                                                    |
| 54  | old-address invitation refused              | T3 second account accept refused         | skip `closeInvitationEmailsForAddress`                                                    |

The implementer runs each weakening once, records the failing test, restores the source, and never commits a weakened tree. Each task's report includes `git diff --stat` and the tee'd logs.

## Reviews

- **Drafting:** the reviewer agent drafted the spec and plan on Claude Opus 5.5.
- **Implementation:** Antigravity (Gemini 4 Hydrogen High); Claude Sonnet 5.5 when Antigravity is out of quota.
- **Spec and plan check:** one independent check on Claude Haiku 5.5 (r1 NOT READY, applied in rev 2) and one re-check on Haiku 5.5 (r2 NOT READY, 4 High 8 Medium 6 Low, all applied in rev 3 by the reviewer agent). The gate is closed; no third round.
- **Pull request:** the second fresh-context review (sensitive: authentication), on Haiku 5.5, started when the pull request opens.

All configurations go in the pull request body.

## Owner decisions

O1, O2 and O3 were answered by the project owner on 2026-12-09 (see the spec). O4 was answered (a) the same day (amendment A1).
