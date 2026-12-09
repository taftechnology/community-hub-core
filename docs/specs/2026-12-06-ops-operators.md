# Spec: Operators and the operator audit view in the ops console

Slug: ops-operators
Status: approved (2026-12-06, Abdus Salam)
Architecture refs: §11.4, §19.2, §6.3, §8.5; ADR 0015; `docs/ops-console.md` area 2
Roadmap row: A4 (`docs/work-split.md`), sensitive (authentication)

## Problem

Granting, revoking and recovering an operator needs the owner at a terminal: a Secrets Manager secret, an ECS one-off, a hand-generated enrolment code, then deleting the secret (`docs/runbooks/ops-operator.md`). Nobody can see who holds which platform role, whether an enrolment is still open, or what operators did, except by querying `identity.operator_events` directly. Area 1 (A5), area 3 (A6) and later areas all write operator events that nobody can read in the product.

## Owner decisions

**Decided by the project owner (2026-12-06): D1 to D7 as recommended. A5 merges before A4.**

My recommendation is first in each row. D1, D2 and D4 change who can do what with operator access, so ADR 0028 records them, with the second-identity risk below.

| #   | Decision                                     | Recommendation                                                                                                                                                                                                                                                                                                                      | Alternative                                                                                         |
| --- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| D1  | Who grants and revokes operators?            | **`platform_admin` for `platform_admin` and `platform_support` grants. Anything that involves `platform_security`, in the roles requested or the target's live grants, needs the acting operator to hold `platform_security` too.** A `platform_admin` can never create or remove a `platform_security` holder.                     | Any `platform_admin` for every role.                                                                |
| D2  | Does recovery move into the console?         | **Yes, for `platform_security` only**, with a fresh passkey and a ticket, never on yourself. Today the owner is the only `platform_security` person, so it stays one person, as ADR 0015 accepts. The one-off stays for the case where no `platform_security` operator can sign in (for example the owner lost their own passkeys). | Keep recovery in the one-off only, until two-person recovery is built.                              |
| D3  | Where does the enrolment code come from?     | **The API generates it** (160 random bits, Base32, the format the one-off uses) and shows it once to the granting operator, who gives it to the new operator by a private channel other than email.                                                                                                                                 | The granting operator generates it offline and types it in.                                         |
| D4  | Does the operator list show email addresses? | **No.** Rows show the operator's user ID, roles, status and dates. A **Find by email** box answers with the matching row without echoing the address. Operators work from outside Australia, and an operator's address is personal data (AGENTS.md §1 rule 1).                                                                      | Show each operator's address to `platform_admin` and `platform_security`. Needs a rule 1 amendment. |
| D5  | Can the console leave nobody holding a role? | **No.** A revoke or recovery that would leave no active `platform_security` holder, or no active `platform_admin` holder, is refused. The one-off can still do it.                                                                                                                                                                  | No guard; the one-off is the way back.                                                              |
| D6  | Who sees the operator audit view?            | **All three platform roles** (`ops.audit.view`), as the build guide proposes. It shows IDs, action names, role keys, ticket references and times only.                                                                                                                                                                              | `platform_admin` and `platform_security` only.                                                      |
| D7  | What does the audit view show by default?    | **The last 30 days, without routine sign-ins and sign-outs.** Refused sign-ins stay visible. A toggle adds the routine ones.                                                                                                                                                                                                        | Everything.                                                                                         |

## Scope

In:

- Ops console **Operators** page: list, find by email, grant, revoke, recover.
- Ops console **Audit** page: the operator event record, filtered and paged.
- `identity.operator_events.actor_user_id`, so a console action records who did it.
- Identity functions for the console paths, wrapping today's `grantOperator`, `revokeOperator` and `recoverOperator` without changing what they do to grants, sessions and passkeys.
- ADR 0028 (D1, D2, D4), architecture §11.4, the runbook and the build guide.

Out:

- Two-person recovery (ADR 0015 still applies; review by 2027-04-30).
- Removing one role while keeping others. To drop a role, revoke and grant again, or recover with the new roles.
- Showing operator email addresses (D4).
- Exporting the audit view, and any retention or deletion of operator events. Operator events are kept as today.
- Tenant audit log screens. They are tenant-side, not ops.
- Notifying operators by email of grants or revocations.
- Removing the `ops-operator` one-off. It stays, as `provision-owner` stays in A5.

## Behaviour

### Who can do what

| Action                                | Permission              | Roles                                                 |
| ------------------------------------- | ----------------------- | ----------------------------------------------------- |
| See the Operators page, find by email | `ops.operators.view`    | `platform_admin`, `platform_security`                 |
| Grant, revoke                         | `ops.operators.manage`  | `platform_admin`, `platform_security`, plus D1's rule |
| Recover                               | `ops.operators.recover` | `platform_security` only                              |
| See the Audit page                    | `ops.audit.view`        | all three                                             |

`platform_support` does not see the Operators link. The API answers `403` to every operator route for that role.

### Operators page

In this spec a **live** grant is one with `revoked_at` null, whether active, waiting, or with its window closed. **Active** means also `activated_at` set.

A table of every user with at least one grant that is not revoked:

| Column         | Content                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Operator       | The first 8 characters of the user ID, the full ID on hover and in a copy button. "You" on your own row.                 |
| Roles          | Each role with its status: **Active**, **Waiting for enrolment** (with the window's end) or **Enrolment window closed**. |
| Passkeys       | The number of ops passkeys.                                                                                              |
| Last signed in | From the newest `signed_in` event, or "Never".                                                                           |
| Granted        | The newest grant date.                                                                                                   |

**Find by email:** one field. The API looks the address up by its blind index. It answers with the matching row highlighted, or "No operator has this address." The address is never sent back, logged or kept in the page after the answer.

Your own row shows no Revoke or Recover button.

**Grant operator:**

1. The form takes an email address, one or more roles, and a ticket reference.
2. The confirmation names the roles in words ("Platform admin and Platform support") before the passkey step.
3. **Order of checks** (the ops write order, as for the second-factor reset): Origin, then session, role and permission, then the body (roles valid and not repeated, ticket format `^[A-Za-z0-9-]{3,32}$`), then the operator's own passkey with user verification (`fresh_required` on failure), then the roles read again, then the address lookup. D1 is decided inside the transaction, from the actor's grants read under the roster lock (setting 11), after the target's per-user lock.
4. **Refused after the lookup:**
   - the address is the acting operator's own (`403 self`);
   - D1: `platform_security` is requested, or the target holds a live `platform_security` grant, and the actor does not hold `platform_security` (`403`);
   - the target has a pending grant whose window is still open, for a different role (`409 enrolment_open`: "This person has an enrolment in progress. Let them finish it, or revoke and grant again."). Without this, today's `grantInTransaction` would delete their half-registered passkeys and leave two live codes;
   - a requested role is already held, pending inside its window or active (`409 already_operator`: "This person already has that role. Choose another role, or recover with new roles."). This is today's same-role rule in `grantInTransaction`, unchanged.
   - A pending grant whose window has closed does not count: today's `grantInTransaction` revokes it first, with a `revoked` row that has no actor and no ticket.
   - **Adding a role to an active operator** works as the one-off does today: the new role waits for enrolment, their passkeys are kept, and they activate it by entering the new code with an email code on the enrolment page (`verifyOperatorEnrolment` activates it at once because they already have two passkeys). Their row shows the existing roles Active and the new one Waiting.
5. On success the user is found or created by email, as the one-off does, and the grants are written with a new 24-hour window. The self and same-role checks use a lookup that creates nothing, so a refused grant creates no user. A failure between creating the user and writing the grants leaves a user with no grant and no membership, as the one-off can today; that is harmless and accepted.
6. **The answer shows the enrolment code once** (D3): "Give this code to the new operator by a private channel other than email: in person, by phone, or through a password manager share. It is shown once and works for 24 hours." There is a copy button. If the answer is lost (page closed, network drop), the code cannot be shown again: revoke and grant again, as the runbook says. The response is `no-store`, the code is cleared from the page when the operator leaves it, and it is never written to logs, the operator event or the browser's storage.

**Revoke** (from a row):

1. The confirmation says what happens: "Their roles end now. They are signed out of the ops console and their ops passkeys are deleted."
2. Same order of checks, with the target user ID in the body instead of an address.
3. **Refused:** your own row (`403 self`); a target with any live `platform_security` grant when you do not hold `platform_security` (`403`, D1); the last active `platform_security` or `platform_admin` holder (`409 last_holder`, D5); a user with no live grant (`404`).
4. Runs today's `revokeInTransaction`: every live grant revoked, every `operator` and `enrolment` session ended, every ops passkey deleted. The revoked operator's next request answers `401`.

**Recover** (from a row, `platform_security` only):

1. The form takes the roles to grant again and a ticket. It defaults to the operator's current roles.
2. Same order of checks. Refused on your own row, for a user with no live grant, and by D5: after a recovery the target's roles are only waiting for enrolment, so recovering a target who holds a live `platform_admin` grant is refused when no other active `platform_admin` would remain (`409 last_holder`). A sole `platform_admin` can be recovered only with the one-off. The acting operator always holds `platform_security`, so that role is never left empty by a recovery.
3. Runs today's `recoverOperator` logic: revoke everything, a `recovery_regrant` event, then a new grant with a new code and window.
4. Shows the new enrolment code once, as for a grant.

### Audit page

- A table, newest first, 50 rows a page, with **Load more** (a keyset cursor on time and ID).
- **Columns:** when (local time, with UTC on hover), the action in words, the actor's ID, the subject's or target's ID, the role, the ticket reference, and the request ID.
- **Who is the actor:**
  - For `granted`, `revoked` and `recovery_regrant`, `user_id` is the person the grant belongs to, and `actor_user_id` is who did it from the console. An empty actor shows "Not from the console": the owner's one-off, a row from before this chunk, or the clean-up of a closed enrolment window, which a grant writes with no actor and no ticket.
  - For every other action, `user_id` is the actor.
- **Filters**, both optional, sent in the POST body: an operator or person ID (matches actor, subject and target), and "Include routine sign-ins and sign-outs" (D7). The page shows the last 30 days; **Load more** goes further back. Action and date filters are left for later; the list is small for a first customer.
- **Action names in words** come from one list in `packages/contracts`. An action a later chunk adds before its label is listed is shown by its key.
- An empty result shows "No events match these filters."
- The view selects named columns only, including A5's `target_organisation_id` and `target_community_id`. A6 adds any column of its own to this view and its contract in its own task, never by passing unknown columns through.
- **Paging:** the first page covers the last 30 days. `nextCursor` is returned whenever older rows exist, so **Load more** keeps going back past 30 days.

### Empty, error and offline states

- **Only you are an operator:** the table shows your row and "Grant operator".
- **Network error or 5xx:** the existing ops error banner. No partial write is shown as done.
- **Session expired mid-form:** the existing ops sign-in redirect. A typed address is not kept.
- **Passkey cancelled:** "Passkey check cancelled. Nothing was changed."

## Data

**Changed `identity.operator_events`** (identity schema: region-scoped, no `org_id`, no RLS, §6.3):

| Column          | Type                                | Class    | Notes                                                                                                                                                                                                                                       |
| --------------- | ----------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actor_user_id` | uuid, nullable, FK `identity.users` | internal | Set on the `granted`, `revoked` and `recovery_regrant` rows a console action writes for its target. Null for the one-off, for the clean-up of closed enrolment windows, for an operator's own actions, and for rows from before this chunk. |

**Check changes:**

- `operator_events_ticket` becomes: a ticket is present exactly when the action is `second_factor_reset` or `setup_code_issue`, or the action is `granted`, `revoked` or `recovery_regrant` with `actor_user_id` set. The ticket format is unchanged.
- New `operator_events_actor`: `actor_user_id` is null unless the action is `granted`, `revoked` or `recovery_regrant`, and it never equals `user_id`.

**New index:** `operator_events (occurred_at desc, id desc)` for the audit view's keyset paging.

No new table. No personal data: IDs, fixed action and role keys, a ticket in a fixed format, and times.

**A5 merges first** (the plan depends on it). A5 adds actions, a ticket rule for `community_create`, and `target_organisation_id` and `target_community_id`. This chunk's migration starts from the checks as they are on `origin/main` after A5 and adds the console rule to them; it never rewrites A5's part. **A6** also changes these checks: whichever of A4 and A6 merges later rebases its check change on the other's and renumbers its migration (`docs/work-split.md`).

**Migration wave:** one expand migration: a nullable column, an index, a new check, and `operator_events_ticket` dropped and added again with the wider rule. That named check is the only thing dropped. Neither check can refuse an existing row, because the new column is null on all of them. Old code keeps working: it never sets the new column, and its rows satisfy both checks.

## Rules touched

- **Authentication:** operator grants, sessions and passkeys. No change to how an operator enrols or signs in. Every write needs a fresh passkey with user verification, inside the request.
- **Rule 1:** no operator address leaves the regional service (D4). The address typed into Grant or Find goes in the POST body only to the Sydney API.
- **Rule 5:** IDs only in URLs (none), logs and events. The address, the enrolment code and the ticket never appear in a log line. Error logs carry a fixed stage word.
- **Rule 8:** the enrolment code is a credential. It is shown once, stored only as today's HMAC, never logged.
- **Permissions:** `ops.operators.view`, `ops.operators.manage`, `ops.operators.recover` and `ops.audit.view`, declared in `modules/core/tenancy/module.manifest.ts` beside today's `ops.*` keys, and mapped in `DEFAULT_OPS_PERMISSIONS`. The new column is classified in `modules/core/identity/module.manifest.ts`.
- **Security-relevant settings** (the plan pins each with a must-fail test):
  1. `platform_support` gets `403` on every operator route (`/v1/ops/operators/*`); each permission maps to the roles above and no others. The audit view is not an operator route: all three roles read it (D6).
  2. D1: a `platform_admin` without `platform_security` cannot grant `platform_security`, nor revoke or recover anyone holding a live `platform_security` grant.
  3. Recover needs the `platform_security` role, not only the permission.
  4. Nobody grants, revokes or recovers themselves, whether named by ID or by their own address.
  5. The check order: no address is looked up, and nothing reveals whether an address has an account or an operator grant, before the fresh passkey and the roles re-read pass.
  6. The enrolment code is 160 bits from a cryptographic random source, Base32, shown once with `no-store`, and appears in no log line, operator event or stored column other than today's HMAC.
  7. D5: no console action leaves zero active `platform_security` or `platform_admin` holders, including two concurrent revokes. A roster lock serialises console grant, revoke and recover, and the one-off's grant, revoke and recover take it too, so a one-off run cannot race a console action. (The one-off itself may still leave zero holders; that is its purpose.)
  8. Every row a console request writes for `granted`, `revoked` or `recovery_regrant` carries the actor and the ticket, and the database refuses such a row without a ticket.
  9. The audit view and the operator list answer IDs, keys, tickets and times only. No route answers an address. Filters are in the body, never the URL. A page is at most 100 rows.
  10. Revoking from the console ends the target's sessions: their next ops request answers `401`.
  11. The acting operator's roles are read again inside the locked transaction. An operator revoked while their request waited for the lock is refused (`forbidden`), so D1 and D5 never run on stale roles.
  12. Clean-up rows for closed enrolment windows carry no actor and no ticket, so the audit view never shows them as an operator's action.

## Contracts

All `POST`, JSON only, IDs in the body, `surface: "ops"`, `billing: "exempt"`, `no-store`. Zod schemas in `packages/contracts`.

| Route                       | Body                                             | Permission              | Answer                                        |
| --------------------------- | ------------------------------------------------ | ----------------------- | --------------------------------------------- |
| `/v1/ops/operators/list`    | `{}`                                             | `ops.operators.view`    | rows as above                                 |
| `/v1/ops/operators/find`    | `{email}`                                        | `ops.operators.view`    | `{userId}` or `404`                           |
| `/v1/ops/operators/options` | `{}`                                             | `ops.operators.manage`  | passkey options                               |
| `/v1/ops/operators/grant`   | `{email, roleKeys, ticketReference, assertion}`  | `ops.operators.manage`  | `{userId, enrolmentCode, enrolmentExpiresAt}` |
| `/v1/ops/operators/revoke`  | `{userId, ticketReference, assertion}`           | `ops.operators.manage`  | `204`                                         |
| `/v1/ops/operators/recover` | `{userId, roleKeys, ticketReference, assertion}` | `ops.operators.recover` | `{enrolmentCode, enrolmentExpiresAt}`         |
| `/v1/ops/audit/events`      | `{subjectId?, includeRoutine?, cursor?, limit?}` | `ops.audit.view`        | `{events, nextCursor}`                        |

Error bodies are `{"error": <word>}` with the words `fresh_required`, `self`, `already_operator`, `last_holder`. Other refusals are empty `400`, `401`, `403` or `404`, as the existing ops routes answer.

No events published. No website collection, island or block.

## Cost

No new AWS resource.

## Risks

| Risk                                                                | Mitigation                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A `platform_admin` makes themselves or a friend `platform_security` | D1, setting 2; self refused, setting 4.                                                                                                                                                                                                    |
| A stolen ops session grants a new operator                          | A fresh passkey with user verification in the request; the new operator still needs the code and an email code to enrol.                                                                                                                   |
| The console locks everyone out                                      | D5's guard; the one-off remains the way back.                                                                                                                                                                                              |
| Address enumeration                                                 | Lookups only after the passkey (grant) or with the view permission (find), to at most two roles; answers never echo the address.                                                                                                           |
| The enrolment code leaks                                            | Shown once, `no-store`, never logged; the runbook keeps the private-channel rule; a leaked code alone cannot enrol without the email code.                                                                                                 |
| Two operators act at once                                           | The roster lock; the actor's roles read again under it (setting 11); today's per-user lock stays.                                                                                                                                          |
| An operator uses a second identity they control                     | Self refusal compares user IDs, so an operator can grant a second address of their own, and a `platform_admin` can make it `platform_admin`. D1 stops it reaching `platform_security`. Accepted until two-person rules; named in ADR 0028. |
| Probing which addresses are operators                               | **Find** needs `ops.operators.view` (two roles) but no fresh passkey, and answers only the operator's user ID or "no operator". Accepted: the list already shows how many operators there are, and no address is echoed.                   |
| Old rows read wrongly                                               | Null actor shown as "Not from the console"; the audit view's actor rule is pinned by a test with old-shape rows.                                                                                                                           |

## Laravel parity

None replaced. Laravel's staff accounts are the `is_developer` and `is_admin` flags on a parish's own users, set in its database, not from a screen. Developer accounts are hidden from the parish's Users & Roles (`UsersRolesController.php:18-26`, `:94-119`). Operators here are separate ops identities with no tenant membership, so they never appear in a community's Users & Roles. Laravel's contact activity log (`ContactActivityLogController`) is tenant audit, not this chunk. Acting inside a community is area 5 (A7).

## Out-of-band

- **ADR 0028:** records D1, D2 and D4, and amends ADR 0015 point 1: a `platform_security` operator may recover another operator from the console, still by one person, with the review date unchanged. The number assumes A2, A5 and A6 take 0025 to 0027. Whichever merges later renumbers.
- **Architecture §11.4:** the recovery sentence names the console path.
- **Runbook:** `ops-operator.md` opens with "Use the ops console first", keeping the one-off for self-recovery and lock-out.
- **Staging proof:** covered by the next milestone staging proof after merge (AGENTS.md §6), with an A1 harness journey that grants a synthetic operator, enrols them, and revokes them. Staging stays parked in this chunk.
- No new subprocessor. No legal sign-off.
