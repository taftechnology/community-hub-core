# Plan: Support requests in the ops console

Spec: docs/specs/2026-12-12-ops-support-requests.md
Status: approved (2026-12-12, Abdus Salam)

Branch `feat/2026-12-12-ops-support-requests` from `origin/main`. One commit per task, test first, `pnpm gate` before each report. Migration wave: **expand only** (`0038` widens three checks, drops `NOT NULL` on two ciphertext columns, adds four nullable columns, two triggers, three definer functions, one definer read policy and column grants; nothing is dropped or narrowed, and no row exists in any environment because the feature has always been off). No crypto, key or `core/access` change. Docker: only one run at a time uses the test database.

Rollback: revert the merge **before any request is answered or any text removed**. Until then `0038` is harmless to B3b's code (it never writes the new columns, statuses or author kind). After that, B3b's reads refuse those rows (`openSubject` throws on a null subject; its schemas refuse `answered`, `operator` and null text), so roll forward instead. The staging var file change does nothing until an unpark; reverting it turns the switch off again at the next apply.

Approval: the project owner answered O1 to O5 (all as recommended) and approved the spec and plan on 2026-12-12. Implementer: Claude Sonnet sub-agents, one per task (the Cursor agent is signed out).

Security-relevant settings and their must-fail checks (each implementer runs the named source change once, sees the named test fail, restores the source and reports it; the weakened tree is never committed):

| Setting (spec section)                                        | Test that pins it                                                                        | Source change that must make it fail                          |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Definer functions refuse a tenant scope (Data)                | Task 1 migration test "inbox raises with app.org_id set"                                 | delete the scope guard from `app.support_inbox`               |
| Only `app` executes the functions (Data)                      | Task 1 privilege test                                                                    | `GRANT EXECUTE ... TO platform`                               |
| The inbox returns no ciphertext (Data)                        | Task 1 test on the function's result columns                                             | add `subject` to the `RETURNS TABLE`                          |
| Removal is one-way (Data)                                     | Task 1 trigger tests                                                                     | drop the `BEFORE UPDATE` trigger on messages                  |
| The community comes from the server, not the client (Risks)   | Task 4 "request id with another organisation's id is 404"                                | use a `communityId` from the body instead of `support_locate` |
| Passkey before open (D2)                                      | Task 4 "open without a valid assertion is 403 fresh_required, no audit row, no text"     | skip `verifyAssertionAndRecheck` in `open`                    |
| Passkey before answer, close and remove text (D2)             | Task 4, one test each: "no valid assertion is 403 fresh_required and nothing is written" | skip `verifyAssertionAndRecheck` in that route (three runs)   |
| Only the ops route reaches the inbox functions (Risks)        | Task 4 import-boundary test                                                              | import `@community-hub/support/ops` from `support-routes.ts`  |
| Operator events need a ticket and both targets (Data)         | Task 1 check tests                                                                       | leave `support_request_open` out of `operator_events_ticket`  |
| `platform_security` cannot open (O2)                          | Task 4 permission test                                                                   | add `ops.support.answer` to `platform_security`               |
| Switch off answers 404 first (D7)                             | Task 4 "every ops support route is 404 while off, before Origin"                         | move the switch check after the Origin check                  |
| Staff never see the operator's id (D6)                        | Task 5 "tenant get carries no operator id"                                               | return `author_user_id` in the tenant `get` message           |
| Staff remove only their own text (Behaviour)                  | Task 5 "staff remove-text on a support message is 404"                                   | drop the `author_kind = 'staff'` predicate                    |
| Staging var maps to the env value, prod stays off (Contracts) | Task 8 `terraform test` asserts                                                          | map the variable to `"true"` unconditionally                  |

## Task 0 — commit the approved spec and plan

Files: `docs/specs/2026-12-12-ops-support-requests.md`, `docs/plans/2026-12-12-ops-support-requests.md` (plain `Status: approved (date, Abdus Salam)` lines).
Test: `pnpm exec prettier --check` on both; the branch name matches `feat/2026-12-12-ops-support-requests`; slugs identical.
Rule: no branch before approval (AGENTS §5); the commit holds only these two files.

## Task 1 — migration 0038, schema and manifest

Files: `packages/db/drizzle/0038_support_operator.sql` (generated DDL, then hand-written SQL appended as in `0036` and `0033`), `packages/db/drizzle/meta/0038_snapshot.json`, `meta/_journal.json`, `modules/features/support/db/schema.ts`, `modules/features/support/module.manifest.ts`, the module's migration integration test, `modules/core/identity` operator-events check (SQL in the same migration; the `PlatformOperatorAction` union in `modules/core/identity/infrastructure/operator.ts:63`).

Changes: the status check `open, answered, closed`; `author_kind` check `staff, operator`; `subject` and `body` nullable; `subject_removed_at`, `subject_removed_by_kind`, `removed_at`, `removed_by_kind` with their agreement checks; column grants to `app`; the two `BEFORE UPDATE` triggers (functions `OWNER TO migrator`, `SET search_path = pg_catalog, app`); `support_requests_definer_read` (`FOR SELECT TO migrator USING (true)`); `app.support_inbox`, `app.support_find`, `app.support_locate` in the `app.user_role_communities` pattern (raise if `app.org_id` or `app.community_id` is set; `REVOKE ALL FROM PUBLIC`; `GRANT EXECUTE TO app`); `identity.operator_events`: the four `support_*` actions added to `operator_events_action`, `operator_events_ticket`, `operator_events_target_organisation` and `operator_events_target_community` (drop and re-add each, as `0034`), and to `PlatformOperatorAction`, `PLATFORM_ACTIONS`, `ORGANISATION_TARGET_ACTIONS`, `COMMUNITY_TARGET_ACTIONS` and `PLATFORM_TICKET_ACTIONS` in `modules/core/identity/infrastructure/operator.ts`.

Test first:

- applies on an empty database and on one at `0037`;
- checks: `answered` and `operator` now accepted; `subject` null with a null `subject_removed_at` refused, and the reverse; the same for `body`; `*_removed_by_kind` outside `staff`, `operator` refused;
- triggers: as `app` under scope, set `body` back to ciphertext after removal (refused), clear `removed_at` (refused), overwrite a live `body` with other ciphertext (refused), set `body` null with the marker (accepted); the same three for `subject`;
- privileges: `app` holds exactly the new column updates; `platform`, `identity` and `PUBLIC` have no privilege on either table and cannot execute any of the three functions (`has_function_privilege`); `app` can;
- functions: called with `app.org_id` set they raise; unscoped, `support_inbox` returns rows of two organisations and three communities ordered `updated_at desc, id desc`, honours the status filter and the `(updated_at, id)` cursor, caps the limit at 26; its result columns are exactly the spec's list (no `subject`); `support_find` matches the exact reference only and returns both organisations' rows when two hold it; `support_locate` returns the community for the right organisation and no row for another organisation's id;
- RLS unchanged: the B3b three-scope test still passes for the new columns;
- manifest lists the four new columns as `internal`; `schema-rls` passes;
- `operator_events`: each new action is accepted with a ticket, an organisation and a community; refused without the ticket, without the organisation and without the community; the existing actions' rules are unchanged (one row per existing action still passes).

Rule: expand only; no ciphertext in any definer result; `org_id`, RLS and FORCE RLS untouched.

## Task 2 — support module: operator and removal functions

Files: `modules/features/support/infrastructure/inbox.ts` (new `inboxList`, `inboxFind`, `locateRequest` taking an unscoped `AppTransaction`), `modules/features/support/ops/index.ts` and the `./ops` entry in the module's `package.json` (the only export of those three), `modules/features/support/infrastructure/requests.ts` ( `operatorGetRequest`, `operatorAddMessage`, `operatorCloseRequest`, `removeText` taking a scoped one; `addMessage` accepts `answered` and sets `open`; `getRequest` and `listRequests` return author, removed markers and nullable text), `domain/error.ts` if a code is needed, `domain/cursor.ts` (an inbox cursor over `(updated_at, id)`), `public/index.ts` (exports and the audit declarations `support.request.opened_by_support`, `support.request.answered`, `support.text.removed`), tests (`requests.integration.test.ts`, domain tests).

Behaviour: `operatorAddMessage` seals with `sealCommunityField` (label `support.request_messages.body`, row id = message id), `author_kind = 'operator'`, `author_user_id` = operator id, sets `answered` and `updated_at`, under `select ... for update`; refuses `closed` with `request_closed`. `removeText` takes `{ actor: "staff" | "operator", userId, target }`: for `staff` it requires `created_by_user_id = userId` and, for a message, `author_kind = 'staff' and author_user_id = userId`; it writes null and the marker from `now`; text already removed is a no-op that reports `alreadyRemoved`. Operator reads open each live value with `openCommunityField`; removed values are not opened.

Test first: tenant isolation (an operator read scoped to community A1 cannot see A2's or B1's request), the status transitions (answer → `answered`, staff follow-up → `open`, close from either side, anything on `closed` → `request_closed`), the race (answer and close in parallel transactions: one wins, the other sees `closed` or lands first), staff removal of a support message or a colleague's message → `not_found`, removal with a `messageId` of another request in the same community → `not_found` (staff and operator), removal is idempotent, the AAD binds the row (a body copied to another message id fails to open), a community with no key opens nothing and creates nothing.

Rule: nothing filters, sorts or aggregates `subject` or `body`; the encrypted-column lint passes.

## Task 3 — contracts

Files: `packages/contracts/src/ops-support.ts` (new; export path `@community-hub/contracts/ops-support` in `package.json`), `packages/contracts/src/support.ts` (list, get and reply changes; `supportRemoveTextBody`), `packages/contracts/src/ops.ts` (`me` gains `supportRequests`), contract tests.

Test first: strict bodies (an extra `communityId`, `userId`, `authorKind` or `status` in any ops or tenant body is refused); `reference` in `find` normalises spaces, dashes and case to the canonical form and refuses anything that is not 12 characters of the reference alphabet; `message` caps (5,000 code points, control characters); `target` accepts exactly the two shapes; response schemas parse the spec's examples, and the tenant `get` message has no user-id field.

Rule: no personal data in any path or query; the ticket pattern still matches every reference.

## Task 4 — ops API routes, permissions and the answer email

Files: `apps/api/src/ops-support-routes.ts` (new, mounted from `ops-routes.ts` as the other `ops-*-routes.ts`), `apps/api/src/ops-routes.ts` (`DEFAULT_OPS_PERMISSIONS` gains `ops.support.view` and `ops.support.answer` for `platform_support` and `platform_admin`; `me` gains `supportRequests`), `apps/api/src/gate.ts` (`largeBody: "support"` accepted on `/v1/ops/support/requests/answer`), `apps/api/src/server.ts` (apply `SUPPORT_BODY_MAX_BYTES` on the ops hostname for that route only), `modules/features/support/domain/support-mail.ts` (`kind: "received" | "answered"`), `apps/api/src/mail/ses-support-receipt.ts` (the answered text), `apps/api/src/support-routes.ts` (pass `kind: "received"`), `apps/api/src/index.ts` (wiring), `apps/api/src/__snapshots__/production-routes.txt`, `apps/api/src/index.test.ts`, tests (`ops-support-routes.integration.test.ts`, mail adapter test).

Order in every route (spec Rules touched): switch → Origin → operator session and permission → strict body → (open, answer, close, remove text) passkey assertion and role re-read → `support_locate` (404 if no row) → `recordPlatformOperatorEvent` → one `withAppTransaction({ orgId, communityId })` doing the repository call and the tenant audit row (`actorKind: "support"`) → (answer) the email after commit via the sender's `readUserEmails`.

Test first: each permission per role (security gets 403 on all seven, support and admin pass); the switch-off 404 comes before an Origin failure; a request id paired with another organisation's id is 404 and writes no operator event; open with a bad assertion is 403 `fresh_required` with no operator event, no tenant audit row and no text; a successful open writes one operator event and one `support.request.opened_by_support` row with ids only (assert no text, name or address in either row and in the captured logs); answer sets `answered`, writes the events, sends exactly one email with the reference only, and still answers 201 when the mail adapter throws; answer on closed is 409 `request_closed`, leaves the `support_request_answer` operator event (the attempt) and writes no message or tenant row; an open whose tenant audit insert fails (injected) returns 500 and no text; a 5,000-code-point answer on the ops hostname is 201 and a 32,769-byte body is 413; another ops route on the ops hostname still refuses a 4,097-byte body; remove text with a `messageId` of another request in the same community is 404 at the route and writes no tenant row; the import-boundary test (only `ops-support-routes.ts` imports `@community-hub/support/ops`, and no other file names `support_inbox`, `support_find` or `support_locate`); remove text purges and audits once, then 204 with no new row; the list cursor pages 25; find returns both organisations' matches; every answer has `Cache-Control: private, no-store`; the route snapshot gains the seven ops routes, reviewed.

Rule: the `platform` checkout is not used for any support read; text is read only inside the scoped `app` transaction.

## Task 5 — tenant API: remove text and the changed answers

Files: `apps/api/src/support-routes.ts` (`/v1/support/requests/remove-text`, `billing: "exempt"`, same session, grant and 404 rules and denial rows as `close`; `list` and `get` shapes; `reply` on `answered`), `apps/api/src/__snapshots__/production-routes.txt`, `apps/api/src/index.test.ts`, `apps/api/src/support-routes.integration.test.ts`.

Test first: remove text on own subject and own message → 204 and one `support.text.removed` row (`actorKind: "user"`); on a support message or a colleague's request → 404 (denial row per B3b rules); allowed while the community is read-only (no 402) and suspended (no 423), which also confirms that `billing: "exempt"` skips the suspension check (if it does not, the implementer stops and reports); `get` shows `author: "support"` for an operator message with no operator id anywhere in the body; reply on `answered` → 201 and status `open`; the switch still turns the new route off.

Rule: B3b's sender-only rules unchanged; every other staff write keeps the billing guard.

## Task 6 — admin screens

Files: `apps/admin/src/help-support.tsx`, `apps/admin/src/support-request.tsx`, `apps/admin/src/support-api.ts`, their tests.

Test first (Testing Library and axe): the Answered badge; "Subject removed"; thread labels "You" and "Community Hub support"; removed text lines; Remove text appears only on own text that still exists, opens the dialog, calls the route, updates the thread and keeps focus on the entry's heading; Remove text is shown while read-only or suspended; a follow-up on an answered request shows Open afterwards; axe has no violations in each state.

Rule: WCAG 2.2 AA; `packages/ui` components only; no new menu item.

## Task 7 — ops console screens

Files: `apps/ops/src/support-inbox.tsx`, `apps/ops/src/support-request.tsx`, `apps/ops/src/support-api.ts` (new), `apps/ops/src/shell.tsx` (routes and the nav item, gated on `ops.support.view` and `me.supportRequests`), tests.

Test first: nav hidden for `platform_security` and while the switch is off; the inbox default filter, the other filters, Load more, Find (normalised input, no match, two organisations); the name-or-slug fallback; Show request runs the passkey step and shows the thread, and a refused step shows the error with no text; text is not kept after leaving the page; Answer, Close and Remove text each run the passkey step and update the screen; 404, 409 and 5xx states; axe has no violations in each state.

Rule: WCAG 2.2 AA; `packages/ui`; no text in the URL, the page title or storage.

## Task 8 — Terraform switch and the local stack

Files: `infra/modules/aws-ingress/variables.tf` and `main.tf` (`support_requests_enabled` bool, default `false`, the env entry), `infra/regions/au/variables.tf` and `main.tf` (pass it), `infra/regions/au/env/staging.tfvars` (`support_requests_enabled = true`), the region or module `terraform test` file, `tooling/local-stack/src/server.ts` (`SUPPORT_REQUESTS_ENABLED: true`).

Test first: `terraform test` asserts the container environment holds `SUPPORT_REQUESTS_ENABLED = "true"` with the variable true and `"false"` with it false (run in a scratch probe with `override_during = plan` on 2026-12-12 before this plan was sent, per AGENTS §4: a copy of `aws-ingress` with the variable and two `run` blocks built from `proof_inbox_domain_into_task` passed 2 of 2, and mapping the value to `"true"` unconditionally failed the default-off run, 1 of 2; both logs and the probe source's SHA-256 go in the pull request's review record; the pass run was repeated from the restored source after the re-check); `terraform fmt`, `validate` and `tflint` pass; the staging var file still has `enable_database = false`, `desired_count = 0` and no `service_image`; `prod.tfvars` does not mention the variable; the local-stack test sees the support routes answer.

Rule: no apply; staging stays parked; production stays off (O3).

## Task 9 — docs and catalogue

Files: `AGENTS.md` §1 rule 4 (the O1 wording, exactly as approved in the spec), `docs/adr/0032-support-requests-operator-read.md` (new: O1 to O4, the read path, the definer boundary, the exception to ADR 0027 for staff removal while suspended (O5), the inbox residual (O4), the rollback note), `docs/adr/0031-support-requests.md` (a status note on point 15 pointing to 0032), `docs/adr/0017-childrens-data-access.md` (a status note on point 4), `architecture.md` §11.4, §12.1, §12.3, §12.4, architecture §6.4 (the move tool's table list keeps both support tables; the new columns move with their rows), `docs/ops-console.md` (what exists today, a Support requests area, and the O1 and O4 exceptions in "Rules every ops chunk keeps" and "Not in the ops console"), `docs/runbooks/ops-support-requests.md` (new: open, answer, close, remove text; what to do on finding a child's details; turning production on after the proof), `docs/roadmap.md` (Help & Support and the A16 row done, snapshot), `docs/work-split.md` (A16 done).

Test: `pnpm exec prettier --check` on every changed file; the docs-only paths are not the only change in this pull request, so the full gate runs.

Rule: the roadmap update is the last commit on the branch.
