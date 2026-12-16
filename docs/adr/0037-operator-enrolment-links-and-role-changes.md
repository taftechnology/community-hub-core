# ADR 0037: Operator enrolment links by email, and role changes without re-enrolment

Status: accepted (2026-12-15, Abdus Salam)
Partly supersedes: ADR 0028 decision 6 (D3), for "Send a new enrolment link" only
Spec: `docs/specs/2026-12-15-ops-data-gaps.md`

## Context

ADR 0028 D3 makes the API generate the enrolment code, show it once to the granting operator, and have them hand it over by a private channel other than email. When that code is lost or its 24-hour window closes, the only way on is to revoke and grant again, and hand over a new code. Changing an enrolled operator's roles also means revoking and granting again, which sends them through enrolment a second time.

The ops console restyle listed "Send a new enrolment link" and "Change roles" as missing (row A18). The project owner decided on 2026-12-15:

- **O1.** Send a new enrolment link by email.
- **O2.** A role added to an enrolled operator works at once.

## Decision

1. **The emailed link.** `POST /v1/ops/operators/enrolment-link` works only on a grant that is pending (never enrolled), with its window open or closed. It needs `ops.operators.manage`, the acting operator's fresh passkey assertion with user verification, a ticket reference, and D1 (anything involving `platform_security` needs the actor to hold it). It is refused on yourself. Under the roster and per-user locks it:
   - generates a new code (as D3: 160 bits, Base32, stored only as its HMAC);
   - sets it and a new 24-hour window on every pending grant row of that operator, in one statement;
   - sends the operator, at the address on their account, through SES in Sydney, a link to the ops console enrol page with the code in the URL fragment;
   - writes `enrolment_link_sent` with the actor and the ticket.

   The send runs inside the transaction with a 5-second timeout. If it fails, the transaction rolls back and the grant keeps its old code and window. If the send succeeds and the commit fails, the emailed code was never stored and does not work; the operator sends again. The link's origin is the configured ops origin, never the request's Host. The API never answers the code or the address, and logs neither.

2. **The fragment.** The link carries the code only after `#`. Browsers do not send the fragment, so it never reaches CloudFront, the API or a log. The enrol page reads it, fills the code field, and replaces the address without it. Enrolment still needs the email one-time code and a passkey.
3. **The first grant is unchanged.** Grant still shows the code once, for a private hand-over. The emailed link is the way to replace a lost or expired code.
4. **Role changes.** `POST /v1/ops/operators/roles` sets an enrolled operator's role set. Each added role becomes an active grant at once: a row with `activated_at` set at grant time and an unusable code hash (the HMAC of random bytes never kept), so `operator_grants` needs no schema change. Each removed role's grant alone is revoked; the operator's other grants and passkeys stay. Roles are read again on every request, so the change applies on the target's next request. It needs the same permission, passkey and ticket as revoke, D1 and D5 (`last_holder`), and the roster lock. It is refused on yourself, on an empty set (use Revoke), on no change, and on a pending operator. It writes one `granted` or `revoked` event per role, each with the actor and the ticket.

## Consequences

- **The mailbox becomes enough to enrol, for this action.** Whoever controls the operator's mailbox while a link is live gets both the code and the email one-time code, and can register their own passkey. This is the cost of O1. It is bounded:
  - only an operator with a passkey and a ticket can send a link;
  - it goes only to the address on the account;
  - it stays valid until the operator finishes enrolling or 24 hours pass, and each use needs a new email one-time code;
  - it is in the audit.

  An operator who enrols from a link they did not expect is visible in the operator list, and can be revoked.

- **A second operator identity can gain roles without enrolment.** This is already accepted in ADR 0028 for grants. D1 still stops a `platform_admin` reaching `platform_security`.
- **The send holds the roster lock for up to 5 seconds while SES answers,** so other operator changes wait behind a slow send. Accepted: sends are rare.
- **A removed role applies on the next request,** because roles are read again on every request; no session keeps stale roles.
- **Rollback.** Revert the pull request. The migration adds an action to three checks, an index, a nullable column and a function; old code never writes the new action, and role rows added by Change roles are ordinary active grants to old code.

## Alternatives considered

- **Issue a new code, shown once, private hand-over (keeps D3).** It was recommended, and declined by the owner (O1) because the hand-over is the slow step.
- **The code in a query string.** Rejected: query strings reach server and CDN logs. §1 rule 5 covers personal data, and a credential deserves the same treatment.
- **Added roles pending until a new enrolment (O2 alternative).** Declined: the operator already proved who they are with a passkey, and the actor's passkey and ticket gate the change.
