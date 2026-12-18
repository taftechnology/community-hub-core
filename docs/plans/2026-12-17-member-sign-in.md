# Plan: Parishioner sign-in and delete my account (A10d1)

Spec: docs/specs/2026-12-17-member-sign-in.md
Status: approved (2026-12-17, Abdus Salam)

- Branch: `feat/2026-12-17-member-sign-in`.
- One commit per task, test first. Run `pnpm gate` before each commit.
- ADR 0039 and ADR 0040 are accepted with this plan, in the approval commit, before Task 1.
- The migration is `0052_member_sign_in`. If main gains a 0052 first, renumber it and say so.

## Task 1: migration, schema and the definer function

**Files**

- `packages/db/drizzle/0052_member_sign_in.sql` and its meta.
- `modules/core/identity/db/schema.ts`.
- `modules/core/identity/module.manifest.ts`: classify `sessions.member_org_id`, `sessions.member_community_id` and `otp_challenges.community_id` as `internal`.
- `modules/core/access/db/schema.ts`.
- `packages/db/test/member-sign-in-migration.integration.test.ts`.

**Changes**

The spec's Data section:

- `identity.sessions`: the kind `member`, the two binding columns and `sessions_member_binding`.
- `identity.otp_challenges`: the purpose `member_sign_in` and `community_id`, with its check.
- `identity.session_events`: the method `member_email_code`.
- `app.organisation_members`: the source `mobile_app`.
- `app.self_delete_member(p_user)`. Its delete statements are copied from the purge in migration 0045, except that it voids every pending invitation for the contact (live or expired) and clears the contact from every other invitation. It also deletes the household directly (guardian links, household keys, row) when the household is left empty.
- A recovery note.

**Tests**

- The checks accept and refuse the right rows.
- The function: owner, `REVOKE ALL FROM PUBLIC`, and the one `GRANT EXECUTE`.
- `self_delete_member` refuses:
  - no tenant scope;
  - an account holding an organisation role, and one holding a community role;
  - an account with no link in the community;
  - a minor's only visible guardian.

  It allows a guardian when another visible guardian exists.

- On success, `self_delete_member` removes:
  - every dependent the purge removes, plus the contact;
  - a live pending invitation and an expired one (both voided), and a past invitation (contact cleared);
  - an empty household with its keys;
  - the link, and the membership when no other link remains.

  It keeps a shared household and the membership when another link remains.

- Another community's and another organisation's rows are untouched.
- `self_delete_member` returns `true` when there is a membership or role elsewhere.

**Must-fails**

- Drop `sessions_member_binding`.
- Drop the `REVOKE` on `self_delete_member`.
- Drop the role guard.
- Drop the sole-guardian guard.
- Scope the contact delete by user only, without the community.
- Void only expired pending invitations, as 0045 does (the live pending invitation's RESTRICT foreign key then fails the test).

**Must not break**

- §1 rule 2.
- `drizzle-kit generate` shows no drift.

## Task 2: identity, member codes and sessions

**Files**

- `modules/core/identity/infrastructure/email-otp.ts` and `session.ts`.
- New: `member-sign-in.ts` and `close-account.ts`.
- `domain/digits.ts`: a six-digit generator.
- `domain/otp-mail.ts`: the purpose `member_sign_in`, carrying the Site Title.
- `public/index.ts`.
- Their tests.

**Changes**

- `startMemberSignIn({ email, communityId, eligible, siteTitle })`:
  - issues and stores a 6-digit code bound to the community only when `eligible`;
  - otherwise does the same reads;
  - honours the 5-an-hour cap and the 10-wrong-tries lockout, both filtered by purpose and community;
  - returns the send to run after the answer.
- `verifyMemberSignIn`:
  - consumes the code by purpose and community, never with a hard-coded purpose;
  - finds or creates the account;
  - records `member_email_code`.
- `computeSessionExpiries` accepts `member`: access and refresh expiry both 30 days, no absolute expiry, and `expiresIn` 2,592,000 (the 900-second cap does not apply to `member`).
- `createMemberSession(userId, orgId, communityId)`.
- `readSession(..., { kinds: ["member"] })` returns the binding.
- `refreshSession` refuses `member`.
- `endMemberSessions(userId, communityId?)`.
- `closeAccount(userId)`, in one identity transaction:
  - encrypts the placeholder `deleted-<account id>@invalid` and computes its index;
  - rewrites the account's address, index and name, and its address-change addresses;
  - ends every session.

**Tests**

- The code:
  - it has six digits and expires after 10 minutes;
  - the fifth wrong try uses it up;
  - after the tenth wrong try in an hour, start stores nothing and verify refuses;
  - a code for community A fails for community B.
- An ineligible address gets no row and no mail.
- The member session:
  - it reads only with `kinds: ["member"]`;
  - the default `readSession` refuses it;
  - refresh refuses it.
- `closeAccount` leaves no real address (on the account or its address-change rows), no name and no live session. The placeholder decrypts, and matches no sign-in.

**Must-fails**

- Accept a code from another community.
- Drop the community filter from the cap.
- Let the default `readSession` accept `member`.
- Give a member session a usable refresh.

**Must not break:** staff sign-in. The existing identity suite stays green.

## Task 3: contracts, people reader, access enrolment and re-check

**Files**

- `packages/contracts/src/member.ts` and its test.
- `packages/contracts/package.json`: the export.
- `modules/core/people/infrastructure/find-adult-by-email.ts`:
  - the visible adult contact by email index only, with no hidden contacts and no phone fallback;
  - an address-in-use check that also sees hidden contacts, for register.
- `createPerson`'s source type gains `mobile_app`.
- `modules/core/access/infrastructure/member-enrolment.ts`, `member-access.ts`, `self-delete.ts`, and `public/index.ts`.
- The grant-readers allow-list.
- A pin test that the definer function has one caller.

**Changes**

- `enrolMember(tx, scope, userId, email)`:
  1. reuses an existing link to a visible adult;
  2. otherwise inserts the `mobile_app` membership first, if none;
  3. then `writeUserLink`.
  4. It refuses `blocked` (deactivated) and `no_contact`.
- `memberAccess(tx, scope, userId)` is the per-call re-check: a link to a visible adult and an active membership.
- `selfDeleteMember(tx, scope, userId)`:
  - calls the definer;
  - maps its refusals to `staff_account` and `sole_guardian`;
  - appends `access.member.self_deleted` with IDs only;
  - registers the audit action.

**Tests**

- Enrolment for:
  - a new account;
  - a linked account;
  - a deactivated member;
  - a minor's address;
  - a hidden contact;
  - an address matched only by phone;
  - an account linked elsewhere in the organisation.
- The re-check after the contact is hidden, after it becomes a minor, and after a block.
- The self-delete refusals and success.

**Must-fails**

- Remove the `is_minor` filter from the reader.
- Allow a hidden contact in the reader.
- Enrol a deactivated member.

**Must not break:** ADR 0029's caller pin for `remove_organisation_member`.

## Task 4: the sign-in and register routes

**Files**

- `apps/api/src/member-routes.ts`, with its unit and integration tests.
- `apps/api/src/gate.ts`: the paths are on the API hostname only.
- `apps/api/src/index.ts`: wiring.
- `apps/api/src/mail/ses-otp-mail.ts`: the `member_sign_in` content.
- `apps/api/src/__snapshots__/production-routes.txt`.
- New: `apps/api/src/member-session-routes.integration.test.ts`.

**Changes**

The routes are start, verify and register, as the spec says:

- the `mobile.listing` and suspension checks, through `resolvePublicTarget` in read mode;
- the rate limits `member.auth` and `member.register`;
- register: the Task 3 address-in-use check, then `createPerson` with source `mobile_app`. Never `resolveContactIn`, which also matches on the phone;
- start hands the email to a send the route does not await, and catches and logs its failure;
- `no-store` on every answer;
- logs with the pattern, the status and the error class only.

**Tests**

- Every answer in the spec:
  - 204 for an unknown address, with the same reads as for a known one;
  - 400 for a code that is not six digits, which does not count as a try;
  - 422 for a wrong code and for an unknown address;
  - 403 for a blocked member only after a correct code;
  - 404 for an unentitled or suspended community;
  - 429.
- Register:
  - creates the contact once and never overwrites one;
  - makes none when a hidden contact has the address;
  - makes one for a new address whose phone matches another contact.
- Start answers 204 even when the send never resolves.
- The session test:
  - sends a member token to every production route except the member routes, and expects 401;
  - sends tenant, support, second-factor, enrolment and operator tokens to every member route, and expects 401.

**Must-fails**

- Accept a tenant token on `/v1/member/account/delete`.
- Skip the community-binding check.
- Drop the entitlement step.
- Check the block before the code.
- Let register overwrite a name.
- Await the send in start.
- Remove `no-store`.

**Must not break:** §1 rule 5. A log test asserts that no address, code, token or community id appears.

## Task 5: delete my account

**Files**

- `apps/api/src/member-routes.ts`: the delete route.
- `modules/core/identity/domain/member-account-mail.ts`.
- `apps/api/src/mail/ses-member-account-mail.ts`.
- `apps/api/src/index.ts`.
- `docs/runbooks/member-account-close.md`.
- Tests.

**Changes**

The route runs these steps in order:

1. The per-call re-check.
2. Read the address.
3. Refuse an operator.
4. In the community transaction, call `selfDeleteMember`.
5. After the commit:
   - if the definer said nothing else uses the account, call `closeAccount`;
   - otherwise call `endMemberSessions(user, community)`.

   A failed close logs `member.close_failed` with the account id.

6. Send the confirmation. A failed email is logged by class.

The runbook finds `member.close_failed` lines and runs the close for each account.

**Tests**

- Success removes the contact and its dependents and closes the account.
- An account with a role in another organisation stays open, and only this community's sessions end.
- 403 `staff_account` for a community admin and for an operator.
- 409 `sole_guardian`.
- A failed email still answers 200.
- A failed close still answers 200, logs the line, and the token is then refused.
- The audit row holds IDs only.

**Must-fails**

- Skip the operator check.
- Close the account when the definer returns `true`.
- Send the email before the commit.

## Task 6: blocking from Contact Details

**Files**

- `apps/admin/src/`: the Contact Details panel and a new `parish-hub-app-line.tsx`.
- `apps/api/src/access-routes.ts` and `modules/core/access/infrastructure/member-status.ts`:
  - accept a `mobile_app` member who has no role;
  - refuse Block for an account that holds a role, when asked through the new `fromApp` flag;
  - end member sessions after a block.
- `apps/api/src/people-routes.ts`: whether a linked account has a `mobile_app` membership and no role, and its status. Never the address.
- Tests.
- Screenshots in `/private/tmp/claude-501/s/956298893326/scratchpad/a10d1-visual/`.

**Changes**

- The line reads "Signed in to the app" or "Blocked from the app".
- Block and Unblock, each with a confirmation. The confirmation names the organisation-wide effect when the organisation has more than one community.
- The line is hidden for contacts with no `mobile_app` membership, and the buttons are hidden for staff the routes would refuse.

**Tests**

- The line's states and the confirmation.
- Axe, with a 20,000 ms timeout.
- The routes accept a `mobile_app` member target, refuse Block for an account with a role, and keep their existing refusals.
- After a block, a member token gets 401.

**Must-fails**

- Show the buttons to staff the route refuses.
- Skip ending the sessions after Block.

**Screenshots:** 1280×900 and 375×812, light and dark. No 375 page wider than 375 px.

## Task 7: architecture

**Files**

`architecture.md`:

- §2: the known issue that the old Laravel server hard-codes an app reviewer bypass. Note that core has none, and that A10d2 adds a server-side review account.
- §11.1, §11.2 and §11.3.
- §12.3 and §12.4.
- §13.3 and §13.6.
- §17.
- §19.2.

ADR 0020 and ADR 0029 get a "see ADR 0040" note.

**Test:** none, because these are docs. Run Prettier.

## Task 8: catalogue

**Files:** `docs/roadmap.md` and `docs/work-split.md`.

**Changes**

- Split A10d into:
  - A10d1, this chunk, marked **done**;
  - A10d2, the router, the public reads and the review account;
  - A10d3, the member features and the staff Certifications screen.
- Move push and the notifications inbox to A3, noting that the app moves to core after A3 and A10d3.
- Update the snapshot.

## Rollback

- Revert the branch.
- The migration is expand only. The new kind, purpose, method and source values and the three new columns are unused by older code, and the definer function has one caller.
- To undo it:
  1. drop the function;
  2. delete any sessions of kind `member`;
  3. reset the checks once no rows use the new values.
- Closed accounts stay closed. Their addresses cannot be restored, by design.
