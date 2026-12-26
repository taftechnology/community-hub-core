# ADR 0032: Operators read and answer support requests

- Status: accepted (2026-12-12, Abdus Salam, project owner)
- Date: 2026-12-12
- Spec: docs/specs/2026-12-12-ops-support-requests.md
- Plan: docs/plans/2026-12-12-ops-support-requests.md
- Related: [ADR 0017](0017-childrens-data-access.md) (point 4, minors and support operators), [ADR 0023](0023-staff-2fa-recovery.md) (operator write order), [ADR 0027](0027-ops-console-first-owner.md) (suspension), [ADR 0031](0031-support-requests.md) (support requests, points 7, 13 and 15)
- Amends: AGENTS.md §1 rule 4; [ADR 0017](0017-childrens-data-access.md) point 4 (an exception); [ADR 0027](0027-ops-console-first-owner.md) point 10 (an exception for removing text); `architecture.md` §11.4, §12.1, §12.3, §12.4; `docs/ops-console.md`

## Context

ADR 0031 built Help & Support and switched it off. A staff member can send a support request, but no operator can read it, and the form promises "Only you and Community Hub support staff can read it". The project owner's direction O-A16 (2026-12-10) was that operators read the text in the AU ops console, with a way to purge text at once.

Staff may type a child's details into free text despite the warning. The text is not a person's column, so no household key protects it and nothing can scan it. Reading it means an operator may see a child's details, which AGENTS.md §1 rule 4 and ADR 0017 point 4 forbid. The `platform` database role has no privilege on `app` (architecture §11.4), and a request is community-scoped and encrypted under the community key. So the read needs a decision on the rule, a read path, and a purge.

The project owner decided O1 to O5 on 2026-12-12. The chunk owner decided D1 to D8, and the project owner took them as recommended because lane A is theirs.

## Decision

1. **Operators may read a support request they open (O1, O2).** A `platform_support` or `platform_admin` operator may read the text of a support request a community's staff sent to Community Hub support, only by opening that request. `platform_security` holds no support role and may not. The permissions are `ops.support.view` (inbox and Find) and `ops.support.answer` (open, answer, close, remove text). On seeing a child's details, or any other person's personal details, the operator removes that text first and says so in the answer. Nothing else about a minor is ever shown to an operator, and grants and break-glass are unchanged. This is an exception to ADR 0017 point 4, recorded there as a status note, and AGENTS.md §1 rule 4 now says so in its last sentence.

2. **The read path (D1).** The text is read with the `app` role, tenant scope set to the request's organisation and community, so row-level security and `FORCE ROW LEVEL SECURITY` apply, as architecture §11.4 says a granted read works. The community is never taken from the client: the route finds it with `app.support_locate(org_id, request_id)` and then opens a scoped transaction. The text is decrypted with the existing community-key field helpers. The `platform` role gains nothing on `app`.

3. **The inbox is metadata only.** The cross-tenant list uses three `SECURITY DEFINER` functions in migration `0038`, owned by `migrator`, executable by `app` only, each refusing to run when a tenant scope is set: `app.support_inbox` (a page of requests), `app.support_find` (the requests holding one reference) and `app.support_locate`. A `FOR SELECT TO migrator` policy lets them read `app.support_requests` across tenants. They return reference, organisation and community, category, status and dates. They never select `subject` and never touch the messages table. Nothing is filtered or sorted on an encrypted column (rule 3): the inbox filters on `status` and orders on `updated_at` and `id`. A reference is unique per organisation only, so Find lists every match with its organisation.

4. **A passkey for each action (D2).** The inbox and Find need none, because they show no text. Open, answer, close and remove text each need the operator's own fresh passkey assertion, and follow the ADR 0023 write order: the switch, Origin, session and permission, strict body, passkey and role read again, `support_locate` (404 and no event if no row), the operator event, the tenant work in one transaction, and for an answer the email after commit. Four actions join `identity.operator_events` (`support_request_open`, `support_request_answer`, `support_request_close`, `support_text_remove`), each with the request's reference as ticket and the organisation and community as targets.

5. **Statuses (D3).** `open` (waiting on support), `answered` (waiting on staff) and `closed`. An operator answer sets `answered`. A staff follow-up sets `open`. Either side may close. A closed request takes no message from either side.

6. **Remove text purges, one way (D4, O5).** Remove text sets the ciphertext to null and records who removed it (`staff` or `operator`) and when. It cannot be undone: a `BEFORE UPDATE` trigger on each table refuses any update that writes a non-null value back or changes a removal marker once set, and null checks stop a value and its marker disagreeing. The thread keeps the removed entry as "Text removed by …". The sender may remove their own subject and messages. An operator may remove any text in a request they have opened. **O5, an exception to ADR 0027 point 10:** "While a community is suspended or read-only for billing, a staff member may still remove the text of their own support request or messages. Nothing else is written." The staff remove-text route is `billing: "exempt"` for this reason, because a remedy for a child's details must not wait on billing. Every other staff write keeps its guard.

7. **The answer email carries the reference only (D5).** After an operator answer commits, the sender gets one email: "There's a reply to your Community Hub support request" with the reference. Never the text, the operator's name, the organisation or the category. It goes through the existing SES adapter in `ap-southeast-2`. A failure is logged by kind and the answer stands.

8. **Operators are unnamed in the thread (D6).** Staff see "Community Hub support", never an operator's name, address or id. The tenant audit row for each operator action (`support.request.opened_by_support`, `support.request.answered`, `support.request.closed`, `support.text.removed`) carries the operator's user id, as the support reset does (ADR 0023), so a person who can read the community's audit log sees which account acted. Every open is audited in the community's own log. No audit row, operator event or log holds text, a name or an address.

9. **The switch and the rollout (D7, O3).** The ops routes follow `SUPPORT_REQUESTS_ENABLED`. While it is off they answer 404 first and `GET /v1/ops/me` says `supportRequests: false`, so the console shows no Support link. The Terraform variable `support_requests_enabled` (default `false`) reaches the service through the `aws-ingress` module. It is `true` in the committed staging var file (parked, so it applies at the next unpark) and in the local stack, and it is not set for production. Production is turned on by a one-line pull request to `prod.tfvars` and the project owner's apply, after the milestone proof has checked the feature on staging. That check passed on 2026-12-26, in the milestone proof `day-one-proof`.

10. **Contract change in place (D8).** The tenant support answers change shape: an `answered` status, an `author` on each message, removed markers and nullable text. No client has ever received them, because the feature has been off in every environment, so they change without `/v2`.

### The basis for the inbox (O4)

Architecture §11.4 and `docs/ops-console.md` say no tenant data is browsed outside a grant. A support request is the community's own request to Community Hub support. For that request only, it stands in for §11.4 steps 1 to 3: its reference is the ticket and the reason, a staff member sending it is the community's approval, its open life (until closed) is the time box, and the scope is that request's subject and thread, nothing else in the community. Step 4 holds: every open is audited in the community's own audit log. The inbox and Find show metadata the communities sent (reference, names, category, status, dates), classed `internal`, and write no tenant audit row.

**Residual.** The database cannot tell an operator from any other unscoped `app` caller. Any future code that runs outside a tenant scope could call the three functions. The controls are that they return no ciphertext and nothing from messages, only `app` can execute them, they refuse when a tenant scope is set, and the module exports them only through a separate entry, `@community-hub/support/ops`. A boundary test fails if any file other than `apps/api/src/ops-support-routes.ts` imports that entry or names the functions. The boundary is kept by code, not by the database.

A second residual: the `support_requests_definer_read` policy lets `migrator` read every row of `app.support_requests`, ciphertext included, not only the metadata the three functions return. `migrator` owns the schema and is used only by the migration runner, which already owns these tables, so this adds no new reader in practice.

### Residency (O6)

AGENTS.md §1 rule 1 lets personal data leave Australia when a support operator reads it under a grant or break-glass. An operator may be outside Australia when they open a support request. On the same basis as O4, the project owner decided on 2026-12-13 (O6) that a support request a community sent counts as a grant for that request only, and amended rule 1 and architecture §7.3 to say so. Nothing else in the community leaves Australia by this route, and the text stays stored and processed in `ap-southeast-2`.

### Rollback

Revert the pull request only before any request has been answered or any text removed. The migration is expand-only, but once staging holds an answered request or removed text, the earlier code cannot read those rows (its schemas refuse `answered`, `operator` and null text). After that, fix forward.

## Consequences

- **An operator may see a child's details.** Nothing can detect them in free text. The controls are the warning and the required confirmation on every staff message (ADR 0031), the reminder before **Show request**, Remove text that deletes the ciphertext, the tenant-visible audit row on every open, and the runbook `docs/runbooks/ops-support-requests.md`. The residual is that the operator has seen the text before removing it.
- **The read is wide in time, narrow in scope.** An operator can open any request that is not removed, at any time, with a passkey, but sees that request only and never anything else in the community.
- **Passkey checks are not bound to the action.** Each assertion is single-use, but a captured, unused one could be spent on a different ops action first. This is known for every ops write, and its own lane A item fixes them all.
- **Staff can purge while suspended.** The exception in point 6 lets a suspended or read-only community delete its own support text. It deletes data only.
- **Retention is unchanged.** Kept 24 months after close and deleted by the §12.4 job when it ships (ADR 0031 point 13). Remove text is the immediate remedy.
- **The move tool (§6.4).** Its table list keeps both support tables. The new columns move with their rows and nothing is re-encrypted.
- **A future audit view.** The tenant audit row for an operator's action holds the operator's user id with `actorKind: "support"`. No tenant screen reads audit rows today. A future audit view must show such rows as "Community Hub support" and must not resolve the id to a name or address.
- **No new cost, resource or subprocessor.** At most one extra SES email per operator answer.
- **Known gaps in the console.** The request page does not read metadata before **Show request** on a direct load, and the thread is a plain ordered list.

## Alternatives considered

- **Metadata only, no text read.** Rejected (O-A16): support could not answer without asking the sender to repeat the request elsewhere, which sends personal data out of the product.
- **Find only, by reference.** Rejected: an operator would still need the inbox to see what is waiting, and Find alone does not read the text.
- **A dedicated database role for the inbox.** Rejected for now: it adds a role and credentials for three read functions, and the same boundary is kept by the separate module entry and its test.
- **Hide instead of purge.** Rejected: hidden ciphertext is still a child's details in the database and in backups. Remove text deletes it.
