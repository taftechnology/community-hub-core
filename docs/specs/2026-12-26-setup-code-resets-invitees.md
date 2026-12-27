# Spec: Set-up code for resets and invitees

Slug: setup-code-resets-invitees
Status: approved (2026-12-26, Adnan Bin Hossen)
Architecture refs: §6.3, §11.1, §11.4, §12.1, §12.3, §19.2; ADR 0011, ADR 0017, ADR 0022 (point 7, D-4), ADR 0023 (points 3, 8 to 10; D5), ADR 0024 (points 1 to 6, 13 to 15; O3, O4), ADR 0027, new ADR 0050. AGENTS.md §1 rules 2, 4, 5, 8; §2; §6; §7; §8; §12. Lane B row B4, roadmap row `Set-up code for resets and invitees`.

**Sensitive chunk** (authentication, tenancy, a migration). One chunk: two modules (`core/identity`, `core/access`), one migration, and every part closes the same window. Full spec and plan, and a second fresh-context review when the PR opens. Implementer: Claude Sonnet. Reviewer agent: Claude Opus 5.6. Independent check of this spec and the plan, and the second review: Claude Haiku.

## Decisions

Project owner (Abdus Salam), 2026-12-23: option (a). The person who resets or invites is shown a one-time set-up code, under ADR 0024's rules, which closes the inbox window for both. Two requirements:

- **R1.** Inviting an address that already has a two-factor account must not become an account oracle by showing or hiding a code.
- **R2.** A test proves that accepting a pending `community_admin` invitation after a reset still meets the set-up code gate.

Project owner (Abdus Salam), 2026-12-26, O1 to O3 approved for ADR 0050:

- **O1. An invitee's code is checked at acceptance.** Every invitation has its own code, and accepting needs the emailed link and the code. ADR 0024's protections apply to it: stored only as an HMAC, shown once with `no-store`, limited tries, never emailed or logged. **A person who already has a second factor needs both:** their own factor to sign in, and the invitation code to accept. The alternative was ADR 0024's mark: mark the invitee's account when the invitation is made, and ask for the code before a first factor is set up. It was rejected for three reasons:
  1. It breaks tenancy. A set-up code belongs to the account, not to an organisation, and there is one per account. An inviter in organisation X could type the address of a person who is waiting for a code in organisation Y. X would replace Y's code, and would hold a working code for an account with Y's access. ADR 0024 point 5 refuses exactly this (`409 support_required`) for codes issued in the product.
  2. It misses an account that was claimed early. Email sign-in creates an account for any address, so someone reading the inbox can set up a factor before the invitation is sent. That account "already has a factor", so no code would be asked for, and the invitation could be accepted from the inbox alone.
  3. It needs a pretend code for accounts that have a factor, to satisfy R1. A code checked at acceptance is real for everyone.
- **O2. The support reset always marks the person and answers with the code.** The **Mark for set-up code** checkbox goes, because leaving it unticked would leave the inbox window open. ADR 0024 point 15's check for a passkey that survives on another `rp_id` stays (D2), and the reset runbook is updated.
- **O3. What stays open.** An address with no factor can still be claimed by whoever reads its inbox, as for any address on the platform. The real person would then need a support reset before they can sign in. Accepted on the statement that such an account opens nothing, because accepting an invitation needs the code. The independent check then showed that this is not true for a person who only uses the app and is given a role directly. O4 closes that case.
- **Leftover passkey (D2).** Approved: refuse and change nothing, in both resets, and put the new refusal in the ops reset runbook.

Project owner (Abdus Salam), 2026-12-26, O4 approved for ADR 0050:

- **O4. A role given to someone who only uses the app.** Found by the independent check, and on `main` today. A parishioner who signs in to the app gets an organisation membership (source `mobile_app`) with no second factor. Users & Roles lists them, and `grantRole` asks only for a membership. So an owner can give them `community_admin` directly, with no invitation and no code. Whoever reads that inbox can then sign in to the admin, set up a factor and hold the role. Approved: fix it here (D11). An app-only member gets a staff role only through an invitation and its code. The server's grant route enforces it, not only the form, and accepting must handle a person who already has a membership. It also keeps the project owner's rule of 2026-11-14, that grants "should accept only users who have accepted an invitation to that organisation".

Chunk owner (Adnan Bin Hossen), proposed:

- **D1. The product reset gives a code.** `runAdminResetB` removes the factors, ends the sessions, marks the person and writes the code in one identity transaction, under the locks it holds today. One fresh check pays for all of it.
- **D2. A leftover passkey stops the reset, in both paths.** A leftover is a user-verified passkey that is not an app passkey (`for_member = false`) and whose `rp_id` is set and is not the admin's. The reset does not delete one, and marking refuses a person who has one, so they would be reset with no gate. The check runs under the locks, before anything is deleted:
  - The product answers `409 support_required`. Nothing about the person changes. The caller's fresh check is spent, as for every `409` today.
  - The support reset answers `409 other_passkey_remains` in S1, before the operator event is written and before S2 removes any grant. S3 asks again through the mark's own check, which is point 15's check, and any refusal rolls S3 back in full. If a passkey appears between S1 and S3, the grants S2 removed stay removed, as when S3 fails today (ADR 0023 point 9).
  - This changes ADR 0024 point 15, where the support reset commits and skips the mark. Revoking an operator already deletes their console passkey, so a leftover should not occur.
- **D3. If the tenant audit fails after the reset committed,** the answer is `500` with no code. The reset and the mark stand, and the code row is deleted (matched on issue time, as `deleteSetupCode` does). The row shows "Awaiting set-up code", and the issuer uses **Issue set-up code**. The person still gets the reset email, because the reset happened. Today they get none in that case.
- **D4. One email per reset.** The `reset_by_admin` and `reset_by_support` notices say that a set-up code is needed and who gives it. No second `setup_code_issued` notice is sent. No notice carries a code.
- **D5. The invitation code.** 16 characters of base32 (80 bits), made and normalised by the existing set-up code functions, and shown once in four groups of four. Only an HMAC is stored, with the label `identity.invitation_code`, on the invitation's row in `identity.invitation_emails`. It lasts as long as the invitation (7 days).
- **D6. Five tries.** The fifth wrong entry erases the code. The invitation stays pending and cannot be accepted until it is resent. A correct entry does not use the code up; accepting the invitation does.
- **D7. The answer never depends on the account.** Creating an invitation reads nothing from `identity.users`. Every success is `201` with an id and a code, for any address.
- **D8. Resending makes a new code,** and the earlier link and code stop working. Because a resend now shows a secret, it needs what creating that same invitation needs: `access.roles.manage` and the role rule for an invitation that carries a role, and `people.view` for one that links a contact. Today `access.users.manage` alone is enough, so a person with only that could resend a `community_admin` invitation and be handed its code.
- **D9. An invitation with no code is refused.** Invitations made before this chunk have none. They must be resent. No production database exists and staging is parked, so none are expected.
- **D10. Two names on screen.** "Set-up code" stays the code for an account. The new one is called the **invitation code**, so a person who needs both can tell them apart.
- **D11. An app-only member gets a role by invitation only.** App-only means a membership with source `mobile_app` and no role in the organisation, the rule `member-app.ts` and `member-passkey-reset.ts` already use.
  - `grantRole` checks it on the server, under the organisation lock, for built-in and custom roles. After the first owner, it is the only production path that gives a role directly. Naming a first owner is safe already: `first-owner.ts` marks the account for a set-up code before the grant, and refuses an address that has a factor (ADR 0024 point 8). The answer is the same `422 user_not_member` as for a stranger. The role form also leaves these people out and says why.
  - Accepting keeps the membership they have: one row, its source and status unchanged, and the role is added. Their contact stays linked.
  - An invitation that only links a contact gives no role, so a person who joined through the app is still app-only after it. So is such a person whose last role is removed. Both need an invitation that carries the role. A person whose membership came from an invitation is not app-only, because accepting it needed a second factor: a role can be given to them directly.
  - A blocked person stays blocked after accepting. The role is recorded and gives nothing until someone reactivates them (ADR 0029, D4). Unchanged.
  - Linking a contact directly is unchanged, because a link gives no permission.
- **D12. Rollout.** No admin reset, support reset or invitation, and no role given in Users & Roles, until every API task runs this build, as ADR 0024 already asks for marking. An older task still gives an app-only member a role directly. The apply runbook's rule gains these. No production database exists and staging is parked, so nothing is exposed today.

## Problem

ADR 0022 point 7 (D-4) accepted a window: whoever reads the inbox of an account with no factor can claim it, because an email code is the only check. ADR 0024 closed it for imported accounts and first owners. Three groups are still in it.

- **A person whose second factor was reset.** Their account keeps its roles. Until they set up a new factor, someone reading their inbox can sign in as them. If they hold `community_admin`, that reaches a child's details (ADR 0017).
- **An invitee.** The invitation link and the sign-in code both arrive in the same inbox. Someone reading it can accept the invitation and take the role. In a parish, a shared mailbox is common.
- **A person who joined through the app and is then given a role directly** (O4). They have no second factor, and no code is ever asked for.

Nobody else holds a role without a factor or a mark. Accepting an invitation needs a full staff session, the last factor cannot be removed, and the importer and the first-owner step mark the account.

## Scope

In:

1. The product reset marks the person and shows the resetter a set-up code (D1 to D4).
2. The support reset always does the same and shows the operator the code (O2).
3. Every invitation has an invitation code, shown once to the inviter (D5, D7).
4. Accepting an invitation needs that code (D6, D9).
5. Resending makes a new code and needs the permissions of creating (D8).
6. A role for an app-only member goes through an invitation (O4, D11).
7. Email wording: the invitation and the two reset notices.
8. The staging proof harness (`tooling/proof`) carries the invitation code from the inviter's screen to the accept screen, and passes the local rehearsal.
9. ADR 0050; status notes on ADR 0022 point 7, ADR 0023 points 3, 8 and 10, and ADR 0024 points 14 and 15 and O3; architecture §11.1, §11.4 and the §12.1 data table; `docs/ops-console.md`; `docs/runbooks/ops-second-factor-reset.md` (no checkbox, the code in the answer, and what to do on `409 other_passkey_remains`); the apply-order rule in `docs/runbooks/apply-staging-au.md`. Records of past proofs are not edited.
10. `docs/roadmap.md` and `docs/work-split.md`, last commit.

Out:

- Marking an invitee's account (O1).
- Asking for a code before a first factor is set up on an account nobody marked (O3).
- `provision-owner`, the ops console's first owner, and the importer: unchanged.
- The app: parishioner sign-in and app passkeys are unchanged, and a mark does not affect a member session. An inbox reader can still set up a first app passkey. ADR 0045 accepted that.
- An invitation whose last step fails after its address was erased. It must be revoked and made again, as today. It goes on the roadmap as an open item.
- Sending a code by email or SMS, a bulk screen, or a new vendor.

## Behaviour

**Resetting in Settings → Users & Roles.** The confirmation says the person will be signed out and will need a set-up code, which you will see once. After the fresh check, the existing set-up code dialog opens: "Two-factor was reset. Give this code to the person by phone or in person. It works once and expires in 7 days. It will not be shown again." Closing it drops the code. The row shows "Awaiting set-up code" with **Issue set-up code**, for when the code is lost.

- Refusals are as today: `403`, `404`, `422 self_reset`, `403 fresh_required`, `403 recovery_session`, `409 support_required`.
- Resetting a person who is already waiting for a code replaces their code.
- On a network failure the existing message shows, with no code. The reset may have happened, and the row then shows "Awaiting set-up code".

**The person who was reset.** Email code, then the set-up code screen, then set-up, as ADR 0024 built it. Without the code nothing can be set up.

**The support reset (ops console).** The checkbox goes. On success the screen shows the code once, with the call-back wording of the **Issue set-up code** screen. `409 other_passkey_remains` shows: "This person has a passkey on another site. Nothing was changed. Ask the project owner to clear it first."

**Inviting.** After **Send invitation**, a dialog shows the invitation code: "Invitation sent. Give this code to the person by phone or in person. They need it to accept. It will not be shown again. If it is lost, resend the invitation." It is the same for every address. If the email cannot be sent, there is no code and the invitation is removed, as today.

**Resending.** The same dialog, with a new code. **Resend** shows only to a person who may resend that row. The limit of three resends in 24 hours is unchanged.

**The invitation email** adds: "You will also need an invitation code. The person who invited you will give it to you by phone or in person." It never contains the code.

**Accepting.** After sign-in and two-factor, the accept screen has an "Invitation code" field and the **Accept invitation** button.

- Spaces, hyphens and lower case are allowed when typing the code.
- An empty field does not call the service. The field shows "Enter the invitation code."
- A wrong code, an erased code and an invitation with no code all get one answer: "That code is not valid. Check it, or ask the person who invited you for a new one." The link is kept, so the person can try again.
- The other outcomes are as today: wrong address, no longer valid, read-only, accepted with no access yet.
- After a failed request the typed code stays in the field. The code is never put in the address or in browser storage.

**After a reset with an invitation still pending (R2).** With an email code alone there is only a restricted session: accepting answers `401`, and setting up a factor answers `403` until the set-up code is entered. After set-up, accepting still needs the invitation code. This closes the known limit in ADR 0023 point 10.

**Giving a role.** The person list in the role form leaves out app-only members, with the line "People who only use the app are not listed. To give one a role, invite them and leave the contact empty: theirs is already linked." Choosing that contact in the invitation answers `person_linked`, as today.

**A suspended community.** As today: reset and **Issue set-up code** still work, because they protect an account. Inviting, resending and accepting are refused.

**Accessibility.** The code field has a label, its error is linked to it and announced, and focus moves to it. WCAG 2.2 AA, 1280px and 375px, light and dark.

## Data

One migration, expand only (`0068` unless another lane takes the number first). Identity schema, so no `org_id` (AGENTS.md §1 rule 2).

| Column                                            | Type                        | Class    | Notes                                                                                   |
| ------------------------------------------------- | --------------------------- | -------- | --------------------------------------------------------------------------------------- |
| `identity.invitation_emails.code_hash`            | bytea null                  | internal | HMAC of the code, 32 bytes (check). Null when erased, closed, or made before this chunk |
| `identity.invitation_emails.code_failed_attempts` | smallint not null default 0 | internal | Check 0 to 5. Back to 0 on resend                                                       |

- `code_hash` is erased wherever the address is erased: accept, revoke, void, mail failure, the compensation steps of create and resend, sweep, a sign-in email change, and the clean-up before a new invitation to the same address.
- Both columns go in `module.manifest.ts` `dataClasses`, in the migration task.
- No new event or audit value. A product reset writes `reset_by_admin` and `setup_code_issued`, both with the resetter as actor. A support reset writes `reset_by_support` and `setup_code_issued_by_support`, both pointing at the `second_factor_reset` operator event. The tenant audit for a product reset gains the existing `access.setup_code.issued` row beside the reset's row.
- Nothing is encrypted and no column is new personal data. A code is a secret, not personal data.

## Rules touched

- **Authentication.** The mark, the code and the factor removal commit together (D1). There is no moment when a reset person has no factor and no mark.
- **Two checks for an enrolled invitee (O1).** Accepting needs a full staff session, so the person has passed their own second factor, and the invitation code. A test pins each half alone being refused: a `second_factor` session with the right code answers `401`, and a full session with no code or a wrong one never joins.
- **Tenancy.** An invitation code opens one invitation in one community. It never touches the account, another invitation or another organisation (O1).
- **Permissions.** Resend matches create (D8). Reset is unchanged: `org_owner` or `org_admin`, by role.
- **Order when accepting.** Session, link, suspended or read-only, address, code, then the organisation lock and the inviter checks. A caller with the wrong address or a bad link never reaches the code, and does not use up a try.
- **Counting tries.** A wrong try commits in identity even though the tenant transaction rolls back.
- **No secret in a log, audit row, event, email, URL or error (§1 rules 5 and 8).** Every answer that carries a code, and every refusal of those routes, has `Cache-Control: no-store`.
- **Operators.** An admin session is refused on these routes today (ADR 0034), so no operator sees a tenant's code. A test pins it for create, resend and reset.
- **Billing.** Reset stays open while billing is read-only. Create and resend stay writes.

## Contracts

- `POST /v1/access/second-factor/reset`: `204` becomes `200 { code }`.
- `POST /v1/ops/second-factor/reset`: `204` becomes `200 { code }`; `markForSetupCode` is removed from the body; new `409 { error: "other_passkey_remains" }`.
- `POST /v1/access/invitations/create`: `201 { invitationId }` becomes `201 { invitationId, code }`.
- `POST /v1/access/invitations/resend`: `204` becomes `200 { code }`.
- `POST /v1/access/invitations/list`: each row gains `canResend`, worked out on the server.
- `POST /v1/invitations/accept`: the body becomes `{ token, code }`; new `403 { error: "invitation_code_invalid" }`.
- The `InvitationAddresses` port: `create` and `refresh` return the code, and `matches` becomes one check of address and code with three answers: ok, wrong address, code not valid.
- `POST /v1/access/grants`: an app-only member answers `422 user_not_member`. `POST /v1/access/users/list`: each row gains `appOnly`.
- `409 already_invited` is unchanged. It says an invitation is pending in this community, not that an account exists.
- No event, entitlement key, permission or website collection.

The admin, the ops console and the API ship from one merge. The app does not call these routes.

## Risks

- **A path that resets without marking.** Mitigation: one identity function per path does both, a test on each path, and the route scan (pin 42) names the two resets as the only new markers.
- **A code that says whether an account exists (R1).** Mitigation: D7, and a test that invites a new address, one with no factor, one with a factor and one that only uses the app, and compares the answers.
- **A lower-privileged person getting a code for a stronger role.** D8.
- **The issuer also reads the inbox.** They can claim the account or the invitation. This is ADR 0024's O4 residual, already accepted, and it is audited.
- **Someone reading the inbox uses up the five tries.** The inviter resends, three times in 24 hours at most. Accepted, like ADR 0024's lock-out.
- **The support reset stops between its steps.** The order is unchanged: S2 removes `community_admin` grants, then S3. If S3 fails, the factors are untouched, no code is shown, and the operator runs it again.
- **A deploy with old and new tasks running together.** An old task accepts an invitation without a code, and resets without a mark. D12 is the rule against it, and ADR 0050 records it. An unmarked person can be reset again.
- **An acceptance that overlaps a reset.** A person who had already signed in, and has the invitation code, can finish accepting while they are being reset. The role is then granted just after. Same class as ADR 0023 point 10, and it needed their factor and the code.
- **Rollback.** Revert the merge. The columns stay and old code ignores them. Accepting needs only the link again. People already marked stay gated, because that code shipped with ADR 0024.
- **Overlap with PR #183.** It changes the same proof journeys and ADR 0024. This branch merges `main` in after #183 lands.

## Laravel parity

None. This chunk replaces no Laravel screen. Laravel creates a staff user directly, and core invites them instead (`User invitations`, O3, 2026-11-14). That is unchanged.

## Out-of-band

- **Architecture change: yes.** ADR 0050, which the project owner approves with O1 to O3.
- Legal sign-off: no. New subprocessor: no. New AWS resource or cost: none.
- **Staging:** stays parked. The phone proof, or the next milestone proof if that has already run, covers one reset with its code and one invitation accepted with its code. The PR body names it.
