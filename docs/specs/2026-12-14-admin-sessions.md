# Spec: Admin sessions (A7a)

Slug: admin-sessions
Status: approved (2026-12-14, Abdus Salam)
Architecture refs: §11.4, §12.1, §12.3, §17; AGENTS.md §1 rules 1, 4, 5; ADR 0017, ADR 0023, ADR 0028, ADR 0032; new ADR 0034. Work split row A7, first part. Project owner decisions 2026-12-06 (admin sessions) and 2026-12-14 (build as A7a, then A7b; bulletins, notices and events hold no children's details, which live only in contacts and form submissions).

## Problem

A community asks Community Hub support for help: "set up our Christmas events", "turn on the Notice Board", "fix our Mass times". Today an operator can't do it. There's no way for an operator to work in a community's admin, and the §11.4 grant was never built. The operator has to talk staff through each click.

## Scope

In:

- **Starting a session.** An operator starts an admin session for one community from the ops console, with a ticket reference and their passkey.
- **The admin app opens as that community,** with a support banner and **End session**.
- **The session lasts** until the operator ends it, their ops sign-in ends, or their operator grant is revoked.
- **Safe screens only.** The session can use the admin screens that hold no sensitive data: Module toggles, Service times, Bulletins, Notice Board, Events (without RSVP lists or exports), Giving campaigns, the file uploads these use, and the shell itself (the community list, scoped to the session's community, and capabilities).
- **Everything else is refused,** both in the API and in the admin's navigation.
- **Audit.** Every start, end and write is in the community's audit log under the operator's id, and every start and end is in the ops audit with the ticket.
- **Documents.** ADR 0034, `architecture.md` §11.4, AGENTS.md §1 rule 1 and `docs/ops-console.md` §5.

Out (A7b):

- masked people, family, group, RSVP, donor and users screens;
- overwriting a masked field without seeing it;
- `platform_admin` adding users and giving roles, pending a community admin's confirmation.

Out (other):

- break-glass;
- an audit log screen in the admin;
- telling the community when a session starts (the owner decided: no notice).

## Behaviour

**Screens that stay closed in A7a**, beyond everything that holds people data:

- General settings: it's the billing screen, and `billing.*` is excluded.
- Giving settings: its writes need a staff fresh second factor.
- Profile, Security and Help & Support: these are a staff member's own pages.

**Who can start one.** `platform_admin`, `platform_support` and `platform_security`, through a new key `ops.admin_sessions.open`.

**Starting from the ops console.**

1. On an organisation's page each community row has **Open admin**. It's hidden from an operator without the key.
2. The dialog asks for a ticket reference, in the same format as other ops tickets (3 to 32 characters: letters, digits, hyphen), then for the operator's passkey.
   - `POST /v1/ops/admin-sessions/options` with `{ organisationId, communityId, ticketReference }` issues the passkey challenge. The challenge is bound to those three values.
3. `POST /v1/ops/admin-sessions/start` takes the same three values and the assertion. An assertion whose challenge was issued for other values is refused, so a captured assertion can't open a different community. It checks, in this order:
   1. Origin;
   2. the operator role;
   3. the body;
   4. the assertion, with the role read again (`verifyAssertionAndRecheck`);
   5. that the community exists, belongs to the organisation and isn't closed.

   Refusals:

   - 404 `community_not_found`;
   - 409 `community_closed`;
   - the usual 401 and 403 for a missing session, role or assertion.

4. On success:
   1. It writes an operator event `admin_session_started` with the ticket, organisation and community.
   2. It creates the `support` session, bound to the operator's session family, the organisation and the community.
   3. It writes a tenant audit row `support.session.started`. The actor kind is `support`, the actor is the operator's user id, and the target is the community. It holds no ticket.
   4. It creates a one-time handoff code.

   The answer is `{ handoffCode }` with `Cache-Control: no-store`.

5. The ops console opens `https://<admin host>/#support=<handoffCode>` in a new tab.

   If the operator event can't be written, nothing else is created, and the answer is 503.

   If the tenant audit row fails, the session is not handed off. The session is ended, an `admin_session_ended` operator event is written with the reason `incomplete`, and the answer is 500 `incomplete`.

**The handoff code.**

- 32 random bytes, base64url, stored only as an HMAC with the identity key, as session tokens are.
- Valid for 60 seconds and usable once.
- Bound to the session it hands off.

**Entering the admin.**

1. The admin's `main.tsx` reads `#support=` the way it reads `#invite=`, holds the code in memory and strips the fragment before the router loads.
2. It calls `POST /v1/auth/support-session/claim` `{ code }` on the auth hostname.
3. A valid, unused, unexpired code whose operator session and grant are still live answers `{ accessToken, community: { slug, name } }`, with `no-store`. The code is used up.
4. Anything else answers 401 `invalid_code`, and the admin shows "This support link has expired. Open the community again from the ops console."
5. The admin stores the token like a staff token, with a marker that this tab is in a support session. The tab opens on that community.

**The support banner.** The admin shows a banner above the content on every page in a support session:

- **Text:** "Support session for <community name>. Sensitive information is not available. Every action is recorded."
- **Button:** **End session**.
- **Contrast:** it meets WCAG 2.2 AA in light and dark.
- **Layout:** at phone width it wraps above the content and doesn't cover it.

There's no community switcher: the session is for one community. The user menu shows **End session** in place of **Sign out** and **Sign out everywhere**, and no Profile, Security or Help & Support. Those are the operator's own staff pages, and an operator has none.

**Lifetime.**

- The session is bound to the operator's ops session **family** (`refresh_family`), not one row of it. The ops console rotates its session every 15 minutes, and a rotation keeps the admin session alive.
- The support token's access and absolute expiry are both the operator family's absolute expiry: at most eight hours from the operator's sign-in. There's no refresh, and none is needed.
- Every request checks that:
  - the family is unrevoked and before its absolute expiry. An idle ops tab whose access token has lapsed doesn't end the session;
  - the operator still holds an active grant.

**Ending.**

- **End session** calls `POST /v1/auth/session/end` with the token.
- The server ends the support session and writes `support.session.ended` (tenant audit) and `admin_session_ended` (operator event).
- The tab clears its token and shows "Support session ended. You can close this tab."
- A support session also ends when:
  - the operator's ops session family ends (sign-out, expiry or revocation);
  - the operator's grant is revoked;
  - the operator ends it from the ops console (a route lists the operator's own open sessions, `POST /v1/ops/admin-sessions/{list,end}`).

  Every API read of a support session checks the operator's session family and the active grant, so an ended operator session ends the admin session on its next call. The next call answers 401 and the admin shows the ended message. A support session never goes to the staff sign-in page, and the A14 return path is not stored for it.

**What a support session can do.**

- **Each route opts in.** The tenant API's session read accepts `tenant` sessions only, unless a route opts in to `support`. A route opts in only if its answer holds no `restricted` or `confidential*` field, nothing about a minor, no export and no per-donor giving.
- **The opted-in routes are one list in code** (`SUPPORT_SESSION_ROUTES`). A test sends a support token to every tenant route and fails if any route outside the list accepts it.
- **Candidate routes.** The plan confirms each one by reading its answer:
  - the community list, which for a support caller returns only the session's community;
  - capabilities;
  - `/v1/auth/session/end`, for End session;
  - Module toggles;
  - Service times;
  - Bulletins;
  - Notice Board, including approve;
  - Events and event detail (not RSVP lists, RSVP add or export);
  - Giving campaigns;
  - file uploads used by these.

  The profile header's `/v1/account/profile/read` isn't opted in. In a support session the header shows "Community Hub support" in place of a name.

- **Staff names.** Bulletins show their author, notices their author and events their organiser. These are staff names, not `restricted` or `confidential*` fields, and they are shown.
- **Children.** By the project owner's decision (2026-12-14), bulletins, notices and events hold no children's details. Children's details live only in contacts and form submissions, and both stay closed.
- **Permissions.**
  - On an opted-in route, a support session holds a fixed set, the same for every operator role: `entitlements.view`, `entitlements.manage`, `service_times.manage`, `bulletins.manage`, `notices.manage`, `notices.approve`, `events.manage` and `giving.manage`.
  - It holds no `people.*`, `access.*`, `groups.*`, `giving.view`, `giving.refund`, `giving.export`, `giving.settings` or `billing.*`.
  - A support caller's user id is the operator's identity user. Permission checks never read that user's own tenant grants: a support caller holds the fixed set and nothing else.
  - Module toggles change entitlements only, never billing. The plan confirms this, and a toggle that would change a price or a subscription stays closed.
  - Entitlements apply as for staff.
  - A route that writes something a staff member's fresh second factor protects stays closed. An operator has no tenant second factor.
- **Scope.** The session works only in its community. A `communitySlug` for any other community answers 404, as for a stranger.
- **Capabilities.**
  - The capabilities answer for a support session carries `supportSession: { communityName }`.
  - `holdsPermission` is true only for the fixed set, and every role flag is false.
  - The sidebar therefore shows only the safe screens.
- **Opening a closed screen.**
  - Opening a closed screen by its path shows "Not available in a support session", not an error.
  - A refused route answers 403 `support_session_refused` and writes a denial audit row with actor kind `support`.

**Audit of actions.**

- Every write by a support session on an opted-in route writes its existing audit rows with `actor_kind = 'support'` and the operator's user id, never `user`.
- It also writes one `support.session.action` row with the route name as its purpose, even where the route doesn't audit staff writes.
- Reads aren't audited, beyond what the route already does for staff.

**Empty and error states.**

- Ops dialog: the ticket format error is shown inline, and a cancelled or failed passkey says so.
- A 503 or 500 says the session wasn't opened and nothing was handed off.
- The admin: an expired or used link shows the expired message, and a network failure on claim shows "Couldn't open the support session. Try again from the ops console."

## Data

Migration 0044, identity and platform only, expand only:

| Table and column                                                                       | Class    | Notes                                                                                        |
| -------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------- |
| `identity.sessions.kind`                                                               | internal | The check gains `support`.                                                                   |
| `identity.sessions.support_org_id`, `support_community_id`                             | internal | Set only for `support`. A check requires both for `support` and neither otherwise.           |
| `identity.sessions.operator_family`                                                    | internal | The ops session family that started it. Required for `support`.                              |
| `identity.support_handoffs` (`id`, `session_id`, `code_hash`, `expires_at`, `used_at`) | internal | One row per handoff. The code is never stored in clear, only as an HMAC.                     |
| `identity.passkey_challenges`                                                          | internal | An admin-session challenge records the organisation, community and ticket it was issued for. |
| `identity.operator_events.action`                                                      | internal | Gains `admin_session_started` and `admin_session_ended`.                                     |

- No `app` table changes.
- `app.audit_events` already has `actor_kind = 'support'`. The new actions and purposes are `support.session.started`, `support.session.ended`, `support.session.action` and `support.session.refused`.
- Nothing here is filtered, sorted or aggregated while encrypted. Nothing is encrypted.

## Rules touched

- **Authentication.**
  - It's a new session kind.
  - A passkey assertion is needed to start a session.
  - The handoff code is one-time and short-lived.
  - Every request re-checks the operator session and the grant.
- **Tenancy.**
  - A session is bound to one community, and other slugs answer 404.
  - Reads and writes use the `app` role with the tenant scope set.
  - The `platform` role gains no privilege on `app`.
- **Children (§1 rule 4, ADR 0017).** No opted-in route returns anything about a minor. The route-list test fails if a route that serves minors' data is added to the list. Free-text content (bulletins, notices, events) holds no children's details, by the project owner's decision of 2026-12-14.
- **Residency (§1 rule 1).** An admin session counts as a grant. AGENTS.md rule 1 and §11.4 are amended by ADR 0034.
- **No personal data in URLs (§1 rule 5).** The handoff code goes in the fragment only, and holds no personal data. Ids go in bodies.
- **Permissions.** New ops key `ops.admin_sessions.open`, held by `platform_admin`, `platform_support` and `platform_security`.
- **Security settings to pin with must-fail tests:**
  - the route list;
  - the support permission set;
  - the community binding;
  - the handoff code's single use and expiry;
  - the operator-session and grant re-check;
  - actor kind `support` in audit;
  - the passkey on start, and its binding to the organisation, community and ticket;
  - the family binding, which survives an operator refresh.

## Contracts

- **Ops:**
  - `POST /v1/ops/admin-sessions/options`: `{ organisationId, communityId, ticketReference }` gives the passkey request options.
  - `POST /v1/ops/admin-sessions/start`: `{ organisationId, communityId, ticketReference, assertion }` gives `{ handoffCode }`.
  - `POST /v1/ops/admin-sessions/list`: the operator's own open sessions, as ids and community names.
  - `POST /v1/ops/admin-sessions/end`: `{ sessionId }`.
- **Auth:** `POST /v1/auth/support-session/claim`: `{ code }` gives `{ accessToken, community }`.
- **Tenant:** the capabilities answer gains an optional `supportSession`.
- **Manifest:** the identity and ops manifests declare the new ops permission and the operator event actions.
- **No website collection, island or block.**

## Risks

| Risk                                                         | Mitigation                                                                                                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A route that serves sensitive data accepts a support session | Refused by default, opted in by route. The test sends a support token to every tenant route.                                                                        |
| A future route forgets the rule                              | Default refusal. A route added to the list needs the list's test updated, and the reviewer checks its answer.                                                       |
| A leaked handoff code                                        | Fragment only, 60 seconds, single use, stored hashed, and it needs a live operator session and grant at claim.                                                      |
| A stolen support token                                       | Tab-only storage. Each request checks the live operator session and grant. It ends with the operator's sign-out and never outlives their eight-hour sign-in.        |
| Operator actions mistaken for staff actions                  | Actor kind `support` on every row, plus a `support.session.action` row per write.                                                                                   |
| An operator reaching sensitive data another way              | In A7a no operator adds users or roles, edits people, or exports anything, and the second-factor routes are closed. The A7b spec deals with user and role creation. |
| Cost                                                         | None: no new resource, and staging stays parked.                                                                                                                    |

## Laravel parity

None. The Laravel Community Hub has no way for its operators to work inside a community's admin. A search of its `app`, `routes`, `resources` and `config` (2026-12-14) found no impersonation, `loginAs` or super-admin route or middleware. This is new behaviour.

## Out-of-band

- **ADR 0034** needs the project owner's acceptance. It amends §11.4 and AGENTS.md §1 rule 1.
- **Legal:** the client terms need a clause that Community Hub staff may access a community to handle its requests. This is the project owner's step, and it is needed before production use.
- **New subprocessor:** none.
- **Sensitive:** yes (authentication, tenancy, children's data, residency). The second fresh-context review applies.
- **Staging:** covered by the next milestone proof.
