# ADR 0034: Admin sessions for support operators

- Status: accepted (2026-12-14, Abdus Salam, project owner)
- Date: 2026-12-14
- Spec: docs/specs/2026-12-14-admin-sessions.md
- Plan: docs/plans/2026-12-14-admin-sessions.md
- Related:
  - [ADR 0017](0017-childrens-data-access.md), children's data
  - [ADR 0023](0023-staff-2fa-recovery.md), support reset
  - [ADR 0028](0028-operators-in-the-ops-console.md), operators
  - [ADR 0032](0032-support-requests-operator-read.md), support requests
- Amends: `architecture.md` §11.4, `AGENTS.md` §1 rule 1, `docs/ops-console.md` §5

## Context

Architecture §11.4 sets out how a support operator reaches tenant data. It takes a ticket reference, an approval from the community inside the product, a four-hour grant scoped to named modules, and an audited read. None of this is built.

On 2026-12-06 the project owner replaced it with **admin sessions**. An operator opens a client's community as its admin, to do what the community asked:

- The session needs a ticket reference only. There's no approval in the product and no notice to the community.
- It lasts until the operator ends it, and never longer than the operator's own sign-in.
- No operator ever sees sensitive data. `restricted` and `confidential*` fields stay masked, nothing about a minor is shown, and exports and the per-field View are refused.
- A `platform_admin` may add users and give roles. `platform_support` and `platform_security` may not.
- Every action is audited under the operator's id, in the community's own audit log.

The API has no field masking today. A caller either gets the real value or is refused. Building masked versions of the people, family, group, RSVP, giving and users screens touches almost every module. The project owner chose to build admin sessions in two chunks (2026-12-14):

- **A7a** (this ADR's first chunk): admin sessions themselves, with every screen that could show sensitive data refused.
- **A7b**: the masked screens, overwriting a masked field, and `platform_admin` user and role management, pending a community admin's confirmation.

## Decision

1. **An admin session is a new identity session kind, `support`.**
   - It belongs to the operator's identity user.
   - It is bound to one organisation and one community, and to the operator session family that started it.
   - The tenant API's session read accepts only `tenant` sessions unless a route opts in, so every existing and future route refuses a `support` session by default.
   - A route opts in only if it returns no `restricted` or `confidential*` field, nothing about a minor, no export and no per-donor giving.
   - The opted-in routes are one named list, pinned by a test.

2. **Starting a session.**
   - The operator starts it from the ops console with a ticket reference and a fresh passkey assertion. The assertion's challenge is bound to the organisation, community and ticket.
   - This writes an operator event with the ticket, and a tenant audit row without the ticket. The ticket stays in the ops audit, as for the support reset in ADR 0023.
   - The ops service returns a one-time handoff code. It is random, single use, valid for 60 seconds and stored hashed.
   - The code is passed to the admin app in the URL **fragment**, never in a path or query, and never logged. The admin exchanges it on the auth hostname for the session's token.

3. **Lifetime.**

   The session is bound to the operator's ops session family, so the ops console's 15-minute rotation keeps it alive. Its token expires with that family's absolute expiry, at most eight hours from the operator's sign-in. It has no refresh.

   The session ends at the first of these:
   - the operator chooses **End session**;
   - the operator's ops session ends (sign-out, expiry or revocation);
   - the operator's grant is revoked.

   Every request re-checks the operator session and the operator's active grant, so ending either ends the admin session at once. The token is held in the admin tab's `sessionStorage` only.

4. **Permissions.**
   - In A7a, every operator role gets the same fixed permission set. It is the community admin's catalogue less every key that reads sensitive data or manages users and roles.
   - No operator adds or invites users, creates roles or gives roles in A7a.
   - The organisation's entitlements still apply.

5. **Audit.**
   - Every write by a support session writes its usual audit rows with `actor_kind = 'support'` and the operator's user id.
   - It also writes one `support.session.action` row naming the route, so nothing an operator does is unrecorded, even on a route that does not audit staff.
   - Start and end write `support.session.started` and `support.session.ended`.

6. **Children.** No opted-in route returns anything about a minor. ADR 0017 holds unchanged: support operators never read a minor's details.

   The project owner decided on 2026-12-14 that bulletins, notices and events hold no children's details. Children's details live only in contacts and form submissions, and both stay closed to support sessions. So the content screens opted in here are not an exception to rule 4, unlike the support requests in ADR 0032.

   This is a rule about what staff put in that content, not something the product can enforce. If an operator ever finds a child's details in a bulletin, notice or event, they don't copy or repeat them, and they tell the community through the ticket. The support runbook says so.

7. **Residency.** An admin session counts as a grant under AGENTS.md §1 rule 1. An operator outside Australia may see the personal data that the opted-in screens show, for that community, for the session's life. In A7a those screens hold community content and settings, not people records.

## Consequences

- §11.4's four steps (in-product approval, time box, module scope) are replaced for operator access. Break-glass is unchanged.
- An operator can do a community's content and settings work on day one, with nothing sensitive reachable. People, families, groups, RSVPs, donors and users wait for A7b.
- A new tenant route is closed to operators until someone adds it to the list. The test fails if any route outside the list accepts a support token.
- Communities are not told when a session starts, by the owner's decision. The client terms need a clause that Community Hub staff may access a community to handle its requests. This is the project owner's step, outside the build.
- The community's audit log records every session and action. There is no audit log screen in the admin yet, so a community sees it only on request until one is built.
- **Verified on the staging hostname on 2026-12-26,** in the milestone proof `day-one-proof`: started from the organisation's page, the banner showed, every people screen stayed closed, and it ended.

## Alternatives

- **Build §11.4 as written.** Rejected by the project owner on 2026-12-06: approvals and time boxes slow support for small parishes.
- **Impersonate a real staff user.** Rejected: actions would be attributed to the wrong person, and the operator would inherit that user's sensitive permissions.
- **Mask in one response filter.** Deferred to A7b: a filter that misses a field leaks it, and refusal is safe while masking is designed per screen.
- **Put the token in the URL query or path.** Rejected: §1 rule 5 and server logs. The fragment never reaches a server.
