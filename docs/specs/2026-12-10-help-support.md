# Spec: Help & Support (support requests)

Slug: help-support
Status: approved (2026-12-10, Adnan Bin Hossen)
Architecture refs: §6.3, §6.4, §11.1, §11.4, §12.1, §12.2.1, §12.3, §12.4, §17, §19.1; ADR 0004, ADR 0005, ADR 0014, ADR 0017 (points 3 and 4), ADR 0030 (O1). AGENTS.md §1 rules 1, 2, 3, 4, 5 and 8; §2; §3; §6; §7; §8. Lane B row B3b of `docs/work-split.md` (Day one), roadmap row `Help & Support`, paired with lane A row A16 (ops console, not in this chunk). Laravel inventory at commit `d4ddcf41`. The owner's Laravel feature decisions page (updated 2026-11-04): group G ("Help & Support: the menu item does nothing. Decided: build properly") and group F ("Account: keep all"). Layout and rules: the admin UI handoff and the design system (content fundamentals: plain words, buttons say what happens, no exclamation marks, errors never blame the person; `Panel`, `Field`, `DataTable`, `StatusBadge`, `EmptyState`, `ConfirmDialog`, `Alert`, `Skeleton`). No board for this screen exists in the design artifacts, so it is composed from `packages/ui`. Depends on `Profile Settings` (merged 74fb47de). Staging stays parked.

## Problem

A staff member who is stuck has no way to ask for help from inside Community Hub. The account menu item "Help & Support" exists in Laravel and does nothing. A parish office should be able to describe a problem, get a reference, and come back to it later, without the request text leaving Australia or reaching an email inbox.

## Why this is the full form and why it is sensitive

It adds two tables with encrypted free-text columns (new personal data), a migration, tenancy rules (community-scoped rows), an outbound email, and an input that staff might fill with children's details despite a warning. Residency and children's data both apply, so the spec and plan stay full and the second fresh-context review runs when the pull request opens.

## Scope

In:

- **Send a support request**: category, subject, message. Returns a reference such as `SR-7KQ4-M2XD-9H3W`.
- **Your requests**: a list with reference, subject, category, status and dates; a detail page with the thread of your own messages.
- **Follow-up messages** from the person who sent the request, while it is open.
- **Close request** by the person who sent it.
- **Receipt email** to the sender, carrying only the reference.
- The account menu item **Help & Support**, screens `/help` and `/help/:id`.
- **Ships switched off.** A server setting `SUPPORT_REQUESTS_ENABLED` (default off) keeps every support route answering 404 and keeps the admin from showing the menu item or the screens until A16 turns it on (see Switched off).
- ADR 0031 and architecture §6.4, §11.4, §12.1, §12.2.1 and §12.4 updated in this pull request.

Out:

- Every operator action: reading, answering, an `answered` status, operator-authored messages, the support-inbox notice, and the hide or redact action. That is A16 (O-A16: direction given, designed in A16). This chunk adds no column or status that only A16 would write. The hide action needs a later expand-only migration (for example a nullable `hidden_at` on both tables and a column grant), which does not block this chunk.
- **Any view of another person's request.** First release is sender-only (M7 below).
- Attachments and screenshots; search or filters on subject or message (they are encrypted, rule 3); notifications to anyone; a public submit route; editing or deleting a request or message; a retention job.

### Why sender-only is the first release

Each person sees and acts only on their own requests, in the community they sent them from. The sender reads their own text because they wrote it. No other staff role reads it in this chunk. A shared view (an owner or admin reading colleagues' requests) waits for a project-owner decision, because free text can hold a minor's details even with a warning: ADR 0017 point 3 allows a minor's details to the guardian and the `community_admin` only, and architecture §12.1 (line ~747) and §12.3 item 9 treat a child's identity and notes as `restricted`. An `org_owner` or `org_admin` is not a `community_admin`, so showing them everyone's text would be a new path to a child's details. The smaller surface also needs no new permission helper and no change to `core/access`. Even sender-only is not free of the question: the sender may read back text that holds a minor's details, and rule 4 and ADR 0017 point 3 are not limited to person columns. The project owner answered that (O-SELF, 2026-12-10): the original sender may read their own text back, as an author-only exception to the children's data rule, recorded in ADR 0031 and noted against ADR 0017. Nobody else in the parish reads it. The read-back also needs the sender to still be an active member holding a grant in the community (exactly `holdsAnyGrant`), so staff who are deactivated or removed, or whose last grant is revoked, lose access to their own requests.

## Behaviour

### Switched off

The feature ships built and **switched off**. A setting `SUPPORT_REQUESTS_ENABLED` is read in `apps/api/src/env.ts` as a strict boolean: only the exact text `true` turns it on; missing, empty, `false` or any other value (`TRUE`, `1`, `yes`) is off, and a bad value never stops the service from starting. While off, every support route answers 404 with an empty body as its very first step, before the host, body, session, database, audit or mail work, so nothing is written and nothing is sent. The admin learns the setting from the capabilities answer it already loads (`POST /v1/access/capabilities` gains a boolean `supportRequests`; absent means off, as `suspended` does): while off, the account menu has no Help & Support item and `/help` and `/help/:id` redirect to `/`. No new route. The production route list is the same on or off, because the setting is read at run time. Turning it on is an A16 step for the project owner (see Out-of-band).

### Account menu

The user menu gets **Help & Support** (to `/help`) after Profile Settings and before Sign out. `ACCOUNT_MENU_ITEMS` (`apps/admin/src/shell-layout.tsx:57`) is a constant holding Profile Settings only. The items passed to the `UserMenu` are computed in `ShellLayoutInner` from `waiting` (derived from `status`: loading, empty or error), so Help & Support is added there only when the shell has a community to work in **and** the capabilities answer says `supportRequests` is on, and is not rendered otherwise (a control that only fails does not ship). The route is added beside `profile` in `apps/admin/src/shell.tsx:91`.

### Help & Support screen (`/help`)

Title "Help & Support". Two panels.

1. **Ask for help.** An `Alert` (info) first: "Don't include children's details or any other personal data. Describe the problem in general terms, for example 'the Groups list won't load'. We never need a child's name, date of birth or health details to help you." Help text: "Your request is kept in Australia. Only you and Community Hub support staff can read it." (Written for the switched-on state: the setting is turned on by A16, which adds the operator read. The setting must not be turned on before that exists.) Fields: **What is this about?** (select: "A question about using Community Hub", "Something isn't working", "Sign-in, users and roles", "Billing and plan", "Something else"; required), **Subject** (required, up to 150 characters, counter), **Message** (required, up to 5,000 characters, counter, 6 rows). A required checkbox before the button: **I have not included any child's details or other people's personal details.** Unchecked, the send is refused on the screen with "Tick the box to confirm no personal details are included" and the server refuses it too (400). Button **Send request**. Errors under the field: "Choose what this is about", "Enter a subject", "Subject must be 150 characters or fewer", "Enter a message", "Message must be 5,000 characters or fewer". When the community is read-only for billing or suspended, the form is not shown: the panel shows the existing notice instead (for billing, `<Alert live="polite">` "Read-only until billing is settled" with a link to General Settings, as All Contacts does; for suspension, the shell's existing suspended notice). Success: the form clears and a status line says "Request sent. Your reference is SR-7KQ4-M2XD-9H3W." with focus on it (no claim that an email was sent). Server errors: 429 "You've sent a lot of requests in the last hour. Try again later."; 403 "Your account can't send support requests."; 402 and 423 swap the form for the notice above; network or 5xx "Something went wrong. Try again." and what was typed stays.
2. **Your requests.** `DataTable` columns: Reference, Subject, Category, Status (`StatusBadge`: Open, Closed), Sent (5 Jan 2026), Last update. Newest first, 25 per page, **Show more** (cursor). Each row links to `/help/<id>`. Empty: "You haven't sent a request yet." Loading shows `Skeleton`; a failed load shows the error panel with Retry. Requests sent from another community are not listed; the person switches community to see them. The list and the detail still work when the community is read-only or suspended.

### Request detail (`/help/:id`)

Title "Support request", back to Help & Support. A `DescriptionList`: Reference, Category, Status, Sent, Last update. The thread is an `ActivityFeed` in time order of your messages (labelled "You"), each with the date (Monday 5 January 2026, 9:15 am) and the text (plain text, line breaks kept, never HTML).

- **Open** (and writable): a **Message** field (up to 5,000 characters), the same required checkbox, and **Send message**; **Close request** opens a `ConfirmDialog` ("Close this request?", "If you need help again, send a new request.", buttons "Close request" and "Keep open").
- **Read-only for billing or suspended**: the message field and Close are replaced by the same notice as on the form.
- **Closed**: an info `Alert`: "This request is closed. If you still need help, send a new request." with a link to `/help`; no message field. A follow-up to a closed request is refused by the server (409).
- A request that does not exist, belongs to another community or organisation, or was sent by a colleague shows the same "We couldn't find that request." screen (the server answers 404 for all of them).

Focus goes to the screen title on arrival, to the success line after a send, and back to the message field after a follow-up.

### Receipt email

After the request commits, the service reads the sender's own sign-in address from identity (`readUserEmails` for the sender's id only) and sends: subject "Your Community Hub support request SR-7KQ4-M2XD-9H3W", body "We've received your support request. Your reference is SR-7KQ4-M2XD-9H3W. You can see it any time under Help & Support in Community Hub. Please don't reply to this email with personal details." It never contains the subject, message, category, name or organisation. If the address cannot be read or the provider refuses or times out, the failure is logged by kind only and the request stands. No email is sent for follow-ups or closing.

## Data

Both tables are community-scoped, exactly like `app.service_times`: `org_id` and `community_id`, RLS policy `community_isolation` (`org_id = current_setting('app.org_id')` and `community_id = current_setting('app.community_id')`, in `using` and `with check`) and `FORCE ROW LEVEL SECURITY`. A request belongs to the community the person was working in when they sent it. Migration `0036`, expand only, in a new module `modules/features/support` (key `support`). Primary keys are `(org_id, id)`, as `app.bulletins`. `support_requests` also has a unique `(org_id, community_id, id)` so that messages can reference it with `(org_id, community_id, request_id)`: a message can never name a request of another community. The reference's unique key is `(org_id, reference)`: it starts with `org_id` as the repo requires, and it keeps a reference unique across the organisation's communities, which is what A16 will be given. No foreign key to identity (the user id is kept as is, as `bulletins.author_user_id`). A community that moves to another organisation (architecture §6.4) is to have its `org_id` rewritten on these rows with the rest of its tables, and the requests go with it; field ciphertext is bound to `community_id`, so nothing is re-encrypted. The move tool does not exist yet, so this is a constraint on it when it is built (its table list must include these two tables), not behaviour shipped here.

**The confirmation is not stored.** `confirmedNoPersonalDetails` is an input gate: a create or reply without it is refused with 400, so every stored row implies it was given and a column would only ever hold `true`. If A16 needs evidence of the confirmation per message it adds a column then.

**Time.** The repository sets `created_at`, `updated_at` and `closed_at` from the injected `now`, never from a column default or `now()`, so time tests are exact. The columns have no default.

### `app.support_requests`

| Column               | Type             | Class          | Note                                                                                                                                  |
| -------------------- | ---------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `org_id`             | uuid             | internal       | pk part                                                                                                                               |
| `community_id`       | uuid             | internal       | the community the request was sent from; in the RLS policy and the field AAD                                                          |
| `id`                 | uuid             | internal       | pk part, opaque, used in `/help/:id`; unique with `(org_id, community_id)`                                                            |
| `reference`          | text             | internal       | `SR-` plus 12 random characters in groups of four; check on the format; unique `(org_id, reference)`                                  |
| `created_by_user_id` | uuid             | internal       | the sender                                                                                                                            |
| `category`           | text             | internal       | check in `question`, `problem`, `access`, `billing`, `other`                                                                          |
| `status`             | text             | internal       | check in `open`, `closed`; check `(status = 'closed') = (closed_at is not null)`                                                      |
| `subject`            | bytea            | `confidential` | encrypted under the community key with the existing field AAD; label `support.requests.subject`; `octet_length <= 700`; never queried |
| `created_at`         | timestamptz      | internal       | from the injected `now`                                                                                                               |
| `updated_at`         | timestamptz      | internal       | last activity; orders the "Last update" column                                                                                        |
| `closed_at`          | timestamptz null | internal       |                                                                                                                                       |

Index `(org_id, community_id, created_by_user_id, created_at desc, id desc)` serves the list and the rate limit. `app` has `SELECT`, `INSERT` and a column-level `UPDATE (status, updated_at, closed_at)`. No `DELETE`, no `TRUNCATE`. `platform` and `identity` have no privilege (§11.4).

### `app.support_request_messages`

| Column           | Type        | Class          | Note                                                                                                                                                                                  |
| ---------------- | ----------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org_id`         | uuid        | internal       | pk part; fk `(org_id, community_id, request_id)` to `support_requests (org_id, community_id, id)`                                                                                     |
| `community_id`   | uuid        | internal       | in the RLS policy and the field AAD                                                                                                                                                   |
| `id`             | uuid        | internal       | pk part                                                                                                                                                                               |
| `request_id`     | uuid        | internal       |                                                                                                                                                                                       |
| `author_kind`    | text        | internal       | check = `staff`. A16 widens the check in its own migration if it stores answers here                                                                                                  |
| `author_user_id` | uuid        | internal       | the sender                                                                                                                                                                            |
| `body`           | bytea       | `confidential` | encrypted under the community key with the existing field AAD; label `support.request_messages.body`; `octet_length <= 20100`; never queried                                          |
| `created_at`     | timestamptz | internal       | from the injected `now`; orders the thread; index `(org_id, community_id, request_id, created_at, id)`; index `(org_id, community_id, author_user_id, created_at)` for the rate limit |

`app` has `SELECT` and `INSERT` only: a message is never edited or deleted. The first message of a request is the first row here, written in the same transaction as the request.

### Encryption (community key)

`subject` and `body` are free text and `confidential`, encrypted under the community key like every other confidential app column. They use the public helpers of `core/people`, `sealCommunityField` and `openCommunityField` (the seal `groups.location` uses; `groups.location` is the implemented precedent, and `donations.donor_note` in architecture §12.2.1 is a documented precedent only, not code): the AAD is `chub/field/v1` with the label, the row id and the community id, so a value cannot be moved to another row, label or community. Labels are `support.requests.subject` (row id = request id) and `support.request_messages.body` (row id = message id). No crypto change, no new key or helper. Nothing filters, sorts or aggregates them: the list orders by `created_at` and filters by `org_id`, `community_id`, `created_by_user_id` and `status` only (rule 3, pinned by the encrypted-column lint). A read in a community with no community key opens none and creates none.

Minors (rule 4): the text is not a person's column, so no household key applies and nothing scans it, but rule 4 and ADR 0017 point 3 are not limited to person columns: free text that holds a minor's details is still a minor's details. The design does not claim to comply by construction. The protection is the warning, the pre-submit confirmation, author-only reads, RLS, the sender's active membership and grant, and no other staff reader. The sender's own read-back is an **author-only exception** to the children's data rule, decided by the project owner (O-SELF, 2026-12-10), recorded in ADR 0031 and noted against ADR 0017 point 3.

### Retention and erasure

**Decided (project owner, O3, 2026-12-10).** Each request is kept for 24 months after it is closed, is not linked to any contact or household, and is deleted by the §12.4 retention job when that job ships. Nothing is deleted in this chunk, and §12.4 gets that line. A person or household erasure does **not** reach support text: the text is the staff sender's own writing, held under the community key, and it is linked to no person or household record (the table holds the sender's identity user id only, never a person id), so erasing a household destroys no key that protects it. The form's warning not to include other people's or children's details stays, together with the new confirmation checkbox. If details are pasted anyway, only a manual deletion or the later hide action (A16) removes them.

### Audit (ids only: organisation, community and request ids as targets)

Actions: `support.request.created`, `support.request.message_added`, `support.request.closed`, `support.permission.denied`. The denial row is written only when the id names a request that exists in this community and belongs to someone else, asked for by a person who holds any grant in the community (exactly `holdsAnyGrant`); a missing id writes no row, and a person who holds no grant gets 403 and no row, so a member cannot fill the audit log with random ids. The answer is the same 404 either way. To tell the cases apart the repository first reads only the sender id of the requested row (no ciphertext) within the community scope. Each action is declared with `defineAuditAction` and `defineAuditPurpose` in the module's `public/index.ts`. No subject, message, address or name is ever in an audit row or a log.

### Reference

`SR-` followed by 12 characters from `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (no I, L, O or U), drawn with the platform's secure random generator, shown as `SR-XXXX-XXXX-XXXX` (17 characters), so it matches the ops ticket pattern `^[A-Za-z0-9-]{3,32}$` (`packages/contracts/src/ops.ts:139`). 60 bits of randomness: not guessable, no count leaks across organisations (a sequence would), no personal data. A collision inside one organisation is retried up to 3 times. Two organisations could in theory hold the same reference; A16's read path must carry the organisation.

## Rules touched

- **Who can send and see.** Every route needs a signed-in full tenant session (`readSession`, `kind = 'tenant'`; a restricted `second_factor` session gets 401) and to hold any grant in the community named (exactly `holdsAnyGrant`, `modules/core/access/infrastructure/holds-any-grant.ts`). That is: an active organisation member who holds any organisation-level grant in the organisation (any role, including `org_billing` and `org_auditor`, no community predicate), or any community grant (role or custom role) in that community. A member who only holds a grant in another community is refused with 403; so is a deactivated or removed member. A person who passes sees and acts on **only the requests they sent, in that community** (`created_by_user_id` = the session user). Nobody else's request is readable through any route. The same check guards `list`, `get`, `reply` and `close`: a sender who is deactivated or removed, or whose last grant was revoked, is refused (403) on all four, even for their own requests; there is no "it is your own request" shortcut.
- **Not visible means not found.** `get`, `reply` and `close` on a request that is missing, another community's, another organisation's or a colleague's answer 404 with an empty body, identical in every case; a `support.permission.denied` row is written only as the Audit section says.
- **Billing and suspension.** `create`, `reply` and `close` are `billing: "write"`, guarded exactly as the other staff writes (`guardWrite` then `assertCommunityWritable` in `apps/api/src/billing-guard.ts`): a community that is read-only for billing answers 402 with no body, a suspended one 423 `{ "error": "community_suspended" }`, and billing wins when both apply (ADR 0014 point 3, ADR 0027 point 10). `list` and `get` are `billing: "read"`, as `/v1/engagement/service-times/get`, so a read-only or suspended community can still read its requests. No entitlement guard: support is not a plan feature.
- **Host.** Only the admin API host, behind the same `foreignHost` gate as the other tenant routes; another host gets 404.
- **Rate limits, per user per community** (counted from rows inside the writing transaction, under RLS, after `pg_advisory_xact_lock` on the user's id so parallel sends cannot overshoot): one rule per action: creating a request is limited to 5 per rolling hour (the first message belongs to the create and is not counted again), and follow-up messages to 30 per rolling hour. Past either: 429, nothing written.
- **Caps.** Subject: trimmed, 1 to 150 Unicode code points, no control characters. Message: trimmed, 1 to 5,000 code points; line breaks kept, `\r\n` stored as `\n`, other control characters refused. Request body at most 32 KiB. Checked on the server and by the database `octet_length` checks.
- **Concurrency.** `addMessage` and `closeRequest` take `select ... for update` on the request row before reading its status, so a follow-up racing a close either lands first or finds the request closed.
- **Pre-submit confirmation.** The `create` and `reply` bodies carry `confirmedNoPersonalDetails`, a literal `true` in the Zod schema; `false`, missing or any other value is 400, checked before any database work. The screen's required checkbox sets it. (Project owner direction for O-A16, 2026-12-10.)
- **Strict bodies.** `.strict()` schemas. A body carrying `userId`, `orgId`, `status` or `authorKind` is refused with 400. Sender, status and author kind come from the session and the route.
- **No personal data in URLs, logs or traces.** All routes are `POST` with ids in the body. `/help/:id` is an admin page path holding an opaque request id (as `/groups/:id`). Logs carry route and status only. The reference may be logged; subject, message and address may not.
- **Responses.** Every answer carries `Cache-Control: private, no-store` (architecture §17, line ~1193: responses with a non-public field). Errors use the `empty(status)` convention: one body per status (see Contracts).
- **Residency.** The text lives in RDS in `ap-southeast-2` under RLS. The receipt goes through SES in `ap-southeast-2` (the service's `AWS_REGION`) and carries only the reference. No subprocessor is added.

## Contracts

All `POST`, JSON, `surface: "tenant"`, billing marking `write` for create, reply and close and `read` for list and get, strict Zod schemas in `packages/contracts/src/support.ts`. Every body has `communitySlug`.

| Route                         | Body (besides `communitySlug`)                                     | Success answer                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `/v1/support/requests/create` | `{ category, subject, message, confirmedNoPersonalDetails: true }` | 201 `{ id, reference, status, createdAt }`                                                                                           |
| `/v1/support/requests/list`   | `{ cursor? }`                                                      | 200 `{ requests: [{ id, reference, category, subject, status, createdAt, updatedAt }], nextCursor }`                                 |
| `/v1/support/requests/get`    | `{ requestId }`                                                    | 200 `{ request: { id, reference, category, subject, status, createdAt, updatedAt, closedAt }, messages: [{ id, body, createdAt }] }` |
| `/v1/support/requests/reply`  | `{ requestId, message, confirmedNoPersonalDetails: true }`         | 201 `{ id, createdAt }`                                                                                                              |
| `/v1/support/requests/close`  | `{ requestId }`                                                    | 204 (also when already closed)                                                                                                       |

Body per status, the same for every route: 400, 401, 402, 403, 404, 429 and 500 have an empty body; 409 (a follow-up on a closed request, `reply` only) has `{ "code": "request_closed" }`; 423 has the existing guard's `{ "error": "community_suspended" }`; 2xx as above. 400 covers a bad body, a missing or false confirmation, category, caps or a tampered cursor; 401 no or a restricted session; 402 and 423 a refused write (create, reply, close only); 403 no grant in the community; 404 the not-found cases above, a foreign host, and every route while `SUPPORT_REQUESTS_ENABLED` is off; 429 a rate limit. This is the repo's `empty(status)` convention, not RFC 9457 problem JSON (architecture §17); ADR 0031 says so.

The cursor is an opaque string over `(created_at, id)` with no personal data. `apps/api/src/__snapshots__/production-routes.txt` (asserted by `apps/api/src/route-seams.test.ts:58` against `productionRoutes` in `apps/api/src/index.ts:645`) and the route-count and marking assertions in `apps/api/src/index.test.ts` gain the five routes (`tenant write` and `tenant read`); the snapshot is updated only after its diff is reviewed. A new port `SupportReceiptMail` (module `support`, `domain/support-mail.ts`, with a rejecting default, as `InvitationMail`) and an SES adapter `apps/api/src/mail/ses-support-receipt.ts`. No events.

## Risks

- **Children's details in free text.** A staff member may paste a child's name or health detail despite the warning, and nothing can detect it. ADR 0017 point 3 limits a minor's details to the guardian and the `community_admin`, and point 4 says support operators never read them. Mitigations in this chunk: the warning above the form, the required confirmation on the form and on every follow-up (the server refuses without it), author-only reads (the sender, still an active member holding a grant; no other staff role), no search, export or list of other people's requests, text encrypted and RLS-bound to one community, an email with the reference only, and no operator reader here. The residual: the text may hold a minor's details that a household erasure does not reach (Retention and erasure), and the author-only read-back and the later operator read are exceptions the project owner has decided (O-SELF, O-A16). A hide or redact action (A16) is the quick remedy.
- **A16 read path (heads-up).** The `platform` role has no privileges on `app` (architecture §11.4, line ~714), and operators never touch `app` directly. The project owner's direction is that operators read the text inside the AU ops console (O-A16), so A16 needs its own decided read path, for example a definer function or a narrow grant with `FORCE RLS` kept, keyed on the organisation as well as the reference, its own migration (operator author, `answered` status, hide or redact) and its own ADR for the exception to ADR 0017 point 4. This chunk does not pre-build any of it.
- **Cross-community and cross-organisation reads.** Every query is under `community_isolation` and also names `org_id`, `community_id` and the sender. Pinned with two organisations and with two communities of one organisation.
- **A colleague reading my request.** Not possible through any route. Pinned with two users in one community.
- **A community that moves organisation** (architecture §6.4) is to take its requests with it: the move rewrites `org_id`, the ciphertext is bound to `community_id`. The move tool does not exist yet, so its table list must include these two tables when it is built.
- **Rate limit bypass by many accounts.** A signed-in staff member only, so abuse needs many accounts. Per-organisation caps are not built.
- **Mail oracle.** The receipt goes only to the sender's own address and a failure answers the same 201.
- **Module count.** One new module (`support`); `core/people` and `core/access` are used through existing public exports, unchanged. The switch adds a boolean to `env.ts` and to the capabilities answer in `apps/api` and `packages/contracts`, not a module.
- **Switched on too early.** The form promises that support staff can read the text, which is true only once A16 exists. Mitigation: the setting ships off and ADR 0031 says A16 turns it on, not before.
- **Proof harness selectors on the user menu** (lesson from #114 and #116): grep `tooling/proof` and open pull requests for the menu before the pull request opens.

## Laravel parity

Inventory: `CommunityHubLayout.jsx:590-660` (the account menu).

| Laravel                                                 | Core                                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Help & Support" menu item that does nothing, no screen | Changed: built properly as a support request form, list and thread (decision G, already decided by the project owner; group F keeps the Account menu). |

Nothing else in Laravel exists for this feature, so there is nothing to drop.

## Decisions taken by the chunk owner (2026-12-10)

- D1. Subject and message are `confidential`, encrypted, never filtered, sorted or aggregated in SQL.
- D2. Scope: send, your requests, thread of your messages, follow-ups, close. Operator work is A16.
- D3. **Sender-only, author-only read-back**: each person sees and acts only on their own requests in the community, and only while they are an active member holding any grant there (exactly `holdsAnyGrant`).
- D4. The email is a receipt to the sender with the reference only.
- D5. A closed request takes no follow-up; the person sends a new one (drafted recommendation, to confirm at approval).
- D6. Community-scoped tables with `community_isolation`, like `service_times`.
- D7. `create`, `reply` and `close` are `billing: "write"` (402 read-only, 423 suspended, as every other staff write); `list` and `get` are `billing: "read"`. No new permission key.
- D8. References are random `SR-XXXX-XXXX-XXXX`; 5 requests created and 30 follow-up messages per user per community per rolling hour; subject 150 and message 5,000 characters (drafted numbers).
- D9. Only `staff` messages and `open` and `closed` statuses exist now; A16 widens them.
- D10. **Ships switched off** (chunk owner, 2026-12-10): `SUPPORT_REQUESTS_ENABLED`, default off; A16 turns it on.
- D11. The pre-submit confirmation is required on create and reply (`confirmedNoPersonalDetails: true`) and is not stored.

## Owner decisions (§12, project owner)

- O1 answered (2026-12-09): support requests inside core; text stays in `ap-southeast-2` under RLS; the form warns against children's details and personal data; any email carries only the ticket reference; paired with A16.
- O3 **answered (a)** (project owner, 2026-12-10): keep each request 24 months after it is closed, unlinked from contacts and households, deleted when the §12.4 retention job ships; nothing deleted in this chunk; a person or household erasure does not reach the text.
- O-SELF **answered (a)** (project owner, 2026-12-10): the original sender may read back their own text, as an author-only exception to the children's data rule, recorded in ADR 0031 and noted against ADR 0017; nobody else in the parish reads it; the sender must still be an active member holding a grant in the community.

## Out-of-band

- **O-A16: direction given, designed in A16** (project owner, 2026-12-10, option (b)): operators read the text inside the AU ops console, backed by the pre-submit confirmation (built here) and a hide or redact action so the sender or an operator can immediately hide or purge text (A16). A16's spec and ADR record the exception to ADR 0017 point 4, the read path, and the migration the hide action needs (expand-only, so it does not block this chunk). Nothing here lets an operator read anything.
- A shared staff view (owners or admins reading colleagues' requests) still needs the owner.
- **Turning it on is an A16 step for the project owner.** The setting `SUPPORT_REQUESTS_ENABLED=true` has to reach the service's task definition (a Terraform variable in the `aws-ingress` module, as `proof_inbox_domain`, and an apply by the project owner). This chunk adds only the service's reading of the setting; it does not add the Terraform variable or apply anything. It must not be turned on before A16's operator read exists, because the form tells staff that support staff can read their request.
- No legal sign-off beyond the answers above. Architecture change: §6.4 (requests move with a community, constraint on the move tool), §11.4 (support requests exist, built and switched off, no operator reads them yet), §12.1 and §12.2.1 (two columns, `confidential`, community key) and §12.4 (the 24-month retention and the erasure line) via ADR 0031, which also records the O-SELF exception noted against ADR 0017, that writes follow the existing guards and the routes answer with `empty(status)` bodies (the repo convention, not RFC 9457 problem JSON), and that the feature ships switched off. No new subprocessor: SES and RDS in `ap-southeast-2`. No new AWS resource or cost, no staging unpark. Verified on the staging hostname by the next milestone proof (project owner's lane), named in the pull request, once A16 has turned it on.
