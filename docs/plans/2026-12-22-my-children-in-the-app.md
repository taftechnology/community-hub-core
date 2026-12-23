# Plan: My children in the app

Spec: docs/specs/2026-12-22-my-children-in-the-app.md
Status: approved (2026-12-22, Abdus Salam)
Branch: feat/2026-12-22-my-children-in-the-app

Sensitive chunk (children's data, authentication): full plan, independent check at each gate, and a second fresh review when the pull request opens (AGENTS §2).

Migration wave: one expand-only migration, `0060_member_passkeys`. Lane B's open branch also holds an unmerged migration; whichever lands second renumbers (docs/work-split.md).

## Task 1: app passkeys, kept apart from staff passkeys

**Files:** `packages/db/drizzle/0060_member_passkeys.sql` with its journal and snapshot; `modules/core/identity/db/schema.ts`; `modules/core/identity/module.manifest.ts` (`passkey_credentials.for_member`, internal); `modules/core/identity/infrastructure/second-factor.ts`, `email-otp.ts` and `setup-code.ts` (the three reads that name no domain gain `for_member = false`); a new static test beside them.

**Tests first:**

- DB: a `for_member` row that is not user-verified, or has no `rp_id`, is refused; `member_passkey_reset` without an actor is refused, `member_passkey_added` with one is refused.
- A staff account with only an app passkey: is still asked to set up a second factor after its email code, with and without an admin origin; is still "awaiting set-up code" when marked.
- Static: every SQL text naming `identity.passkey_credentials` in a select, update or delete filters on `rp_id` or `for_member`, or its file is on an allow list with a reason (`close-account.ts` deletes all of them on purpose; the update by row id in `passkey.ts`). A fixture without either filter fails.

**Must not break:** every existing staff, operator and invitation sign-in test, unchanged. The recovery note is in the migration.

## Task 2: set up, confirm and reset in the identity module

**Files:** `modules/core/identity/infrastructure/passkey.ts` (optional `origins`, `forMember` on store and lookup; today's behaviour when they are absent); new `modules/core/identity/infrastructure/member-passkey.ts`; `modules/core/identity/domain/member-account-mail.ts` (two notices) and its SES sender in `apps/api/src/mail/`; `modules/core/identity/public/index.ts`.

`member-passkey.ts` holds: `memberStepState`, `beginMemberPasskeySetUp`, `finishMemberPasskeySetUp`, `beginMemberPasskeyConfirm`, `finishMemberPasskeyConfirm`, `isMemberStepOpen` and `resetMemberPasskeys`. Each takes the member token and the community, and reads only `kind = 'member'` sessions that are live and bound to that community.

Every write that changes an account's app passkeys takes the existing `lockSecondFactor` lock for the user first, and checks the rule (no passkey yet and signed in within 10 minutes, or the step open; at most five) again under it. Set-up and confirm set `fresh_factor_at` on that one session row, in the transaction that uses up the challenge.

The shared code is lenient unless told otherwise, so every member call passes `acceptLegacy: false`, `userVerification: "required"` when it begins, `requireUvFlag: true` when it finishes, and `forMember: true` on store and lookup.

**Tests first (real database, a software authenticator in the test):**

- Set-up: right within 10 minutes; at 10 minutes and 1 second `sign_in_again`; with a passkey already there, refused unless the step is open; the sixth `too_many_passkeys`; two first set-ups at once store one.
- Confirm: opens this session for 5 minutes and no other session of the account; closed at 5 minutes and 1 second; `not_set_up` with none.
- Refused, all `not_confirmed`: no user verification; a wrong origin (`https://<slug>.<apex>`, `https://<admin host>`, an unlisted Android hash); a wrong domain; a used, expired or other account's challenge; another account's passkey; a staff passkey; a user-verified passkey of the same account with a null `rp_id`.
- The challenge row a member call stores says `required`, for set-up and for confirm.
- Accepted: `https://<apex>`, and `android:apk-key-hash:<base64url of the fingerprint's bytes, no padding>` for each listed certificate.
- The other direction: an app passkey is refused by staff sign-in, the staff second step, the staff fresh check, the operator sign-in and the operator fresh check. A member session with its step open is refused by `consumeFreshFactor` and `readSessionFreshness`.
- Reset: deletes only `for_member` rows, ends the account's member sessions in that organisation only, writes `member_passkey_reset` with the actor, leaves staff passkeys, authenticator, backup codes and sessions.
- Closing an account deletes its app passkeys.
- The notice goes to the account's address after commit; a send failure is logged by kind and undoes nothing. The two email texts are the spec's, exactly.

**Must not break:** the challenge rules and the signature-count rule of the shared code.

## Task 3: a guardian's children in the people module

**Files:** new `modules/core/people/infrastructure/guardian-children.ts` (`listOwnChildrenIn`, `removeOwnChildIn`); `modules/core/people/public/index.ts`; with `defineAuditAction` and `defineAuditPurpose` for `people.minor.guardian_viewed`, and `defineAuditPurpose` for `people.minor.guardian_removed`; `minor-column-readers.test.ts` (one allow-list entry with its reason); `minor-field-imports.test.ts` (pin 41 stays as it is, and one more pin: only `apps/api/src/member-routes.ts` may import these two); `function-sweep.integration.test.ts` (both functions classified, the list as a new class "guardian field opener" with its own reason).

`listOwnChildrenIn` selects the caller's children through `guardian_links` (`guardian_person_id` the caller, `view` true) joined to visible children, joins the link's family to the child's family (`household_id` equal on both, and the family visible), opens only the name, relationship, date or year, and gender with `derivePersonFieldKeys` and `openField` under each family's key, leaves out those who are 18, and writes the audit row in the same transaction. `removeOwnChildIn` takes the family lock then the caller (`lockCallerFamilyIn`, "update"), then reads the child with the same join and the same age rule, then calls `hideMinor` with the version it just read. A refusal is a returned value, so its denial row commits.

**Tests first:**

- Listed: a child the caller added by date, one by year, one staff added and linked, a child whose guardian link another person made. Order, the limit of 50, and `Child` for no relationship.
- A child with neither date nor year is listed with both null.
- **Not listed (must fail if broken):** a child of the caller's family with no link; a link with `view` false; a hidden child; another community's child; an adult of the family; the caller's own link to a child in a hidden family.
- Age, Sydney date: 18 today is left out, 18 tomorrow is listed; by year, listed on 31 December of the year they turn 18 and left out on 1 January.
- The answer's keys are exactly the six; canary values for the child's email, phone, address and a life event never appear.
- Audit: one row for each list with the ids shown; none for an empty list; no list if the audit write fails.
- Remove: hidden with `deleted_by` the caller's account and one `people.minor.deleted` row; a Community Admin restores it; a second guardian does not block; two at once give one success and one `not_found`; every case not listed above is `not_found` with one ids-only denial row.

**Must not break:** pin 41 (only the Community Admin's View uses `openMinorField`, which this task neither calls nor changes), the family lock order (ADR 0044 point 7).

## Task 4: settings, Terraform and the two public files

**Files:** `apps/api/src/env.ts`; `infra/modules/aws-ingress/variables.tf`, `main.tf`, `tests/ingress.tftest.hcl`; `infra/regions/au/variables.tf`, `main.tf`; new `apps/api/src/app-link-routes.ts`; `apps/api/src/gate.ts` (a new route flag `directoryOnly`, checked by `assertRoutes`: exact GET path, no parameters, and served on the directory host alone; `compat` and `apiOnly` do not fit); `apps/api/src/index.ts`. No var file sets the values.

One Terraform variable, `app_passkey`: null, or an object with `ios_app_id`, `android_package` and `android_cert_sha256` (one to five). They reach the task as `APP_PASSKEY_IOS_APP_ID`, `APP_PASSKEY_ANDROID_PACKAGE` and `APP_PASSKEY_ANDROID_CERT_SHA256`, the last as colon-separated upper-case fingerprints joined with commas.

**Tests first:**

- `env.ts`: all three or none; each malformed value stops the start; set without `COMMUNITY_HOST_ZONE` stops the start; the apex must differ from the admin and ops hosts.
- Terraform, probed in a scratch copy before this plan was sent (all four pass, with the 37 existing runs): `app_passkey_into_task`, `app_passkey_unset_absent`, `app_passkey_bad_cert_fails`, `app_passkey_bad_ios_fails`.
- The files: exact bodies (`webcredentials.apps`; `delegate_permission/common.get_login_creds` with the package and fingerprints), `application/json`, no redirect, cached for an hour; 404 when unset; 404 on every other host class; the directory host still answers 404 for everything else.

**Must not break:** the gate's existing table of hosts and paths; parked staging.

## Task 5: the app routes

**Files:** new `apps/api/src/compat/second-step-routes.ts` and `apps/api/src/compat/my-children-routes.ts`; `apps/api/src/member-routes.ts` (handlers); `packages/contracts/src/member.ts`; `apps/api/src/index.ts`; `apps/api/src/__snapshots__/production-routes.txt` (14 routes).

The set-up and confirm calls set `bodyMaxBytes` to 16 KiB, because the default of 4 KiB can be too small for a set-up answer.

**Tests first (integration):**

- Every answer, refusals included, carries `Cache-Control: no-store`.
- A set-up body of 8 KiB is accepted and one over 16 KiB is 413.

- Every row of the spec's contracts and refusals, exact status and body, at `/api` and `/api/v1`.
- The spec's order of checks, each step before the next, with spies: no people read runs before the second step passes.
- `second_step_required` is byte-identical for a parent with children and a parishioner with none; so is the `second-step` answer.
- A session of every other kind, a member token of another community, a blocked member and a deleted contact are refused on all seven calls.
- Billing read-only: the list answers, remove is not available.
- Limits: the 11th set-up or confirm call and the 31st list in a minute are 429. These tests use a fixed clock, never the real minute.
- With the settings unset, all seven answer 404.
- Logs and audit: canary names, dates, an email and a passkey id appear in no log line, URL or audit row.

**Must not break:** the installed app's three family calls: children stay out of `family-members`, and removing a child there is still 404.

## Task 6: reset in the admin

**Files:** `apps/api/src/access-routes.ts` (the reset route, `passkey` in `app-status`); `modules/core/access` (authorise as today's second-factor reset does, but with its own action and purpose, `access.member.app_passkey_reset`); `packages/contracts/src`; `apps/admin/src/parish-hub-app-line.tsx` with its tests; `apps/admin/src/fresh-check.tsx` reused as it is.

It follows "Remove from organisation": authorise, read the fresh check, spend it, authorise again, act.

**Tests first:** an owner and an admin may; a Community Admin without either role, any other staff role, a support session and another organisation's owner may not; no fresh check is `fresh_required`, a recovery session is refused; an account with no app membership in this organisation is the same answer as today's app-status refusal; one ids-only audit row; the panel's words, dialog and states, keyboard and axe; no button in billing read-only.

**Must not break:** Block and Unblock on the same panel.

## Task 7: documents and the catalogue

**Files:** `docs/adr/0045-a-parents-second-step.md` (accepted); status notes on ADR 0017 point 3, ADR 0039, ADR 0041 point 3 and ADR 0044 points 2 to 4; `architecture.md` §11.1, §12.3 (point 6 names the guardian's opener), §13.3 and §13.6; new `docs/runbooks/app-passkey-setup.md` (what the owner collects, the two files on the old site's apex until the cutover, the proof on one iPhone and one Android phone, no user-written content on the apex, switching on, rollback); `docs/roadmap.md` (A10d3e done, snapshot, and a new row for the app release that carries it); `docs/work-split.md`.

**Tests:** `pnpm gate`; the traceability check finds this spec and plan.

## Security pins

The implementer makes each change once, sees the named test fail, restores the source and reports. The weakened tree is never committed.

| Setting                           | Test that pins it                        | Change that must make it fail                              |
| --------------------------------- | ---------------------------------------- | ---------------------------------------------------------- |
| The step is needed to list        | "no people read before the second step"  | Skip `isMemberStepOpen` in the list handler                |
| The step is needed to remove      | the same, for remove                     | Skip it in the remove handler                              |
| Five minutes                      | "closed at 5 minutes and 1 second"       | Make the window an hour                                    |
| One session only                  | "no other session of the account"        | Set `fresh_factor_at` by user id                           |
| Set-up needs a recent sign-in     | "at 10 minutes and 1 second"             | Drop the sign-in time check                                |
| Old passkeys with no domain       | "a null `rp_id`"                         | Leave `acceptLegacy` at its default                        |
| User verification                 | "no user verification is refused"        | Do not require the flag                                    |
| The app's own origins only        | "wrong origin"                           | Accept any origin that ends with the apex                  |
| App and staff passkeys apart      | both directions in tasks 1 and 2         | Remove `for_member` from one staff read, then one app read |
| Guardian with `view` only         | "a link with `view` false" and "no link" | Join by family instead of by link                          |
| 18 and over is left out           | the age tests                            | Drop the age rule                                          |
| Five fields only                  | "the answer's keys are exactly the six"  | Add `email` to the answer                                  |
| No list without its audit row     | "no list if the audit write fails"       | Catch the audit error                                      |
| Reset needs a fresh second factor | "`fresh_required`"                       | Skip spending the check                                    |

## Rollback

1. Unset `app_passkey`: the seven app calls and the two files answer 404. No code deploy. Rows already written stay and do nothing.
2. If code must go, revert tasks 3 to 6. Keep tasks 1 and 2, so stored app passkeys are still left out of every staff check.
3. Removing the column deletes parents' passkeys. That needs the project owner's confirmation first, then the migration's recovery note.

## Staging

Stays parked. The next milestone proof covers this chunk with A10d3a to A10d3d. It sets `app_passkey` on staging and uses a development build of the app on one iPhone and one Android phone.
