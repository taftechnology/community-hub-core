# Spec: Ops console data gaps (A18)

Slug: ops-data-gaps
Status: approved (2026-12-15, Abdus Salam); amended 2026-12-15 after the PR reviews (link validity wording)
Architecture refs: §11.4 (operators), §10.2 (billing), §14.5; ADR 0028 (operators in the ops console), ADR 0032 (support requests), ADR 0036 (special pricing); `docs/specs/2026-12-13-ops-console-restyle.md` (lines 33–43, the out-of-scope list this chunk builds); owner decisions 2026-12-15 (O1: an enrolment link is emailed; O2: an added role works at once)

## Problem

The ops console restyle showed nine things the API did not return, so they were left out. Operators today cannot:

- see in the Directory which organisations are read-only, trialling or past due, or filter by billing state;
- see when an organisation was created, or when its current billing period ends;
- see what operators recently did to one organisation without scrolling the whole audit;
- see how many support requests wait in each status;
- see the history of one support request;
- see operators whose access was revoked;
- change an enrolled operator's roles without revoking them and granting again with a new code;
- get a new enrolment code to a new operator whose code was lost or expired without revoking and granting again;
- filter the audit by action.

## Scope

In: the nine items above, each in the API, contracts and the ops console, and one migration.

Out:

- Audit date filters (not in A18).
- A per-request list of operator events on a support request (operator events carry no support request ID; the activity list is built from the request and its messages).
- A stored billing period start (Stripe holds it; the console shows the period end).
- Emailing the code on the first grant. The first grant still shows the code once (ADR 0028 D3). The emailed link is for "send a new enrolment link".
- Two-person rules for operator changes.

## Behaviour

### 1. Directory: billing columns and filter

- For an operator who holds `ops.billing.view` (`platform_admin`, `platform_support`), each Directory row shows **Billing**, the existing derived state (`deriveState`) with the admin's labels: Active, Past due, Grace period, Read-only, Invoiced, Not set up and **Plan** (plan name and community count), plus **Created** (see 2).
- A **Billing** filter (All, and each state) sits beside the type and status filters, and filters the loaded rows the same way they do.
- Above the table: "N read-only" when N > 0, linking to the filter.
- A `platform_security` operator sees no billing column, no billing filter and no read-only count, and the API never sends them billing fields.
- An organisation with no billing account shows "Not set up".

### 2. Organisation page: created date and current period

- Details show **Created** with the date (en-AU, for example "3 Dec 2026"). Every organisation that exists before this chunk shows "Not recorded": no record gives a reliable creation date (a `community_create` event can be a later community of an existing organisation, and implicit organisations write no event).
- The Billing panel's terms show **Current period ends** with the date, for an operator with `ops.billing.view`, when Stripe has given one. No period shows "No current period".

### 3. Organisation page: recent operator actions

- A **Recent operator actions** panel shows the latest 10 operator events whose target is this organisation: time, action label, operator ID (12 characters) and ticket reference.
- **View all in Audit** opens Audit filtered to this organisation.
- Empty state: "No operator actions on this organisation yet."
- Load failure: the panel shows the message and **Retry**; the rest of the page still works.
- Shown to every role that holds `ops.audit.view` (all three).

### 4. Support: counts on the status tabs

- Each status tab shows its count, for example "Open 4".
- Counts load with the list and refresh after an answer or close. A failed count load shows the tabs without counts, and the list still works.

### 5. Support request: activity list

- The side panel gains **Activity**, oldest first, built from what the open route already returns:
  - "Sent by the community" (created time);
  - each message after the first, "Reply from the community" (`author: staff`) or "Answer from Community Hub support" (`author: support`);
  - "Text removed by support" where a message or the subject was removed;
  - "Closed" (closed time).
- It shows no names and no message text.

### 6. Operators: Revoked status

- The list adds operators whose last grant is revoked and who have no live grant, with status **Revoked** and the revoked date.
- A status filter (All, Active, Pending, Window closed, Revoked) defaults to All except Revoked; Revoked shows only on request.
- A revoked row offers **Grant** (the existing grant dialog, prefilled with nothing but the user ID context; the address is still typed, per ADR 0028 D4).

### 7. Change roles

- An **active** (enrolled) operator's row offers **Change roles**: checkboxes for the three roles, the current set ticked, a ticket reference, and a passkey check.
- Added roles work at once (O2). Removed roles are revoked at once. Roles are read again on every request (`ops-guard.ts`), so the change applies on the operator's next request without ending their session. Their passkeys and their other grants are kept.
- Refused, with the reason shown:
  - on yourself (`self`);
  - with no role left (`empty`: use Revoke);
  - when nothing changes (`unchanged`);
  - when `platform_security` is added or removed, or the target holds it, and the acting operator does not hold it (D1, `forbidden_role`);
  - when it would leave no active `platform_security` or `platform_admin` holder (D5, `last_holder`);
  - on a pending or window-closed operator (`not_active`: use Send a new enrolment link).
- It writes one `granted` event per added role and one `revoked` event per removed role, each with the actor and the ticket.

### 8. Send a new enrolment link

- A **pending** or **window closed** operator's row offers **Send a new enrolment link**, with a ticket reference and a passkey check.
- It issues a new enrolment code and a new 24-hour window on every pending grant row of that operator, in one statement (the old code stops working), and emails the operator, at the address their account holds, a link to the console's enrol page with the code in the URL fragment (`#/enrol?code=…`). The fragment never reaches a server or a log.
- The enrol page fills the code from the fragment, then removes it from the address bar. Enrolment is otherwise unchanged: the email one-time code and the passkey are still needed.
- The console says "Enrolment link sent" and never shows the code or the address.
- The send runs inside the transaction, under the locks, with a 5-second timeout. If it fails or times out, the transaction rolls back: the grant keeps its previous code and window, no event is written, and the console says "The email could not be sent. Any link that arrives will not work. Send again." (a timed-out send may still have been delivered) If the send succeeds but the commit then fails, the emailed code was never stored and the link answers "This code is not valid"; the console shows the error and the operator sends again.
- The link's origin comes from the service's configured ops origin, never from the request's Host header.
- There is no cool-down between sends: each needs a passkey and a ticket, and each is in the audit.
- Refused on an active operator (`already_enrolled`), on yourself (`self`), and under D1 (`forbidden_role`).
- It writes an `enrolment_link_sent` event with the actor and the ticket.

### 9. Audit: action filter

- An **Action** select (All, and each action label) beside the ID filter. Choosing one shows only that action. An explicit action overrides the routine checkbox, so choosing "Signed in" shows sign-ins. With All, routine sign-ins and sign-outs follow the checkbox as today.
- The organisation filter from 3 shows as a removable chip ("Organisation 1a2b3c4d5e6f ×").

## Data

Migration `0047_ops_data_gaps`, expand only:

| Change                                                                                                                                                                                        | Classification             | Notes                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform.organisations.created_at timestamptz null`                                                                                                                                          | operational (not personal) | Added nullable with no default, so existing rows stay null ("Not recorded"); the default `now()` is set in a second statement, for new rows only. No backfill.                                                                                |
| Partial index on `identity.operator_events (target_organisation_id, occurred_at desc, id desc) where target_organisation_id is not null`                                                      | —                          | For 3.                                                                                                                                                                                                                                        |
| `identity.operator_events` checks: `enrolment_link_sent` added to `operator_events_action`, `operator_events_ticket` and `operator_events_actor`                                              | —                          | Each check is restated in full from the current `schema.ts`, not from an older migration. `granted` and `revoked` already allow an actor. The new action has no target organisation, community or subject key, so those checks are unchanged. |
| No change to `identity.operator_grants`                                                                                                                                                       | —                          | A role added by Change roles is a grant row with `activated_at = granted_at = enrolment_expires_at = now()` and the HMAC of 32 random bytes that are never kept or shown, so it has no usable code and the NOT NULL columns stay.             |
| `app.support_inbox_counts()` SECURITY DEFINER, `search_path` pinned, owner `migrator`, `REVOKE ALL … FROM PUBLIC`, `GRANT EXECUTE … TO app`, exactly as `app.support_inbox` in migration 0038 | —                          | For 4. Reads across tenants and returns only `(status, count)`.                                                                                                                                                                               |

No encrypted column is added or queried. No column holds personal data.

## Rules touched

- **Permissions:** directory billing fields need `ops.billing.view`; the period needs `ops.billing.view`; recent actions and the audit filters need `ops.audit.view`; counts need `ops.support.view`; the activity list rides on opening a request (`ops.support.answer` and a passkey, as today); Revoked status needs `ops.operators.view`; Change roles and Send a new enrolment link need `ops.operators.manage`, a fresh passkey assertion with user verification, a ticket, D1 and (for Change roles) D5, decided in the identity module under the roster lock.
- **Authentication:** an emailed enrolment link (ADR 0037, which supersedes ADR 0028 D3 for this action only). Roles change without re-enrolment.
- **Residency:** the email goes through the Sydney SES client (`ap-southeast-2`), asserted by a test. The operator's address is read inside the regional service and never returned, logged or put in a URL.
- **Children:** none.

## Contracts

All in `packages/contracts/src/ops.ts` and `ops-support.ts`:

- `POST /v1/ops/directory`: each organisation gains `createdAt: string | null` and an optional `billing: { state, planLookupKey, quantity } | null`. The key is present only for `ops.billing.view` holders (`null` when there is no account) and absent for everyone else.
- `POST /v1/ops/organisations/get`: gains `createdAt: string | null`.
- `POST /v1/ops/billing/organisations/get`: gains `currentPeriodEnd: string | null`.
- `POST /v1/ops/audit/events`: body gains `organisationId?: uuid` and `action?: OperatorAction`.
- `POST /v1/ops/support/requests/counts` (new, `ops.support.view`): `{ counts: Record<SupportStatus, number> }`, every status in `SUPPORT_STATUSES` present, zero included.
- `POST /v1/ops/operators/list`: status gains `revoked`, with `revokedAt`; body gains `includeRevoked?: boolean`.
- `POST /v1/ops/operators/roles` (new): `{ userId, roles, ticketReference, assertion }`.
- `POST /v1/ops/operators/enrolment-link` (new): `{ userId, ticketReference, assertion }`.
- `OPERATOR_ACTION_LABELS` gains `enrolment_link_sent`.

No event, entitlement key or website collection changes.

## Risks

- **Billing data reaching `platform_security`.** The route builds the billing fields only after checking `ops.billing.view`; a must-fail test asserts no `billing` key for that role.
- **An emailed link is weaker than a private hand-over.** Anyone who controls the operator's mailbox gets both the code and the email one-time code, and can register their own passkey. Accepted by the owner (O1, ADR 0037). Bounded: the link is sent only on an operator's request with a passkey and a ticket, only to the address on the operator's account, it stays valid until the operator finishes enrolling or 24 hours pass, and each use needs a new email one-time code, and the event is in the audit. The first grant still uses the private hand-over.
- **The code in a URL.** It is only in the fragment, which browsers do not send; the enrol page reads it from the hash router's search params and clears it with the router's replace navigation. Tests assert the link has no `?` before the `#` and that the page clears the code.
- **Change roles racing a revoke or recover.** It takes the roster lock and the per-user lock first, like grant and revoke.
- **Removing one role must not remove the others.** The existing revoke path revokes every grant and deletes the ops passkeys. Change roles uses its own per-role revoke, and a test asserts the remaining role and the passkeys survive.
- **A removed role in a live session.** Roles are read again on every request, so the next request is refused; a test asserts it.
- **Counts across tenants.** The definer function returns counts only; tests assert its result has no other column and that a role other than `app` cannot execute it.
- **Created dates start now.** Existing organisations show "Not recorded" instead of a wrong date.

## Laravel parity

None replaced. These are ops console screens; Laravel has no operator console (see `docs/specs/2026-12-06-ops-operators.md`, Laravel parity).

## Out-of-band

- ADR 0037 records O1 and O2 and partly supersedes ADR 0028 D3.
- No new subprocessor: SES already sends operator one-time codes.
- No resource billed by the hour or the month.
- Production SES must be live before the link works in production (already on the go-live list).
- Staging verification: covered by the next milestone proof (with A14, A7a and A6b).
