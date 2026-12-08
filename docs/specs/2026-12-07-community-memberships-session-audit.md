# Spec: Community memberships and tenant session audit

Slug: community-memberships-session-audit
Status: approved (2026-12-07, Adnan Bin Hossen)
Architecture refs: §6.3, §10 rule 9 (`CommunitySwitcher`), §11.1 (Organisation membership, Sessions, several communities), §12.1, §17, §19.2; ADR 0004, ADR 0020, ADR 0021, ADR 0022, ADR 0023 points 4 to 7; AGENTS.md §1 rules 2 and 5; §2; §3; §6; §7; §8. Lane B row B2 of `docs/work-split.md` (Day one), grouping the roadmap rows `Community memberships endpoint` and `Tenant session audit`. Laravel inventory at commit `d4ddcf41` of the Laravel Community Hub repository. Feature list: the owner's Laravel feature decisions page (updated 2026-11-04), group J ("Sidebar: shows the parish name at the bottom"). Layout and rules: the admin UI handoff ("CommunitySwitcher shown only when the user has more than one community"; keep every Laravel feature; WCAG 2.2 AA; Australian spelling; browser check at desktop and 375px in light and dark). Depends on `Admin design shell`, `User invitations`, `Two-factor for staff` and `Users & Roles people details`, all on `main`. Staging stays parked.

## Problem

A staff member who opens the admin types the community's slug into a "Community" text field in the sidebar (`apps/admin/src/community.tsx:65-107`) before any screen works. Nothing tells them which communities they belong to, and the sidebar never names the parish they are working in. `CommunitySwitcher` (`packages/ui/src/community-switcher.tsx`) was built in `admin-design-shell` and is not rendered, because no route lists a user's communities (`docs/specs/2026-11-03-admin-design-shell.md`).

Tenant sign-in and sign-out leave no record. Operator sessions are recorded in `identity.operator_events`, tenant sessions are not, so nobody can tell when a staff account was last used, and a refresh-token reuse that ends a session family leaves no trace. Laravel's Users & Roles list has a "Last Login" column and its user page a "Last Login" field; core shows neither.

## Why this is the full form and why it is sensitive

The short form does not apply: the chunk adds a migration and a definer function that reads across organisations (§3). It touches **authentication** (the sign-in and sign-out paths write the new record) and **tenancy** (a function that lists one user's grants in every organisation), so it is sensitive under AGENTS.md §2 and needs the second fresh-context review when the pull request opens.

Two modules change, `core/identity` and `core/access`, with `packages/db` (the migration), `packages/contracts`, `packages/ui` and the admin. The definer function reads `platform.communities` inside the database (as ADR 0023 point 6 allowed for the support reset), so no `core/tenancy` code changes.

## Scope

**In**

1. **Session record.** A new `identity.session_events` table, ids only, written in the same transaction as each tenant session event: a completed sign-in, a sign-out, and a session family ended because a used refresh token came back.
2. **Last sign-in.** `POST /v1/access/users/list` returns each visible user's latest sign-in time, and Settings → Users & Roles shows it as "Last sign-in".
3. **Memberships route.** `POST /v1/access/communities/list` returns the communities where the signed-in user holds a role, read through a new definer function `app.user_role_communities(p_user_id)` (O1).
4. **Admin.** The slug text field goes. On sign-in the admin loads the caller's communities, picks one, shows `CommunitySwitcher` when there is more than one, and shows the community's name at the bottom of the sidebar.
5. **ADR 0026** records the definer function and the session record (O1, O2, O3).

**Out**

- A community display name. Laravel's Site Title is the roadmap row `Community Info` (lane A, A10: "The Site Title is the community's name everywhere"). Until it ships, the route returns the slug as the label (D1). A10 changes the label's source; this chunk names the seam.
- Sign out of all devices and a list of active sessions: Profile Settings, row B3. B3 adds its own action to the same table.
- A screen that lists sign-in history. Neither Laravel nor the roadmap has one. A reader comes with the audit log screen.
- Other ways a tenant session ends: a second-factor reset (`second-factor-reset.ts:119-122`), `endOtherSessions` (`session.ts:445`), the attempt-limit revoke in `second-factor.ts`, and expiry. They are not recorded in this chunk. The table records sign-in, sign-out and refresh reuse only; B3 and later rows add their own actions.
- Failed sign-in attempts. The second-factor attempts are already in `identity.second_factor_events`; email code attempts are rate-limited and not recorded per attempt. Not changed.
- Refresh of a live session. Rotation happens every few minutes and records nothing new about who signed in.
- Operator, enrolment and `second_factor` sessions. Operator sessions are already in `identity.operator_events`; the others are steps before a sign-in.
- Mobile and member-portal community switching (architecture §10 rule 9, App Registry). Admin only.
- Checking on every tenant route that the caller holds a role in the slug they send. Today an unknown or foreign slug ends in the route's own permission refusal; that does not change.

## Behaviour

### Signing in and the community

- After a full tenant session starts (passkey sign-in, second step, or first factor set-up), the admin calls `POST /v1/access/communities/list` before it renders any community screen.
- **No community.** The page shows: "Your account is not part of any community yet. Ask your community's administrator to invite you." with a Sign out button. No nav items, and no community route is called. A person with no community who holds an invitation sees the screen that accepts it, still with no nav items; accepting reloads the list.
- **One community.** It is selected. No switcher is shown.
- **Several.** The last community chosen on this device (the existing `sessionStorage` key `community-hub.community`, now holding the community id) is selected if it is still in the list; otherwise the first in the list. A value stored before this chunk (a slug) is not an id in the list, so the first is chosen. `CommunitySwitcher` is shown at the top of the sidebar (and in the phone drawer).
- **A role with no permissions.** A user whose only role in a community carries no permissions (`member`, `finance`, or a custom role with none) still has that community listed, as `holdsAnyGrant` already treats them (D2). The admin shows what it shows such a user today: the Dashboard and no other nav item.
- **Switching** sets the new community, stores its id, and returns to the Dashboard, so no screen keeps another community's rows. Every screen's existing community-change handling (`detailGeneration` and the slug-keyed effects) continues to work, because the slug sent to the API is the selected community's slug.
- **Accepting an invitation** (`apps/admin/src/accept-invitation.tsx:136`) reloads the list after accepting and selects the invited community.
- **Error.** If the list call fails, the page shows "We could not load your communities. Try again." with a Try again button and a Sign out button. A `401` signs the user out as today.
- **Parish name.** The bottom of the sidebar (and of the phone drawer) shows the selected community's label in the sidebar's muted text, preceded by visually hidden text "Current community:". It is text, not a control, and carries no `aria-label`.
- **List order.** By label, then by id, case-insensitive, in the route.

### Last sign-in on Users & Roles

- Each user row on Settings → Users & Roles whose details are shown gains "Last sign-in": the date of that user's latest recorded sign-in, in the browser's time zone, formatted `en-AU` (for example `7/12/2026`), date only as Laravel's list shows it. A user with no recorded sign-in shows "Never".
- A row whose details are hidden is a user not in the route's `emailUserIds` (`apps/api/src/access-routes.ts:981-988`): a user linked to a minor or to a person the community cannot read, for both callers. The API never reads a sign-in time for those users and returns `lastSignedInAt: null` on their rows, in the non-admin branch (`:1017-1031`, beside `awaitingSetupCode: false`) and in the admin branch alike. A community admin sees such a row as today (`minor: true`, no name, email or phone) and no sign-in time either: a child's account activity is a child's data, and ADR 0017 gives the admin only the per-field View, which this chunk does not extend. The admin renders no "Last sign-in" on a row that is `minor: true` or has no email, so a hidden row never reads "Never".
- Users who signed in before this chunk ships show "Never" until their next sign-in. There is nothing to backfill from: `identity.sessions` has no creation time, and rotation inserts new rows.
- It is a sign-in anywhere on the platform, not in this community: a sign-in does not choose a community (O3).
- Not sortable or filterable, as in Laravel.

## Data

### `identity.session_events` (migration `0030`)

| Column           | Type                  | Classification | Notes                                                                                                                       |
| ---------------- | --------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `id`             | uuid PK               | internal       |                                                                                                                             |
| `user_id`        | uuid, not null        | internal       | no foreign key to `identity.users`, as `identity.second_factor_events.user_id`: the record outlives the user (amendment A1) |
| `action`         | text, not null        | internal       | CHECK in (`signed_in`, `signed_out`, `family_revoked`)                                                                      |
| `method`         | text, null            | internal       | CHECK in (`passkey`, `totp`, `backup_code`, `factor_setup`); not null exactly when `action = 'signed_in'`                   |
| `refresh_family` | uuid, not null        | internal       | the session family the event belongs to                                                                                     |
| `occurred_at`    | timestamptz, not null | internal       | the caller's injected clock                                                                                                 |

- No request id: the six sign-in functions take none today, and the record is about the account, not the request (D3).
- Index `(user_id, occurred_at)` (project owner condition, O2), for the last sign-in read.
- No IP address, user agent, email, community or organisation id. Identity tables have no `org_id` (AGENTS.md §1 rule 2, architecture §6.3).
- Grants: migration `0000_schemas.sql:15` gives `identity` `SELECT, INSERT, UPDATE, DELETE` on new identity tables by default, so `0030` runs `REVOKE UPDATE, DELETE, TRUNCATE ON identity.session_events FROM identity, PUBLIC` and `REVOKE ALL ON identity.session_events FROM app, platform, PUBLIC`, as `0012` and `0024` did (project owner condition, O2). `identity` keeps `SELECT, INSERT`. `app` and `platform` have no `USAGE` on the `identity` schema either.
- `modules/core/identity/module.manifest.ts` `dataClasses` and its `domain/manifest.test.ts` list every column as `internal`, in the migration task.
- Retention: kept as `identity.operator_events` is, until audit retention is designed (O2). With no foreign key (amendment A1), erasing a user leaves that user's rows: ids, enums and times only, no personal data. The retention design decides whether erasure also removes them.

### `app.user_role_communities(p_user_id uuid)` (migration `0030`)

- Returns `table(community_id uuid, slug text)`: the communities where `p_user_id` holds an `app.community_role_grants` row, plus every community of an organisation where it holds an `app.organisation_role_grants` row. Distinct. No organisation id, no role.
- It reads `platform.communities` (schema-qualified) to expand an organisation grant into its communities and to return the slug. This is an `app`-schema function reading a `platform` table, as ADR 0023 point 6 allowed for `app.record_support_factor_reset`; it holds for the same reason (`migrator` owns `platform.communities`) and is part of O1.
- A user link without a role does not count (D2).
- Definer pattern of ADR 0020, 0021 and 0023: owned by `migrator`, `SECURITY DEFINER`, `SET search_path = pg_catalog, app`, `REVOKE ALL … FROM PUBLIC`, `EXECUTE` to `app` only. It fails closed if `app.org_id` or `app.community_id` is set, tested as `coalesce(current_setting('app.org_id', true), '') <> '' or coalesce(current_setting('app.community_id', true), '') <> ''` (the `0025` form, because `withUnscopedAppTransaction` sets both to `''`), so an unset (`NULL`) or empty scope runs and a non-empty one raises; it raises on a null argument (project owner condition, O1).
- To see other organisations' rows it needs policies strictly `FOR SELECT TO migrator USING (true)` on `app.community_role_grants` and `app.organisation_role_grants`, the same shape as `organisation_members_definer_read` (`0025`). Both tables keep `FORCE ROW LEVEL SECURITY`. Nothing changes for `app` or `PUBLIC`.
- Accepted residual: the function answers for any user id it is given. Only code that opens `withUnscopedAppTransaction` can call it, and the ADR 0023 repository scan (pin 40 in `apps/api/src/ops-isolation.test.ts`) is extended to allow `withUnscopedAppTransaction` and this function on this single route only, which passes the session's user id (project owner condition, O1). ADR 0026 records this as ADR 0023 recorded "a boolean about other organisations".

No other column changes. No `app` table is added.

## Rules touched

- **Authentication.** Every place that creates a `tenant` session with a factor writes one `signed_in` row in the same transaction, through an optional `record: { method }` argument on `createSessionInTransaction` (`session.ts:151-183`), which carries the family id it uses (`input.refreshFamily ?? newId()`, `:162`): passkey sign-in (`modules/core/identity/infrastructure/passkey.ts:490`), the second step by app code or backup code (`second-factor.ts:763`, `:775`), the passkey second step (`second-factor.ts:1690`) and first-factor set-up (`second-factor.ts:600`, `:1558`). If the row cannot be written the session is not created. These six are the only tenant `createSessionInTransaction` calls.
- `endSession` (`session.ts:407-442`) writes `signed_out`, and the reuse branch of `refreshSession` (`session.ts:380-393`) writes `family_revoked`, each only for a `tenant` family and only when its revoking `UPDATE` changed at least one row (read through `returning`), in the same transaction. So operator reuse (`operator.ts:949-952` calls `refreshSession` with `kinds: ["operator"]`), a `second_factor` sign-out, ending an already ended session, and reuse after sign-out write nothing.
- An email code alone (`email-otp.ts:135`, a `second_factor` session) writes nothing: it is not a sign-in yet.
- **Tenancy.** The memberships route accepts only an active tenant session and reads only the caller's own grants, for the user id of that session, never from the request body. The body is strict and empty. The answer carries `Cache-Control: no-store` (project owner condition, O1).
- **Privacy.** Last sign-in is read and shown only for users whose details the caller already sees (the route's `emailUserIds`, `access-routes.ts:981-988`). It never reaches a log line, an audit row or the URL.
- **Permissions.** No new permission. The memberships route needs only a full tenant session (`readSession` defaults to `kind = tenant` with a factor).
- **Billing.** The memberships route is marked `billing: "exempt"`: it names no community, so there is no organisation to check, and it writes nothing. The users list route keeps its existing marking.
- **Hostname.** The memberships route is `surface: "tenant"` and checks the API hostname first (`foreignHost`), as the other access routes do.
- **Manifest.** No new permission, entitlement, event or website key. New data classes for `identity.session_events` (above).

## Contracts

- `POST /v1/access/communities/list`, in `apps/api/src/access-routes.ts` beside `users/list`. Body `{}` (strict). `200` `{ communities: [{ id: uuid, slug: string, label: string }] }` with `Cache-Control: no-store`. `401` with an empty body when there is no full tenant session. `400` for any body field. No `communitySlug`. Zod in `packages/contracts/src/access.ts`: `listCommunitiesBody`, `communityListItem`, `listCommunitiesResponse`. `label` is the slug until `Community Info` (D1).
- `POST /v1/access/users/list` response: `userListItem` gains `lastSignedInAt: string (ISO 8601) | null`, on every row. `null` when there is no recorded sign-in, and always `null` on a row whose details are hidden (not read).
- `AppSidebar` (`packages/ui/src/app-sidebar.tsx`) gains an optional `communityName?: string` prop rendered at the bottom; `CommunitySwitcher` is unchanged.
- Audit action names: none. The session record is not the tenant hash chain (`app.audit_events` needs an organisation, and a sign-in chooses none, see O2).
- No event, no website collection, no outbound call.

## Risks

| Risk                                                                                            | Mitigation                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The definer function leaks another organisation's data                                          | Returns community ids and slugs for one user id only; the one route that calls it takes that id from the session; raises inside tenant scope; `SELECT`-only policies to `migrator`; a two-organisation, two-user test asserts each user's exact set; pin 40 allows one caller. |
| Any future unscoped code could ask about any user                                               | Accepted residual, recorded in ADR 0026; pin 40 is the control, and loosening it in this chunk is named in the pull request.                                                                                                                                                   |
| The route trusts a user id from the request                                                     | The body is strict and empty; a test sends a `userId` field and gets `400`; under pin 19's weakening the route returns that user's communities instead, so the `400` test fails.                                                                                               |
| Sign-in succeeds without its record, or the record is written for a refused sign-in             | Same transaction as the session insert; a test per sign-in site; a refused second step writes no `signed_in`.                                                                                                                                                                  |
| False or misattributed sign-out records                                                         | Written only for `tenant` families and only when a row was revoked; tests for operator reuse, `second_factor` sign-out, double sign-out and reuse after sign-out.                                                                                                              |
| The record holds personal data                                                                  | Columns are ids, enums and times only; a test asserts the column list; no IP, user agent or request id.                                                                                                                                                                        |
| Last sign-in read or shown for a minor-linked or unreadable user                                | Read only for `emailUserIds`; `null` on hidden rows for both callers; fixtures give those users a recorded sign-in, so the test fails if it leaks.                                                                                                                             |
| Admin shows another community's rows after a switch                                             | Switching returns to the Dashboard and every screen's community-change guard stays; a test switches with a pending response and expects the stale one ignored.                                                                                                                 |
| Cross-organisation activity: last sign-in reveals that a user signed in to another organisation | Accepted by the project owner (O3 (a)); recorded as a residual in ADR 0026.                                                                                                                                                                                                    |
| Rows of an erased user remain                                                                   | Ids, enums and times only (no personal data); no foreign key, as `identity.second_factor_events` (amendment A1); the retention design under O2 decides erasure.                                                                                                                |
| Migration number clash with another lane                                                        | `docs/work-split.md`: regenerate on clash.                                                                                                                                                                                                                                     |

## Laravel parity

Laravel source read at `d4ddcf41`: `resources/js/Pages/UsersRoles.jsx`, `resources/js/Pages/ViewUser.jsx`, `resources/js/Layouts/CommunityHubLayout.jsx`, `app/Http/Controllers/UsersRolesController.php`, `app/Http/Controllers/Auth/AuthenticatedSessionController.php`, `app/Http/Requests/Auth/LoginRequest.php`, `app/Models/User.php` and the users migrations. The finding that nothing writes `users.last_login` comes from a search of `app/`, `routes/` and the JavaScript at that commit: the only references are the model, the migrations and the two read sites.

| Laravel screen or feature                                                  | Fields                                       | Filters, sort                                        | Actions | Permission             | Empty and error states | Export | Here                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------- | ------- | ---------------------- | ---------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Users & Roles list, "Last Login" column (`UsersRoles.jsx:401`, `:463-465`) | date only, M/D/YYYY                          | none (search and role filter do nothing, `:353-372`) | none    | the Users & Roles page | "Never"                | none   | **Kept:** date only, "Never" when empty, not sortable or filterable. Named "Last sign-in", core's wording since `admin-design-shell`; Australian day-first date order, as every core screen. Core records the value; Laravel never wrote it.                      |
| User page, "Last Login" (`ViewUser.jsx:160-166`)                           | date and time (`formatDateTime`)             | n/a                                                  | none    | the user page          | "Never"                | none   | Core has no separate user page; the Users & Roles row is where a user's details live, and it shows the date as the Laravel list does. Date and time is not added (that would change the list).                                                                    |
| Sidebar site logo and Site Title (`CommunityHubLayout.jsx:463-479`)        | logo, `site_title`, fallback "Community Hub" | n/a                                                  | none    | any staff              | fallback title         | n/a    | **Changed by the owner** (decision J, 2026-11-04): the community name moves to the bottom of the sidebar. Until `Community Info` ships it is the slug. The logo stays the Community Hub mark from `admin-design-shell`; the community logo is `Community Info`'s. |
| Deactivated-account block at sign-in (`LoginRequest.php:53-59`)            |                                              |                                                      |         |                        |                        |        | Not this chunk: row B2b (deactivate a staff user).                                                                                                                                                                                                                |
| Sign-in throttle (`LoginRequest.php:46`, `:71`)                            |                                              |                                                      |         |                        |                        |        | Already in core (email code and second-step limits). Unchanged.                                                                                                                                                                                                   |
| Login history, community switching, active sessions                        |                                              |                                                      |         |                        |                        |        | **None in Laravel.** Laravel is single-community and records no sign-ins.                                                                                                                                                                                         |

No Laravel feature is dropped. The one change (the sidebar name) is the owner's decision J. "Last sign-in" shows the date only, as Laravel's list does.

## Decisions taken by the chunk owner's reviewer (tell the chunk owner)

- **D1. Community name.** Return the slug as `label` now; `Community Info` (A10) supplies the Site Title later. Rejected: a `name` column on `platform.communities` now, because A10 owns the Site Title and would have to move or duplicate it.
- **D2. Which communities count.** A community role grant, or an organisation role grant (all that organisation's communities), whatever permissions the role carries, matching `holdsAnyGrant`. A link alone does not.
- **D3. What is recorded.** Sign-in with method, sign-out, family ended by refresh reuse, for tenant sessions only. Not refresh, not failed attempts, not the other revocations, no request id.
- **D4. Last sign-in wording and format.** "Last sign-in", `en-AU` date only, "Never".
- **D5. Start-up choice.** Last used on this device, else the first by label; switching returns to the Dashboard.

## Owner decisions (§12, project owner)

Answered by the project owner on 2026-12-07: **(a) on O1, O2 and O3, and ADR 0026**, with the conditions below, each written into this spec where it applies.

- **O1. A third definer function that reads across organisations and reads `platform`.** (a) `app.user_role_communities(p_user_id)`. Rejected: (b) a copy of each user's communities in `identity` (a second source of truth, as ADR 0023 option C); (c) one scoped transaction per organisation on every sign-in. Conditions: both new policies strictly `FOR SELECT TO migrator USING (true)`; `SET search_path = pg_catalog, app`; `REVOKE ALL … FROM PUBLIC`; `GRANT EXECUTE … TO app`; fail closed if `app.org_id` or `app.community_id` is set; the ADR 0023 repository scan allows `withUnscopedAppTransaction` and this function on this single route only; the route accepts only an active tenant session, takes the user id from the session and answers `Cache-Control: no-store`; tests cover an unset (`NULL`), an empty (`''`) and a non-empty scope, and the expansion of `organisation_role_grants` through `platform.communities`.
- **O2. Where tenant sign-ins are recorded.** (a) `identity.session_events`, ids only, kept like `identity.operator_events` until audit retention is designed (which also covers erasure). Rejected: (b) a row in each organisation's `app.audit_events` chain. Conditions: `REVOKE UPDATE, DELETE, TRUNCATE … FROM identity, PUBLIC`; index `(user_id, occurred_at)`; a sign-in row on every path that creates a tenant session, first-factor set-up included; a sign-out row only when a live tenant session is actually revoked.
- **O3. Last sign-in across organisations.** (a) One platform-wide time, shown only for users listed with their details. Rejected: (b) last active in this community. Conditions: `lastSignedInAt: null` in the non-admin minor-linked branch, beside `awaitingSetupCode: false`; the spec states what a community admin sees for a minor-linked user (Behaviour above: `null`); ADR 0026 records the cross-organisation time as a residual.

## Out-of-band

No legal sign-off. Architecture change: ADR 0026 (O1, O2, O3), and architecture §11.1 "Sessions" gains one sentence on the session record, "Organisation membership" one on the definer read. No new subprocessor, AWS resource or cost. Staging stays parked; the next milestone proof (lane A) covers sign-in, the switcher and last sign-in on the staging hostname.
