# ADR 0039: Member sessions for the Parish Hub app

- Status: accepted (2026-12-17, Abdus Salam)
- Date: 2026-12-17
- Spec: docs/specs/2026-12-17-member-sign-in.md
- Plan: docs/plans/2026-12-17-member-sign-in.md
- Related: [ADR 0022](0022-second-factor-for-staff.md) (the second factor for staff, unchanged), [ADR 0034](0034-admin-sessions.md) (support sessions, the allow-list pattern)
- Amended by: [ADR 0045](0045-a-parents-second-step.md) (2026-12-22): a member session can hold an open second step for 5 minutes, which opens the parent's own children and nothing else
- Amends: architecture §11.1 (sessions and sign-in) and §13.3 (the member flow)

## Context

The installed Parish Hub app signs a parishioner in with a 6-digit code sent by email and keeps the token Laravel gives it for 30 days, with no way to refresh it.

Core's sessions are built for staff:

- An email code only ever gives a restricted `second_factor` session.
- A `tenant` session needs a second factor.
- Access tokens last 15 minutes and are refreshed.

A parishioner has no second factor and the installed app cannot refresh. The project owner decided on 2026-12-17 that a parishioner signs in with an email code only and gets a 30-day token.

## Decision

1. **A new session kind, `member`.** It is made only by a correct `member_sign_in` code. It has no second factor and is never upgraded to any other kind.
2. **Bound to one community.** The session stores `member_org_id` and `member_community_id`, and a check requires them for `member` and forbids them for every other kind. A member route refuses a token whose community is not the request's.
3. **Thirty days, no refresh.** Access and refresh expiry are both 30 days from sign-in, there is no absolute expiry, and the refresh route refuses the kind. The refresh hash is stored, as for `second_factor` sessions, and never handed out.
4. **Six-digit codes for members only.** The purpose `member_sign_in` uses 6 digits, bound to a community, with:
   - 10 minutes validity;
   - 5 tries per code;
   - 5 codes an hour per address and community;
   - a lockout after 10 wrong tries an hour per address and community.

   Staff codes stay 8 digits.

5. **Separation by kind.**
   - Staff, support, operator and enrolment routes read only their own kinds, so a member token is refused there.
   - The member routes read only `member`, so no other token acts as a parishioner.
   - A test sends a member token to every production route outside the member routes, and every other kind to the member routes.
6. **Re-checked on every call.** Each member route checks that the account's link in the community still points to a visible adult contact and that the membership is active. A block, a deleted contact, or a contact that becomes a minor stops the token at once, without ending the session row.
7. **Self-enrolment without a role.** A first sign-in adds an organisation membership with source `mobile_app` and links the account to the parishioner's own visible adult contact. No role is granted, so the parishioner holds no permission and the community does not appear in the admin's switcher.
8. **Only eligible addresses get a code.** An address gets a code only when it belongs to a visible adult contact in the community, or to an account already linked to one. Start and register always answer 204. The block is checked only after a correct code.

## Consequences

- **A weaker factor than staff have,** accepted for parishioners. The session reaches only the parishioner's own data in one community. It cannot reach any staff route or another community's data.
- **A lost phone keeps working for up to 30 days,** unless the parishioner deletes their account, staff block them, or the contact changes. There is no member sign-out-everywhere in this chunk.
- **Bounded guessing.** At most 10 wrong tries an hour per address and community, about 1 in 100,000 an hour.
- **Reusable by the web portal.** The member portal can reuse the kind later, with its own routes.
- **No new vendor or resource.** SES sends the codes, as it does for staff.

## Alternatives considered

- **A `tenant` session with a `member` role.** Rejected:
  - it would need the second factor, or an exception to it;
  - the community would appear in the admin's switcher;
  - every staff route would have to refuse it by role instead of by kind.
- **A 15-minute token with refresh.** Rejected: the installed app cannot refresh, so parishioners would be signed out constantly until a new build ships.
- **Eight-digit codes.** Rejected: the installed app accepts exactly six.
- **No lockout, as Laravel.** Rejected: reissued codes would allow about 25 guesses an hour per address.
