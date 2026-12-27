# Plan: Set-up code for resets and invitees

Spec: docs/specs/2026-12-26-setup-code-resets-invitees.md
Status: approved (2026-12-26, Adnan Bin Hossen)

Eleven tasks, one commit each, test first. Paths: ID = `modules/core/identity`, AC = `modules/core/access`, API = `apps/api/src`, ADM = `apps/admin/src`, OPS = `apps/ops/src`, C = `packages/contracts/src`, PROOF = `tooling/proof/journeys`.

The first commit on the branch is the approved spec and plan. The admin screens catch up with the changed routes in Task 8, so between Tasks 3 and 8 the gate is green (the admin tests use their own answers) but the screens do not work. Nothing ships in between.

Migration wave: one expand migration (Task 1). Nothing is contracted.

Every task: rebuild the changed packages before integration tests and before each pin weakening, because `apps/api` imports them from `dist`. Then `pnpm gate` (known Windows-only failures named in the report) and the affected integration suites against the Docker test database, logs tee'd to `.superpowers/sdd/logs/`. Only one run at a time uses that database. No fixed date against the real clock, no race test that relies on sleeping.

## Rollback and recovery

Revert the merge. The two columns stay and old code ignores them. Accepting then needs only the emailed link, as today. People already marked stay gated, because that code shipped with ADR 0024. No recovery migration is needed.

## Task 1: migration, schema and manifest

Files: `packages/db/drizzle/0068_invitation_codes.sql` (next free number at the time; renumber as `docs/work-split.md` says if taken), its snapshot and journal entry; `ID/db/schema.ts`; `ID/module.manifest.ts`; `ID/domain/manifest.test.ts`; a new migration integration test in `packages/db/test`.

- `identity.invitation_emails`: `code_hash bytea` null; `code_failed_attempts smallint not null default 0`.
- Checks: `code_hash` is null or 32 bytes; attempts 0 to 5; **`code_hash` is null or attempts are under 5**, so the database itself refuses a live code after the fifth try.
- Both columns `internal` in `dataClasses`.

Test first: an insert in the old shape still works and gets 0 tries and no code; each check refuses its bad value; the `app` and `platform` roles still cannot read the table; the manifest test lists both columns.

Rule: §1 rule 2 (identity tables have no `org_id`); expand only.

## Task 2: the invitation code in identity

Files: `ID/infrastructure/invitation-email.ts` and both its test files; `ID/public/index.ts`; `API/invitation-addresses.ts` (adapts, no behaviour change yet).

- `createInvitationEmail` makes a code with `generateSetupCode`, stores its HMAC under the label `identity.invitation_code`, and returns the plain code once.
- `refreshInvitationEmail` stores a new code, sets the tries back to 0 and returns the new code, or null when the row is not live.
- New `proveInvitationCode({ invitationId, userId, code })` answers `ok`, `wrong_address` or `code_invalid`. Keys are unwrapped before the transaction. One transaction with the row locked: address first (a mismatch writes nothing), then the code, compared in constant time on the HMAC. A wrong code adds one try, and the fifth erases the code.
- `code_hash` is erased in `closeInvitationEmail`, `closeInvitationEmailsForAddress`, the sweep's erase, and the clean-up inside create.

Test first: right code `ok`, twice (it is not used up); lower case, spaces and hyphens accepted; wrong code adds a try; the fifth erases the code and the right code is then refused; the wrong address answers `wrong_address` and adds no try; expired, closed and code-less rows answer `code_invalid`, including a closed row that still holds a code, which is what an old task leaves behind during a rollout (the test writes that row directly); refresh replaces the code and resets the tries; each of the four erasers leaves `code_hash` null; two concurrent wrong tries count as two; the stored bytes are not the code; an invitation code does not work as a set-up code, or the reverse, for the same characters (the test copies the stored bytes from one table to the other and enters the code).

Rule: §1 rule 8; no key unwrap while a lock is held.

## Amendment A1 (2026-12-26, after the review of Tasks 1 and 2)

One fix commit before Task 3. Files: `ID/infrastructure/invitation-email.ts` and its integration test; `ID/infrastructure/identity.integration.test.ts`; `packages/db/test/invitation-codes-migration.integration.test.ts`.

- Two wrong tries at once, starting from four: both answer `code_invalid`, the tries are 5 and the code is gone. This is what the row lock is for (pin 40).
- `app` and `platform` hold no right on any column of `identity.invitation_emails`, checked column by column, because a table-level check does not see a column grant (pin 41).
- The sweep also erases a code whose address is already gone, which is what an old task leaves behind during a rollout (pin 42).

Recorded from Tasks 1 and 2: migration `0068` also grants the `identity` role `UPDATE` on the two new columns, because that role may update named columns only. `ID/infrastructure/identity.integration.test.ts` and `API/invitation-routes.test.ts` changed with it.

## Task 3: create and resend show the code

Files: `AC/domain/invitation-addresses.ts`, `AC/infrastructure/invitations.ts`, `AC/infrastructure/testing.ts`, `AC/public/index.ts` and their tests; `API/invitation-addresses.ts`, `API/invitation-routes.ts` and its two test files; `API/mail/ses-invitation-mail.ts` and test; `C/access.ts` and test.

- Port: `create` answers `{ ok: true, code }`; `refresh` answers the code or null.
- Create answers `201 { invitationId, code }`, the code in four groups of four. Resend answers `200 { code }`. Both only after the email was sent. Every answer of both routes has `no-store`.
- One rule function in `AC`, used by resend and by the list's `canResend`: `access.users.manage`; for a role, `access.roles.manage` and `roleGrantAllowed` with the role's current permissions; for a contact link, `people.view`. A refusal writes the usual denial row and answers an empty `403`.
- The invitation email gains the spec's two sentences.

Test first:

- **R1:** inviting a new address, an address with no factor, one with a confirmed factor, and one that only uses the app gives the same status, the same keys and a code of the same shape.
- A custom role with `access.users.manage` only: resending a `community_admin` invitation is `403`, no email is sent, and the earlier link and code still work; `canResend` is false for that row and true for one it could create.
- A custom role with both `access.users.manage` and `access.roles.manage`: resending a `community_admin` invitation is still `403`, because the role rule refuses it.
- The same for an invitation that links a contact, without `people.view`.
- `no-store` is on every answer of both routes, refusals included.
- Resend changes the code; the old one is refused and the new one works.
- An email failure on create and on resend gives `503`, no code, and an erased row.
- Two organisations: a resend of the other organisation's invitation answers as an unknown id, and its code still works.
- An operator's admin session is refused on both routes.
- The email never contains the code.

Rule: §1 rules 5 and 8; never trust an id pair from the request.

## Task 4: accepting needs the code

Files: `AC/infrastructure/invitations.ts` and `invitation-accept.integration.test.ts`; `AC/domain/invitation-addresses.ts` and `AC/infrastructure/testing.ts` (the port and its in-memory fake); `AC/domain/error.ts`; `API/invitation-addresses.ts`, `API/invitation-routes.ts` and tests; `C/access.ts` (`acceptInvitationBody` gains `code`, `ACCESS_ERROR_CODES` gains `invitation_code_invalid`) and test; every other test that accepts an invitation.

- `matches` leaves the port and `prove` takes its place, called where `matches` is today: after the link, status and expiry checks, before the organisation lock.
- `code_invalid` answers `403 { error: "invitation_code_invalid" }`. The tenant transaction rolls back and the try stays counted.

Test first:

- Right link and right code: joined, with the role and the contact link.
- **O1, both needed:** a `second_factor` session with the right code is `401`; a full staff session with no `code` is `400`; with a wrong one `403`. None writes a membership.
- An account that had a factor before it was invited is refused without the code, and joins with it.
- Five wrong tries, then the right code: refused. After a resend, the new one works.
- A wrong try is still counted after the tenant transaction rolled back.
- A wrong address, a bad link, a suspended community and a billing read-only one use up no try.
- An invitation with no code is refused with the same answer as a wrong code.
- A forced failure of the last step: no membership and no role, and trying again answers `invitation_code_invalid`, because the address and code are already erased. Revoking and inviting again works (the spec's known gap).
- A code from another invitation, in the same community and in another organisation, is refused.
- An operator's admin session is refused.

Rule: §1 rule 2; one answer for wrong, erased and missing codes.

## Amendment A2 (2026-12-26, after the review of Tasks 3 and 4)

One commit before Task 5, tests and dead code only. Files: `API/invitations.integration.test.ts`; `ID/infrastructure/invitation-email.ts` and the identity tests that use `invitationAddressMatches`.

- A link with a real invitation id and a wrong secret answers `404 invitation_invalid` and uses up no try (pin 43). So do an expired and a revoked invitation, and a session that still owes its second factor uses up none either.
- The invitation list of one organisation holds no row of another.
- The "no leaks" test makes its own address, token and code, so it means something when it runs alone.
- `invitationAddressMatches` has no caller left outside tests. It goes, and its cases are asked of `proveInvitationCode` instead.

## Amendment A3 (2026-12-26, after the review of Tasks 5 to 7)

Words only, no source change.

- Pin 43: the route compares the link's secret, and `acceptInvitation` compares it again. Moving the code before the second one is caught by the module test "pin 54: accept with right invitation id and wrong secret ..." and not by the HTTP test, which the route's own check still satisfies.
- D12 also covers a role given in Users & Roles: an older task has no app-only rule.
- Task 9 also resets one person twice, by two different admins: only the second code works, and the person is marked once.

## Amendment A4 (2026-12-26, after the full test run)

One test commit before Task 9. File: `API/compat/auth-routes.integration.test.ts`. Its test "answers 403 with Laravel's staff text for a community admin, and deletes nothing" gave an app-only member a role directly, which Task 7 now refuses. The person gets the role by an invitation and its code instead. What the test protects does not change.

## Task 5: the product reset marks and gives a code

Files: `ID/infrastructure/second-factor-reset.ts` and its integration test; `ID/public/index.ts`; `API/access-routes.ts`; `API/second-factor-reset-routes.integration.test.ts` and `second-factor-reset-barriers.integration.test.ts`; `API/setup-code-route-scan.test.ts`; `API/mail/ses-second-factor-notice.ts` and test; `C/access.ts` and test.

- `runAdminResetB`, after the fresh check is spent and `support_required` is decided: refuse with `support_required` if a leftover passkey exists (user-verified, `for_member = false`, `rp_id` not null and not the admin's); then clear the factors, mark, write the code, and append `reset_by_admin` and `setup_code_issued`. One transaction, the same locks in the same order.
- The route answers `200 { code }`, writes `recordAdminReset` and `recordSetupCodeIssued`, and on any later failure deletes the code row by its issue time and answers `500`, as the issue route does.
- The scan (pin 42) gains `runAdminResetB` as a caller of the mark.

Test first:

- After a reset the person signs in with an email code, is told a code is needed, and app and passkey set-up (start and finish) answer `403` and write nothing. The code from the answer opens it.
- A session the person had open before the reset can set up nothing.
- A forced failure of the tenant audit: `500`, no code in the body, the mark stands, no live code row, and **Issue set-up code** then works.
- A leftover staff passkey elsewhere: `409 support_required`; factors, sessions, backup codes and mark unchanged; the caller's fresh check is spent.
- The failed-audit case still sends the person the reset email (this changes an existing test that expects none).
- The screen's text for `409 support_required` does not say or imply another organisation.
- A forced failure of the code's insert: `500`, and factors, sessions and mark are as before.
- `no-store` is on every answer, refusals included.
- An app passkey does not count as a leftover, and the person's app session still works.
- Resetting a person who is already waiting replaces the code, and the old one is refused.
- Every existing test of who may reset, and in what order, still passes; those that expect `204` now expect `200` with a code.

Rule: §1 rules 4 and 8; ADR 0023 lock order.

## Task 6: the support reset always marks and gives a code

Files: `ID/infrastructure/second-factor-reset.ts` and test; `API/ops-routes.ts`; `API/ops-second-factor-reset.integration.test.ts` and `ops-second-factor-reset-failures.integration.test.ts`; `API/setup-code-route-scan.test.ts` (the `markForSetupCode` rule goes); `C/ops.ts` and test; `OPS/second-factor-reset.tsx`, `OPS/messages.ts` and tests; `API/mail/ses-second-factor-notice.ts` and test.

- `markForSetupCode` leaves the contract, the route, S3 and the screen.
- S1 refuses a leftover passkey before the operator event is written: `409 { error: "other_passkey_remains" }`.
- S3 marks, writes the code and appends `reset_by_support` and `setup_code_issued_by_support`, both with S1's operator event. It has no second check of its own: a refused mark (ADR 0024 point 15's check) rolls S3 back in full instead of committing: factors, sessions and mark are as before.
- The route answers `200 { code }` with `no-store`. The screen shows the code once.

Test first:

- A reset marks with no option in the body, and a body that still carries `markForSetupCode` is `400`.
- The code opens set-up once. Without it, set-up is refused.
- A leftover passkey: `409`, no operator event, `community_admin` grants and factors unchanged.
- A leftover that appears between S1 and S3 (inserted by the test at S2): S3 writes nothing and no code is shown. The grants S2 removed stay removed.
- S3 fails: `500`, no code, factors kept, and running it again succeeds with a code.
- The runbook's two reconciliation queries return the same rows as before for a finished reset, one that stopped at S2 and one that stopped at S3.
- No answer or log line carries the code (other than the one answer), the address or the ticket.

Rule: ADR 0023 points 8 and 9; ADR 0024 point 15's check stays.

## Task 7: a role for an app-only member goes through an invitation

Files: `AC/infrastructure/grants.ts` (`grantRole` and `grantCustomRole` only, not the shared writers that accepting uses), `AC/infrastructure/member-status.ts` or `member-app.ts` (one shared app-only rule), their tests and `invitation-accept.integration.test.ts`; `API/invitations.integration.test.ts` and `API/access-routes.test.ts` (the grant route); `API/access-routes.ts` (`appOnly` on the users list) and tests; `C/access.ts` and test; the tests that grant a role straight to an app member today (`member-enrolment.integration.test.ts`, `app-member-block-routes.integration.test.ts`).

- App-only: membership source `mobile_app` and no role in the organisation. The grant then answers through `denyNotMember`, exactly as for a stranger. The check runs under the organisation lock `grantRole` already takes, so it cannot race with an acceptance.
- `insertMembership` keeps an existing row (`on conflict do nothing`). No source change is expected in `acceptInvitation`; the tests below prove it. If one fails, stop and report.

Test first:

- A built-in role, `community_admin` and a custom role for an app-only member: `422 user_not_member`, no grant row, the same bytes as for an unknown id.
- The same refusal through the HTTP route `POST /v1/access/grants`, for a built-in and a custom role, by an organisation owner.
- **Accepting with an existing membership.** For an app-only member with a linked contact: one membership row before and after, `source` still `mobile_app`, `status` unchanged, the role granted, the same contact linked, and the invitation closed. The same for a `provision` and a `backfill` member, and for one who already holds the role (no second grant).
- An app-only member linked to one contact accepts an invitation that names another: `409 invitation_void`, and membership, link and roles are unchanged.
- After a contact-only invitation, and after their last role is revoked, a direct grant is refused again.
- A blocked app-only member accepts: still `deactivated`, the role is recorded, and staff routes refuse them until reactivation.
- An app-only member in community 1 accepts an invitation to community 2 of the same organisation: one membership row, a role in community 2 only.
- A person with an app membership who already holds a role can be given another.
- Someone app-only in organisation X who has a role in organisation Y is still app-only in X.
- Linking a contact to an app-only member still works.
- `appOnly` is right for each kind of member, and is false on the row of a user linked to a child for anyone but a Community Admin.

Rule: §1 rule 2; the project owner's rule of 2026-11-14.

## Task 8: the admin screens

Files: `ADM/users-roles.tsx`, `ADM/invitations.tsx`, `ADM/accept-invitation.tsx`, `ADM/api.ts` and their tests (`users-list.test.tsx`, `users-roles.test.tsx`, `invitations.test.tsx`, `accept-invitation.test.tsx`); a small shared dialog file if the code dialog is needed by two screens.

- Reset: the confirmation's new sentence, then the code dialog, then "Awaiting set-up code" on the row.
- Invite and resend: the code dialog; **Resend** only when `canResend`.
- Role form: app-only members are left out, with the spec's line.
- Accept: the "Invitation code" field and the spec's messages. A wrong code keeps the link and the typed text; an empty field sends nothing.
- A code lives in the dialog's state only. Closing the dialog, switching community or signing out drops it.

Test first: each message; a code is gone from the page after closing, switching community and signing out; a late answer for another community shows no code; the code never reaches the address bar, `localStorage` or `sessionStorage`; an answer with no code shows the failure text and not an empty dialog; focus moves into the dialog and back; the field error is linked and announced; axe is clean.

Rule: WCAG 2.2 AA; no control that only 403s.

## Task 9: the paths together

Files: new `API/setup-code-resets-invitees.integration.test.ts`. No source change is expected; a failure is reported, not patched here.

- **R2:** a person with a pending `community_admin` invitation is reset. Someone with the inbox only (email codes and the link) tries every route: sign in, app set-up, passkey set-up, accept. All are refused, no grant is written, and no child's field can be opened. With the set-up code alone they can sign in but not accept. With both codes they join. Run once for a product reset and once for a support reset.
- **Early claim:** an address signs in and sets up a factor before it is invited. With the link and that factor, but no invitation code, accepting is refused.
- **Two organisations:** a person waiting for a set-up code in organisation Y is invited by organisation X. Y's code still works, X's invitation code does not open Y's set-up, and no session of the person ended.
- **Two resets:** two admins reset the same person, one after the other. Only the second code works.
- **First owner:** a person who only uses the app is named first owner of a new organisation. They are marked, and cannot set up a factor without the set-up code.
- **No leaks:** over all of the above, no log line, audit row, identity event, operator event or email contains a code.

Rule: §1 rules 2, 4, 5 and 8.

## Task 10: the staging proof harness

Files: `PROOF/lib/invite.ts`, `PROOF/lib/invitee.ts`, any journey that resets or accepts, their tests, and `tooling/proof/src` where secrets are held and masked. Starts after PR #183 is on `main` and merged into this branch; if #183 is still open when Task 9 is done, tell the chunk owner.

- The owner's journey reads the invitation code from the dialog into the run's secret store. The invitee's journey types it. It is masked in screenshots and never printed.
- `pnpm proof rehearse` passes against the local stack.

Test first: the store refuses to print the code; the invitee journey fails with a clear message when there is none.

Rule: §1 rule 8. No staging run.

## Amendment A5 (2026-12-26, after the review of Task 8 and the documents)

Two commits after Task 10. Files: `docs/runbooks/ops-second-factor-reset.md`; `ADM/invitations.tsx`, `ADM/users-roles.tsx` and their tests.

- The reset runbook says what a stopped reset leaves behind: the `community_admin` roles stay removed, a later reset does not give them back, and a person grants them again.
- While an invitation is being sent or resent, its button says "Sending…" and the other send buttons are inactive (pin 44).
- When a reset, an invitation or a resend succeeded but its answer holds no code, the message says that it succeeded and how to get a new code (pin 45). This replaces the failure text of Task 8.

## Amendment A6 (2026-12-26, after the review of Tasks 9 and 10)

Two commits after amendment A5. Files: `apps/api/src/setup-code-resets-invitees.integration.test.ts`; in `tooling/proof`: `src/state.ts`, `src/secrets.ts`, `src/totp.ts`, `journeys/lib/invitee.ts` and their tests.

- The leak search of Task 9 reads a printed error, and is proven for every place it searches (pins 46 and 47). The inbox-only session also tries the other routes that take a session.
- The proof keeps an invitation's link and code until the invitation is accepted, so a run that stops between the set-up and the acceptance can be resumed (pin 49).
- The proof never types the same authenticator code twice (pin 48). This fault is on main already. It is the likely cause of one refused check in the first rehearsal.

## Amendment A7 (2026-12-27, main moved; after the browser check and the check of A5)

Four commits after amendment A6.

- Merge main. It took migration 0066 and ADR 0049 for the staff session length, so this chunk's migration becomes 0067 and its ADR becomes 0050 (`docs/work-split.md`). Main then took 0067 as well (event pictures), so the migration is 0068.
- `ADM/users-roles.tsx`: the message for a reset with no code is also true for an API that resets without a mark (pin 45 again).
- `ADM/invitations.tsx`: a test submits the form while an invitation is pending (pin 52); a successful resend clears the message of an earlier missing code (pin 53).
- Documents only (project owner, 2026-12-27): the reset runbook says how a passkey on another site is cleared, by the project owner running "Revoke an operator", and `ops-operator.md` links back.

## Amendment A8 (2026-12-27, after the re-check of A6)

Two commits after amendment A7. Tests and the proof harness only.

- A test in the identity module sends a full session with a right code to the second sign-in step and expects a refusal (pin 54). The check it protects is on main already.
- The leak search is proven by its planted rows, not only by its list of names (pin 55).
- The proof waits for the answer when it accepts an invitation. A run that stopped right after the acceptance can be resumed (pin 56).

## Task 11: browser check and documents

- Browser check in the open Brave, on synthetic data, at 1280px and 375px, light and dark: reset and code, sign in with it, invite and code, accept with a wrong code and then the right one, resend, and the ops reset screen.
- `docs/adr/0050-set-up-codes-for-resets-and-invitees.md` (next free number): O1 to O4 and the leftover-passkey rule as the project owner answered them, D1 to D12, the rejected mark and why. It says plainly that both resets now refuse on a leftover passkey, where ADR 0024 point 15 commits without a mark.
- Status notes on ADR 0022 point 7, ADR 0023 points 3, 8 and 10, ADR 0024 points 14, 15 and O3. `architecture.md` §11.1, §11.4 and the §12.1 table. `docs/ops-console.md`. `docs/runbooks/ops-second-factor-reset.md`: no checkbox, the code in the reset's answer, a row and a step for `409 other_passkey_remains`, and the pending-invitation step kept as an extra precaution. `docs/runbooks/apply-staging-au.md`: the apply-order rule gains resets and invitations (D12). Past proof records stay as they are.
- `docs/roadmap.md` and `docs/work-split.md` (B4 done; an open item for an invitation whose last step fails), last. The proof that will cover this chunk is named.

## Security-relevant settings: pins

Each row: the implementer makes the source change once, sees the named test fail, restores the source, and reports the failure. The weakened tree is never committed. The reviewer repeats each one.

| #   | Setting                                                                                           | Source change that must fail                                   | Test (task)                                        |
| --- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------- |
| 1   | A live code cannot exist after five tries                                                         | Drop the combined check from the migration                     | T1                                                 |
| 2   | Only an HMAC is stored                                                                            | Store the normalised code's bytes                              | T2                                                 |
| 3   | The code has its own HMAC label                                                                   | Use `identity.setup_code`                                      | T2                                                 |
| 4   | A wrong code counts                                                                               | Remove the increment                                           | T2                                                 |
| 5   | The fifth wrong try erases the code                                                               | Compare with 6                                                 | T2                                                 |
| 6   | The address is checked before the code                                                            | Check the code first                                           | T2                                                 |
| 7   | A closed or expired row is refused                                                                | Drop the `closed_at` test, then the `expires_at` test          | T2                                                 |
| 8   | Closing an invitation erases its code                                                             | Leave `code_hash` out of each of the four erasers, one by one  | T2                                                 |
| 9   | Refresh resets the tries and replaces the code                                                    | Keep the old hash, then keep the old count                     | T2                                                 |
| 10  | The answer does not depend on the account (R1)                                                    | Leave the code out when the address has a factor               | T3                                                 |
| 11  | Resend needs `access.roles.manage` for a role                                                     | Remove that part of the rule                                   | T3                                                 |
| 12  | Resend applies the role rule                                                                      | Return true from the `roleGrantAllowed` step                   | T3, the custom role with both permissions          |
| 13  | Resend needs `people.view` for a contact                                                          | Remove that part of the rule                                   | T3                                                 |
| 14  | `canResend` uses the same rule                                                                    | Return true for every row                                      | T3                                                 |
| 15  | No code when the email failed                                                                     | Answer before the send                                         | T3                                                 |
| 16  | `no-store` on create and resend                                                                   | Remove it from each                                            | T3, the `no-store` test                            |
| 17  | The email never carries the code                                                                  | Add it to the text                                             | T3                                                 |
| 18  | Accept needs the code                                                                             | Treat `code_invalid` as `ok`                                   | T4                                                 |
| 19  | Accept needs a full staff session                                                                 | Let the route take a `second_factor` session                   | T4                                                 |
| 20  | A wrong try survives the rollback                                                                 | Count it only when the tenant transaction commits              | T4                                                 |
| 21  | An invitation with no code is refused                                                             | Treat a null hash as `ok`                                      | T4                                                 |
| 22  | A reset marks the person                                                                          | Remove the mark from `runAdminResetB`                          | T5                                                 |
| 23  | Mark, code and factor removal are one transaction                                                 | Write the code in a second transaction                         | T5, the forced insert failure                      |
| 24  | A leftover passkey stops a product reset                                                          | Remove the check                                               | T5                                                 |
| 25  | A failed audit gives no code and leaves none live                                                 | Remove the compensation                                        | T5                                                 |
| 26  | `no-store` on the reset answer                                                                    | Remove it                                                      | T5, the `no-store` test                            |
| 27  | The support reset always marks                                                                    | Make the mark conditional again                                | T6                                                 |
| 28  | A leftover passkey stops S1 before anything is written                                            | Move the check after the operator event                        | T6                                                 |
| 29  | A refused mark rolls S3 back                                                                      | Commit on a refused mark, as `reset_mark_skipped` does today   | T6, the passkey inserted at S2                     |
| 30  | Operators' admin sessions are refused                                                             | Opt create, resend, accept and reset in to `support`, one each | T3, T4, T5                                         |
| 31  | The code is dropped when the dialog closes                                                        | Keep it in state                                               | T8                                                 |
| 32  | A code is not shown for another community                                                         | Remove the community guard                                     | T8                                                 |
| 33  | Nothing logs a code                                                                               | Log it in each route                                           | T9                                                 |
| 34  | An app-only member cannot be granted a role                                                       | Remove the check from `grantRole`, then from the custom path   | T7                                                 |
| 35  | App-only means both: joined by the app, and no role                                               | Drop the role part, then the source part                       | T7                                                 |
| 36  | The product's leftover check runs before any delete                                               | Run it after the factors are deleted and let it commit         | T5                                                 |
| 37  | The person is emailed when the audit fails                                                        | Send the notice only after the tenant commit                   | T5                                                 |
| 38  | Accepting never reactivates a blocked member                                                      | Add an update of `status` to `active` to `acceptInvitation`    | T7                                                 |
| 39  | The grant route itself refuses, not only the form                                                 | Remove the check and keep the form's filter                    | T7                                                 |
| 40  | Two wrong tries at once are taken in turn                                                         | Remove `for update of ie`                                      | A1                                                 |
| 41  | Only `identity` can reach the table, by column too                                                | Add a column `UPDATE` grant to `app` in the migration          | A1                                                 |
| 42  | The sweep erases a code left behind                                                               | Drop the `code_hash` part of the sweep's filter                | A1                                                 |
| 43  | A wrong secret uses up no try                                                                     | Ask for the code first in `acceptInvitation`                   | Module test "pin 54: accept with ... wrong secret" |
| 44  | A pending send is shown and is the only one                                                       | Drop the pending state from create, then from resend           | A5                                                 |
| 45  | A missing code is not reported as a failure                                                       | Show the old failure text, one for each of the three           | A5                                                 |
| 46  | A code inside a printed error is found                                                            | Print an error that holds the code                             | A6                                                 |
| 47  | The leak search covers every place it names                                                       | Leave out one place at a time                                  | A6                                                 |
| 48  | An authenticator code is never used twice                                                         | Wait once instead of until the step has advanced               | A6                                                 |
| 49  | The proof keeps an invitation until it is accepted                                                | Drop it when the secret exists, then never drop it             | A6                                                 |
| 50  | The proof registers the code before it goes on                                                    | Register it after the click on Done                            | A6                                                 |
| 51  | An invitation does not disturb the set-up code                                                    | Erase the set-up code when an invitation is made               | A6                                                 |
| 52  | A second invitation is not sent while one is pending                                              | Remove the guard in `submitInvite`                             | A7                                                 |
| 53  | A resend clears the message of a missing code                                                     | Leave the message                                              | A7                                                 |
| 54  | A full session is refused at the second sign-in step                                              | Remove the kind check in `verifySecondStep`                    | A8                                                 |
| 55  | Each planted code is found where it was planted                                                   | Let one source of the search return a fixed text               | A8                                                 |
| 56  | A run that stopped after the acceptance resumes                                                   | Fail on a 404 on resume, then accept one the first time        | A8                                                 |
| 57  | Every answer of accept carries `no-store`                                                         | Return the accept answer without `noStore`                     | A9                                                 |
| 58  | A member who came by a contact-only invitation can be given a role directly, an app member cannot | Drop the `mobile_app` condition from `readAppOnlyMembers`      | A9                                                 |

## Hard rules for implementers

- One commit per task, only the files the task names, test first. Never push. No report or scratch file in a commit.
- Stop and report, do not improvise, when: the plan is wrong; a migration, Dockerfile, workflow, Terraform or dependency change is needed that the plan does not name; or the same step fails twice.
- Never weaken a test, lint rule, check or RLS policy to get green.
- Never print, log or commit an address, code, token, host, connection string or id. Synthetic data only.
- Every test claim comes with its tee'd log.

## Amendment A9 (2026-12-27, after the second review of the pull request)

Two commits after this amendment.

- Every answer of `POST /v1/invitations/accept` carries `Cache-Control: no-store`, as the spec's rule says for every refusal of these routes. The answers carry no code, so nothing leaked (pin 57).
- The words about app-only people are made exact. The rule in the code is D11's first line and does not change: a membership with source `mobile_app` and no role in the organisation. A person whose membership came from an invitation accepted it with a full staff session, so they hold a second factor, and a role can be given to them directly (pin 58).
- Not changed: migration 0068 adds its CHECK constraints without `NOT VALID` (small table, new columns, no production database); the log event's name after a failed clean-up (`setup_code_audit_failed`).
