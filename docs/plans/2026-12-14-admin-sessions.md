# Plan: Admin sessions (A7a)

Spec: docs/specs/2026-12-14-admin-sessions.md
Status: approved (2026-12-14, Abdus Salam)
Branch: feat/2026-12-14-admin-sessions

Nine tasks, one commit each, each with its test first. Implementers run `pnpm gate` before reporting. Reports go to `.superpowers/sdd/task-N-report.md`, never `docs/plans/`.

**Migration wave.** Expand only: `0044_admin_sessions` (identity). Nothing is dropped or narrowed.

**Rollback.**

1. Revert the merge.
2. Migration 0044 stays. Its columns are nullable, and its checks allow every existing row. A later contract migration may drop them.
3. End any open `support` sessions with `update identity.sessions set revoked_at = now() where kind = 'support'`. This is a project-owner one-off in production.

**Must-fail runs.** Each security-relevant setting the spec names has a test, and a source change that must make that test fail. The implementer makes the change once, sees the test fail, restores the source, and reports the result. A weakened tree is never committed.

## Task 1: ADR and decision documents

Files:

- `docs/adr/0034-admin-sessions.md`;
- `architecture.md` §11.4: the "Admin sessions" paragraph says what A7a builds, and points to ADR 0034;
- `AGENTS.md` §1 rule 1: "under a grant" also covers an admin session ([ADR 0034]);
- `docs/ops-console.md` §5: admin sessions as specified, with A7b named;
- `docs/runbooks/ops-admin-sessions.md`: how to open and end a session, the ticket, and what to do if a child's details turn up in content.

Test: Prettier, and the traceability check sees the spec and the plan.

## Task 2: Migration and the support session kind

Files:

- `modules/core/identity/db/schema.ts` and `packages/db/drizzle/0044_admin_sessions.sql`, as in the spec's Data table.
- `modules/core/identity/infrastructure/session.ts`:
  - `SessionKind` gains `support`.
  - `computeSessionExpiries` for `support` sets the access expiry and the absolute expiry both to the operator family's absolute expiry. There's no refresh.
  - `readSession` keeps its default `kinds: ["tenant"]`.
- A new `modules/core/identity/infrastructure/support-session.ts`:
  - `startSupportSession({ operatorFamily, operatorUserId, orgId, communityId })` gives `{ sessionId, handoffCode }`. The code is stored as an HMAC with the identity key.
  - `claimSupportHandoff(code)` gives `{ accessToken, orgId, communityId }` or `invalid_code`.
  - `readSupportSession(token)` gives `{ userId, sessionId, orgId, communityId }` only while the operator family is unrevoked and before its absolute expiry (an idle ops tab with a lapsed access token doesn't end it), and the operator holds an active grant.
  - `endSupportSession(sessionId, reason)`.
  - Revoking an operator family (sign-out, revoke) ends its support sessions.
- Operator event actions `admin_session_started` and `admin_session_ended`.

Tests (identity integration):

- a code works once, and is refused after 60 seconds;
- `readSupportSession` still accepts after the operator's session is refreshed (rotated), and refuses after the operator signs out, after the operator session expires, and after the grant is revoked;
- a `support` row with no community fails the check;
- `readSession` with the default kinds refuses a support token.

Must-fails:

- skip `used_at` on claim: the second-use test fails;
- skip the grant re-check: the revoked-grant test fails;
- bind to the operator session row instead of its family: the refresh test fails;
- add `support` to `readSession`'s default kinds: the default-refusal test fails.

## Task 3: Ops start, list and end routes

Files:

- `apps/api/src/ops-admin-session-routes.ts`, wired where the other ops routes are wired;
- `packages/contracts/src/ops.ts`;
- the `ops.admin_sessions.open` key in `DEFAULT_OPS_PERMISSIONS` for all three roles;
- the ops manifest.

`options` issues a passkey challenge bound to the organisation, community and ticket. Start refuses an assertion whose challenge was issued for other values.

Start follows the spec's check order and write order:

1. the operator event (503 if it fails);
2. the session;
3. the tenant audit row `support.session.started`, with actor kind `support` and no ticket. If it fails, the session is ended, an `admin_session_ended` event with the reason `incomplete` is written, and the answer is 500 `incomplete`;
4. the handoff code, with `no-store`.

`list` shows the operator's own open sessions. `end` ends only the operator's own sessions.

Tests (api integration):

- the happy path, with each row written;
- 404 for another organisation's community;
- 409 for a closed community;
- a refusal with no assertion, with a role removed between the checks, and with an assertion whose challenge named another community;
- `list` and `end` can't see or end another operator's session;
- the ticket never appears in `app.audit_events`.

Must-fails:

- skip the assertion: the no-assertion test fails;
- skip the challenge binding: the other-community test fails;
- put the ticket in the tenant purpose: the no-ticket test fails.

## Task 4: Claim and end on the auth host

Files:

- `apps/api/src/auth-routes.ts`: `POST /v1/auth/support-session/claim`;
- `/v1/auth/session/end` accepts a `support` token, ends it and writes `support.session.ended` and `admin_session_ended`;
- `packages/contracts/src/auth.ts`.

Tests:

- claim answers the token and community with `no-store`;
- a second claim, an expired code and a code whose operator signed out all answer 401 `invalid_code`;
- end writes both rows, and the token answers 401 afterwards.

Must-fail:

- accept a used code: the second-claim test fails.

## Task 5: The support actor and the route list

Files:

- A new `apps/api/src/support-actor.ts`:
  - `SUPPORT_SESSION_ROUTES`, a frozen list of route paths;
  - `SUPPORT_PERMISSIONS`, the spec's fixed set;
  - `resolveCaller(token, route)` gives `{ kind: "user", userId }` or `{ kind: "support", userId, orgId, communityId }`. It accepts `support` only for a route in the list.
- Shared helpers used by the route modules:
  - a permission check that answers from `SUPPORT_PERMISSIONS` for a support caller;
  - a scope check that answers 404 when the slug's community isn't the session's;
  - an audit actor, `support` or `user`.
- Route modules aren't opted in yet. This task builds the mechanism, and a test route proves it.

Tests:

- **The exhaustive refusal test.**
  - It enumerates every tenant route from `buildRoutes` (`apps/api/src/index.ts`, as `route-seams.test.ts` does).
  - It sends a support token, with a body valid enough to reach the session check, to each route not in `SUPPORT_SESSION_ROUTES`.
  - Each must be refused (401 or 403, whatever the code) and read nothing.
  - The test fails if a registered route is missing from its enumeration.
  - `/v1/auth/session/end` is in the list.
- A support caller holds only `SUPPORT_PERMISSIONS`, even when the operator's identity user also holds tenant grants somewhere.
- Another community's slug answers 404.

Must-fails:

- add `people.view` to `SUPPORT_PERMISSIONS`: the permission test fails;
- drop the community check: the 404 test fails;
- accept `support` for any route: the exhaustive test fails.

## Task 6: Opt in the safe routes, with support audit

Files:

- The route modules for the shell's community list (scoped to the session's community) and capabilities, Module toggles, Service times, Bulletins, Notice Board, Events (list, detail, create, edit, delete; not RSVPs), Giving campaigns, and the file uploads these use.
- Every audit writer these routes reach that hard-codes `actorKind: "user"`. List each one in the report.
- In each module:
  - use `resolveCaller` and the shared helpers;
  - add the routes to `SUPPORT_SESSION_ROUTES`;
  - write audit rows with the caller's actor kind;
  - add one `support.session.action` row per successful write by a support caller.
- The capabilities answer gains `supportSession` and the support permission set.

Before opting a route in, read its answer and record in the report that it holds no `restricted` or `confidential*` field, nothing about a minor, and no per-donor giving. A route that fails this stays out and is reported. Confirm that a Module toggle changes entitlements only, never billing.

Tests (api integration):

- for each opted-in module, one support read and one support write succeed;
- the write's audit rows carry actor kind `support` and the operator's user id;
- a `support.session.action` row is written;
- the capabilities answer for a support caller shows only the fixed set.

Must-fail:

- write actor kind `user` for a support caller: the audit test fails.

## Task 7: The admin app

Files:

- `apps/admin/src/main.tsx` and a new `support-handoff.ts`: read `#support=`, strip it before the router, claim, and store the token with a support marker;
- `apps/admin/src/api.ts`: in a support session, a 401 shows the ended message;
- `apps/admin/src/shell-layout.tsx`: the header shows "Community Hub support" and makes no profile read;
- `apps/admin/src/community.tsx`: the list call works as before, and returns one community;
- the shell:
  - the support banner;
  - no community switcher;
  - the user menu with **End session** only;
  - the sidebar from capabilities;
- a "Not available in a support session" page for closed routes;
- the expired, ended and failed messages from the spec;
- A14's guard: a support session that ends goes to the ended message, never to `/sign-in`, and stores no return path.

Tests:

- a fragment code is claimed and stripped from the URL;
- the banner shows on every page;
- End session calls end and shows the ended message;
- a 401 in a support session shows the ended message;
- a closed route shows the refusal page;
- the sidebar hides closed screens;
- axe on the banner in light and dark.

Must-fail:

- leave the fragment in the URL: the strip test fails.

## Task 8: The ops console

Files:

- `apps/ops/src`: **Open admin** on each community row of the organisation page, behind `ops.admin_sessions.open`;
- the dialog with the ticket and passkey;
- open the admin URL with the fragment in a new tab;
- a small list of the operator's open sessions, with **End**.

Tests:

- the button is hidden without the key;
- a bad ticket is refused inline;
- a successful start opens the admin URL with `#support=`, and the code is never in a query or path;
- **End** calls the route;
- axe.

## Task 9: Roadmap and work split

Files:

- `docs/roadmap.md`:
  - split the Support access row into **Admin sessions (A7a)**, done;
  - **Admin sessions: masked screens and user management (A7b)**, not started;
  - break-glass is unchanged;
  - the snapshot's Last shipped.
- `docs/work-split.md`: A7 split into A7a **Done** and A7b, with the project owner's 2026-12-14 decisions recorded (two chunks; no children's details in bulletins, notices or events).

Test: Prettier.

Visual check by the reviewer, against a scratch mock API at 1280 and 375 widths:

- the ops dialog;
- the admin in a support session: the banner, the menu and a refused screen;
- the ended message.
