# Plan: Ops console data gaps (A18)

Spec: docs/specs/2026-12-15-ops-data-gaps.md
Status: approved (2026-12-15, Abdus Salam)
Branch: feat/2026-12-15-ops-data-gaps

Sensitive chunk: authentication (operator enrolment and roles) and billing. Full form, second review required.

Migration wave: expand only (`0047_ops_data_gaps`). Nothing is dropped or narrowed.

Rollback: revert the pull request. The migration adds a nullable column, an index, a definer function and one action to three checks; old code ignores all of them. Role rows added by Change roles are ordinary active grants (activated, with an unusable code hash) and stay valid under old code.

Every task: test first (RED), the minimum code (GREEN), `pnpm gate` at concurrency 2, one commit with only the task's files, `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. Report to `.superpowers/sdd/task-N-report.md`, never under `docs/plans/`.

## Task 1: Docs and ADR

Files: `docs/adr/0037-operator-enrolment-links-and-role-changes.md` (status accepted with the approval date); `architecture.md` §11.4 (one paragraph: emailed enrolment link and role changes, linking ADR 0037); `docs/adr/0028-operators-in-the-ops-console.md` (one line under D3: "Partly superseded by ADR 0037 for Send a new enrolment link"); `docs/ops-console.md` (a "Built (A18…)" block, and remove the not-built lines for these items); `docs/runbooks/ops-operator.md` (Use the console first: Change roles, Send a new enrolment link); `docs/work-split.md` row A18 (spec, plan, ADR 0037 partly superseding ADR 0028 D3, In progress, needs production SES for the link, email sent from Sydney, proof slot: the next milestone with A14, A7a and A6b, second review required).

Test: Prettier and traceability pass.

Rule: docs only; no decision changed beyond ADR 0037.

## Task 2: Migration 0047 and schema

Files: `packages/db/drizzle/0047_ops_data_gaps.sql` and its snapshot and journal; `modules/core/tenancy/db/schema.ts` (`created_at`); `modules/core/identity/db/schema.ts` (the index; `enrolment_link_sent` in `operator_events_action`, `operator_events_ticket` and `operator_events_actor`, each restated in full from the current `schema.ts`); the support schema or migration for `app.support_inbox_counts()`; db tests.

Tests (in `packages/db`, fresh database):

- `created_at` is null for every organisation that existed before the migration (including one with `community_create` events) and is set to now for a row inserted after it.
- An `enrolment_link_sent` row without a ticket or without an actor is refused; one with both is accepted; an actor equal to the subject is refused.
- The partial index exists and, with `set local enable_seqscan = off`, `explain` on an organisation-filtered audit query uses it.
- `app.support_inbox_counts()` returns only `status` and `count`, counts across two organisations, is owned by `migrator`, and a role other than `app` (for example `platform`) cannot execute it (permission denied).
- `drizzle-kit generate` reports no drift.

Must-fail: drop `enrolment_link_sent` from `operator_events_action` and see the accept test fail; grant execute to PUBLIC and see the permission test fail.

Rule: §1 rule 2: no `app` table added; the definer function pins `search_path` and returns no row data.

## Task 3: Directory billing and created date

Files: `packages/contracts/src/ops.ts` (directory and organisation get); `modules/core/tenancy/infrastructure/directory.ts` and organisation read (`createdAt`); `modules/core/billing/public/` (a read of billing state, plan and quantity for many organisations, by ID); `apps/api/src/ops-routes.ts` (directory), `apps/api/src/ops-community-routes.ts` (organisation get); `apps/ops/src/directory.tsx`, `apps/ops/src/organisation.tsx` (Created); their tests.

Tests:

- API: a `platform_admin` and a `platform_support` caller get `billing` on each row with the derived state; a `platform_security` caller gets rows with **no `billing` key** (the contract field is `.optional()`, and the test reads the raw JSON); an organisation with no account gets `billing: null` for permitted roles. `createdAt` is present for every role.
- UI: the Billing and Plan columns, the Billing filter and "N read-only" show for a permitted role and are absent for `platform_security`; the filter narrows rows; Created shows en-AU or "Not recorded".

Must-fail: build `billing` before the permission check (return it to every role) and see the `platform_security` test fail.

Rule: billing data only to `ops.billing.view` holders; cross-module access through `billing/public` only.

## Task 4: Current period, recent operator actions and audit filters

Files: `packages/contracts/src/ops.ts` (billing get `currentPeriodEnd`; audit body `organisationId`, `action`; `enrolment_link_sent` label); `modules/core/identity/infrastructure/operator-read.ts` (filters); `apps/api/src/ops-billing-routes.ts`, `apps/api/src/ops-operator-routes.ts`; `apps/ops/src/organisation-billing.tsx`, `apps/ops/src/organisation.tsx` (Recent operator actions panel), `apps/ops/src/audit.tsx` (Action select, organisation chip, the filter from the URL); their tests.

Tests:

- API: `organisationId` returns only events with that target, newest first, with the cursor; `action` returns only that action, and `action: signed_in` returns sign-ins even with routine off; an unknown action is a 400; both need `ops.audit.view`; `currentPeriodEnd` is returned for `ops.billing.view` and the route is still refused without it.
- UI: the panel shows 10 rows, the empty state and Retry; View all opens Audit with the organisation chip; the Action select filters; "Current period ends" and "No current period".

Must-fail: drop the `target_organisation_id` predicate and see the filter test fail.

Rule: filters in the POST body only (ADR 0028 point 8); no organisation ID in a URL path or query sent to the API (the console's own hash route may carry the opaque ID, as it does today).

## Task 5: Support counts and activity list

Files: `packages/contracts/src/ops-support.ts` (counts); `modules/features/support/infrastructure/` (counts read through the definer function); `apps/api/src/ops-support-routes.ts` (`/v1/ops/support/requests/counts`); `apps/ops/src/support-inbox.tsx` (tab counts), `apps/ops/src/support-request.tsx` (Activity); their tests.

Tests:

- API: counts need `ops.support.view` (403 without); every status is present, zero included; counts across two organisations add up.
- UI: tabs show counts; a failed counts load leaves the tabs and list working; counts refresh after answer and close; Activity lists created, replies by author kind, text removed, and closed, oldest first, with no message text.

Must-fail: remove the permission from the counts route and see the 403 test fail.

Rule: ADR 0032: the activity list shows no text and no names; the counts carry no row data.

## Task 6: Operators: Revoked status and Change roles

Files: `packages/contracts/src/ops.ts` (list status `revoked`, `revokedAt`, `includeRevoked`; roles body); `modules/core/identity/infrastructure/operator-read.ts` (revoked rows); `modules/core/identity/infrastructure/operator.ts` (`changeOperatorRolesAs`); `apps/api/src/ops-operator-routes.ts` (`/v1/ops/operators/roles`); `apps/ops/src/operators.tsx` (status filter, Revoked rows, Change roles dialog); their tests.

Tests:

- Identity: adding a role creates an active grant row (`activated_at` set, an unusable code hash that no code verifies against); removing one revokes only that role's grant, through a new per-role revoke, and the operator's other grant and their ops passkeys survive; on the next request the removed role's permission is refused; `granted` and `revoked` events carry the actor and the ticket; refusals `self`, `empty`, `unchanged`, `not_active`, D1 `forbidden_role` (a `platform_admin` adding or removing `platform_security`, or changing a target who holds it), D5 `last_holder`; two concurrent changes serialise on the roster lock.
- API: the passkey assertion is required (`fresh_required` without it); the ticket is validated; 403 without `ops.operators.manage`.
- List: a revoked operator appears only with `includeRevoked`, with `revokedAt`; an operator with a live grant never shows as revoked.
- UI: the filter, the Revoked rows, the dialog's ticked roles, each refusal's message, and the passkey step.

Must-fail: skip the D1 check and see the `forbidden_role` test fail; route the removal through the existing `revokeInTransaction` and see the "other role and passkeys survive" test fail; skip the passkey check in the route and see the `fresh_required` test fail.

Rule: ADR 0028 D1, D4 (no address anywhere) and D5; the roster lock first.

## Task 7: Send a new enrolment link

Files: `modules/core/identity/domain/` (an `OperatorEnrolmentMail` port), `modules/core/identity/infrastructure/operator.ts` (`sendEnrolmentLinkAs`); `apps/api/src/mail/ses-operator-enrolment-link.ts`; `apps/api/src/ops-operator-routes.ts` (`/v1/ops/operators/enrolment-link`); the API wiring; `apps/ops/src/operators.tsx` (the action), `apps/ops/src/enrol.tsx` (fill from the fragment, then clear it); their tests.

Tests:

- Identity: a new code and window on every pending grant row of the operator (open or closed window, one and two roles); the old code no longer verifies; the new one does; `enrolment_link_sent` with actor and ticket; refusals `already_enrolled`, `self`, D1 `forbidden_role`; a mail failure or a send over the 5-second timeout rolls back (old code still verifies, no event).
- Mail: the link is `<configured ops origin>/#/enrol?code=<code>`, with no `?` before the `#`, and its origin ignores the request's Host; the email has no other personal data than the recipient; the send uses the Sydney (`ap-southeast-2`) SES client.
- API: passkey required; the response has no code and no address; no log line contains the code (the test captures logs).
- UI: the enrol page reads the code from the hash router's search params (`createHashRouter`, `apps/ops/src/shell.tsx`), fills the field, and clears it with the router's replace navigation, so `location.hash` no longer contains it; the operators row shows "Enrolment link sent" and the failure message.

Must-fail: put the code in the query string and see the mail test fail; build the origin from the request Host and see that test fail; skip the fragment clear and see the enrol test fail; skip the D1 check and see `forbidden_role` fail; let the grant update commit before the send and see the rollback test fail.

Rule: ADR 0037; §1 rule 1 (SES in Sydney) and rule 5 (no address or code in logs or URLs sent to a server); secrets never logged.

## Task 8: Visual check and catalogue

Files: `docs/roadmap.md` (A18 done, snapshot), `docs/work-split.md` (A18 **Done**).

Before the commit: screenshots of the Directory, organisation page, Support inbox and request, Operators (filter, Change roles, enrolment link) and Audit, at 1280×900 and 375×812, light and dark, against a scratch mock API, looked at by the reviewer.

Test: Prettier and traceability pass.

Rule: the roadmap update is on this branch, not a follow-up.
