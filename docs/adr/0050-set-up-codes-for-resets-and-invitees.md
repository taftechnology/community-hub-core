# ADR 0050: Set-up codes for resets and invitees

- Status: accepted (2026-12-26, Abdus Salam)
- Date: 2026-12-26
- Spec: docs/specs/2026-12-26-setup-code-resets-invitees.md
- Plan: docs/plans/2026-12-26-setup-code-resets-invitees.md
- Extends: [ADR 0024](docs/adr/0024-staff-2fa-setup-code.md)
- Changes: [ADR 0022](docs/adr/0022-second-factor-for-staff.md) point 7, [ADR 0023](docs/adr/0023-staff-2fa-recovery.md) points 3, 8 and 10, ADR 0024 points 14, 15 and O3
- Amends: architecture §11.1, §11.4 and §12.1

## Context

ADR 0022 point 7 (D-4) accepted that whoever reads the inbox of an account with no factor can claim it. ADR 0024 closed that for imported accounts and first owners. Three groups were still in the window:

- **A person whose second factor was reset.** The account keeps its roles until a new factor is set up.
- **An invitee.** The invitation link and the sign-in code arrive in the same inbox. In a parish a shared mailbox is common.
- **A person who joined through the app and is then given a role directly.** They have no second factor, and no code was ever asked for.

The project owner (Abdus Salam) chose on 2026-12-23 that whoever resets or invites a person is shown a one-time code, with two requirements: inviting an address must not say whether it has an account (R1), and a test proves that accepting a pending `community_admin` invitation after a reset still meets the set-up code gate (R2). The project owner answered O1 to O4 and the leftover-passkey rule on 2026-12-26. The chunk owner (Adnan Bin Hossen) proposed D1 to D12, approved with the spec.

## Decision

The code for an account is the **set-up code** (ADR 0024). The code for an invitation is the **invitation code**.

### Project owner decisions (2026-12-26)

- **O1. An invitee's code is checked at acceptance.** Every invitation has its own code, and accepting needs the emailed link and the code. It is stored only as an HMAC, shown once with `no-store`, has limited tries, and is never emailed or logged. A person who already has a second factor needs both: their factor to sign in, and the invitation code to accept.
- **O2. The support reset always marks the person and answers with the code.** The **Mark for set-up code** checkbox is gone, because leaving it unticked left the window open. The check for a passkey that survives on another `rp_id` stays.
- **O3. What stays open.** An address with no factor can still be claimed by whoever reads its inbox, as for any address on the platform, and the real person then needs a support reset. Accepted on the statement that such an account opens nothing, because accepting needs the code. That was not true for an app-only person given a role directly. O4 closes it.
- **O4. A role for a person who only uses the app comes by invitation.** The server's grant route refuses a direct grant, not only the form. This keeps the rule of 2026-11-14 that grants are for people who accepted an invitation to the organisation.
- **Leftover passkey.** Both resets refuse and change nothing. The product answers `409 support_required`. Support answers `409 other_passkey_remains`, and the runbook says what to do. This is a change: ADR 0024 point 15 committed the reset without a mark.

### Chunk decisions

1. **The product reset gives a code (D1).** Factor removal, ended sessions, the mark and the code commit in one identity transaction, under the locks the reset already held. One fresh check pays for all of it. The answer is `200 { code }`.
2. **A leftover passkey stops both resets (D2).** A leftover is a user-verified passkey that is not an app passkey and whose `rp_id` is set and is not the admin's. The reset does not delete it, and marking refuses a person who has one. The product check runs under the locks before anything is deleted, and the caller's fresh check is spent. The support check runs in S1, before the operator event and before S2 removes a grant. If a passkey appears after S1, the mark refuses it and S3 rolls back in full; the grants S2 removed stay removed.
3. **A failed tenant audit gives no code (D3).** The answer is `500`. The reset and the mark stand, the code row is deleted, and the issuer uses **Issue set-up code**. The person still gets the reset email.
4. **One email per reset (D4).** The reset notices say a set-up code is needed and who gives it. No second notice is sent, and none carries a code.
5. **The invitation code (D5).** 16 base32 characters, made and normalised as set-up codes are, shown once in four groups of four. Only an HMAC is stored, with the label `identity.invitation_code`, on the invitation's row in `identity.invitation_emails`. It lasts as long as the invitation, 7 days.
6. **Five tries (D6).** The fifth wrong entry erases the code. The invitation stays pending until it is resent. A right entry does not use the code up; accepting does. The address is checked first, so another account uses up no try.
7. **The answer never depends on the account (D7).** Creating an invitation reads nothing from `identity.users`. Every success is `201` with an id and a code.
8. **Resending makes a new code (D8),** and the earlier link and code stop working. It needs what creating that invitation needs: `access.users.manage`; for a role, `access.roles.manage` and the role rule; for a contact link, `people.view`.
9. **An invitation with no code is refused (D9).** It must be resent. A wrong, erased and missing code get one answer, `403 invitation_code_invalid`.
10. **Two names on screen (D10):** "set-up code" and "invitation code".
11. **App-only (D11)** means a membership with source `mobile_app` and no role in the organisation. `grantRole` checks it under the organisation lock, for built-in and custom roles, and answers as for a stranger (`422 user_not_member`). Accepting keeps the membership, its source and its status, and adds the role. A blocked person stays blocked. A person who joined through the app and whose last role is removed is app-only again. A person whose membership came from an invitation is not app-only, because accepting it needed a second factor, so a role can be given to them directly. Linking a contact directly is unchanged. The role form leaves these people out and says why.
12. **Rollout (D12).** No admin reset, support reset or invitation, and no role given in Users & Roles, until every API task runs this build. The apply runbook holds the rule.

### Why invitees are not marked

Marking the invitee's account when the invitation is made (ADR 0024's mark) was rejected:

- **It breaks tenancy.** A set-up code belongs to the account, and there is one per account. An inviter in one organisation could type the address of a person waiting for a code from another, replace that code and hold a working one for an account with the other organisation's access.
- **It misses an account claimed early.** Email sign-in creates an account for any address, so an inbox reader can set up a factor before the invitation is sent. No code would then be asked for.
- **It would need a pretend code** for accounts that have a factor, to meet R1. A code checked at acceptance is real for everyone.

## Consequences

- **The inbox window is closed for reset people, invitees and app-only members given a role.** It stays open for an address with no factor that nobody marked (O3).
- **An app-only person can still set up a first app passkey from the inbox** (ADR 0045), and a mark does not affect a member session.
- **The issuer who also reads the inbox** can claim the account or the invitation. It is ADR 0024's O4 residual, and it is audited.
- **Lock-out by the inbox reader.** Someone with the link and the inbox can use up the five tries. The inviter resends, three times in 24 hours at most.
- **A failed last step of accepting** erases the address and code while the invitation stays pending. It must be revoked and made again.
- **An accept that overlaps a reset** can finish just after it. The person had already passed their factor and held the code.
- **Invitations made before this change** have no code and must be resent. No production database exists.
- **Verified on the staging hostname on 2027-01-01,** in the milestone proof `parish-office-proof`: one reset with its set-up code, and one invitation accepted with its code.
- **Rollback.** Revert the merge. The migration only adds two columns, which old code ignores. Accepting then needs only the link. People already marked stay gated.

## Alternatives rejected

- **Mark the invitee's account.** See above.
- **Keep the support reset's checkbox.** An unticked box left the window open.
- **Email or text the code.** The inbox is the channel this exists to stop, and there is no new vendor.
