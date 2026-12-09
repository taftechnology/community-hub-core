Spec: docs/specs/2026-12-06-ops-communities.md

# Plan: Communities, community types and the first owner in the ops console

Slug: ops-communities
Status: approved (2026-12-06, Abdus Salam)
Branch: feat/2026-12-06-ops-communities
Sensitive: yes (tenancy, authentication). The owner's assistant runs the second review in a fresh session when the PR opens.

This plan assumes the spec's recommended answers to D1 to D8. A "no" to D2 or D6 replaces tasks 4 and 6 with a design that leaves the first owner to `provision-owner`, and needs a revised spec.

## Shape

| #   | Task                                                    | Main files                                                                                                     |
| --- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | Migration: types, names, pack, operator event columns   | `modules/core/tenancy/db/schema.ts`, `modules/core/identity/db/schema.ts`, `packages/db/drizzle/0027_*`        |
| 2   | Tenancy writes and reads                                | `modules/core/tenancy/domain/`, `infrastructure/`, `public/index.ts`                                           |
| 3   | Operator events for platform actions                    | `modules/core/identity/infrastructure/operator.ts`, `public/index.ts`                                          |
| 4   | Shared first-owner step and pin 42                      | `apps/api/src/first-owner.ts`, `provision-owner.ts`, `setup-code-route-scan.test.ts`                           |
| 5   | Extract the ops write guard (no behaviour change)       | `apps/api/src/ops-guard.ts`, `apps/api/src/ops-routes.ts`                                                      |
| 6   | Ops routes, contracts and directory fields              | `apps/api/src/ops-community-routes.ts`, `ops-routes.ts`, `packages/contracts/src/ops.ts`                       |
| 7   | Ops console screens                                     | `apps/ops/src/directory.tsx`, `new-community.tsx`, `organisation.tsx`, `community-types.tsx`                   |
| 8   | ADR 0026, runbook, architecture, roadmap and work split | `docs/adr/0026-*`, `docs/runbooks/`, `architecture.md`, `docs/roadmap.md`, `docs/work-split.md`, `AGENTS.md:9` |

**Migration wave:** one expand migration in task 1. Nothing is dropped or narrowed. The deployed build ignores the new columns, and the defaults keep `provision-owner` working before and after.

**Rollback:**

- Revert the merge. The new columns and table stay, which is harmless.
- If they must go, a later PR drops them after the reverted build is everywhere. Rows created through the console stay valid communities with the default type.
- `provision-owner` works on either build.
- Never roll back to a build without the set-up code gate (ADR 0024's consequence "Every API task must run this build before anything marks"). Every build since `staff-2fa-setup-code` has it.

**No Terraform change**, so no probe.

**Shared files with other lanes:** pin 42 (`setup-code-route-scan.test.ts`) is also edited by lane B's B4, and `identity/infrastructure/operator.ts` by A4. Resolve per `docs/work-split.md` when merging `origin/main`.

## Task 1: Migration

**Files:**

- `modules/core/tenancy/db/schema.ts`:
  - `platform.community_types` (`key`, `label`, `default_vertical_pack`, `created_at`) with the key, label and pack checks;
  - `organisations.name`, nullable, 1 to 120 characters;
  - `communities.name`, nullable, 1 to 120 characters;
  - `communities.type_key`, not null, default `'church'`, FK to `community_types(key)`;
  - `communities.vertical_pack`, not null, default `'faith-church'`, with the pack check;
  - `communities.suspended_at` and `suspended_reason` (check: the four reason keys), nullable, with a check that both are set or neither (D3);
  - `platform.community_suspension_events`, append-only (UPDATE, DELETE and TRUNCATE revoked from the platform role).
- `modules/core/tenancy/domain/packs.ts`: `VERTICAL_PACKS = ["faith-church"] as const`. A test asserts the database check lists exactly these.
- `modules/core/tenancy/module.manifest.ts`: `dataClasses` for every new column, classed as in the spec's Data section.
- `modules/core/identity/db/schema.ts`, `operator_events`:
  - the seven new actions in `operator_events_action` (the four create and edit actions, `community_suspend`, `community_unsuspend`, `billing_reconcile`), written as lists A4 and A6 extend, and rebased on whatever is on `origin/main` at merge, with the schema tests run against the merged result;
  - `target_organisation_id` and `target_community_id`, nullable uuid, no FK;
  - the target checks: organisation set exactly for every new action except `community_type_create`; community set exactly for `community_create`, `community_update`, `community_suspend` and `community_unsuspend`;
  - `operator_events_ticket` extended so `community_create` and the three suspend and billing actions require a ticket.
- The identity manifest classes the two new columns `internal`.
- `packages/db/drizzle/0027_<name>.sql`, generated by drizzle-kit, then hand-edited as 0010 was:
  - the seed `INSERT` of `('church', 'Parish / church', 'faith-church')` goes before the foreign key's `ADD CONSTRAINT`;
  - `REVOKE UPDATE, DELETE ON platform.community_types FROM platform`, as 0010 does for `billing_settings`, because types are add-only.
  - Renumber per `docs/work-split.md` if `0027` is taken first (A2 also uses it).

**Test first:**

- `tenancy/db/schema.test.ts`:
  - the columns, defaults, checks and the FK;
  - a community insert with an unknown type fails;
  - an insert of today's shape (no name, no type) succeeds and gets `church` and `faith-church`;
  - **must-fail:** `suspended_at` set without a reason is refused; an unknown reason is refused; the platform role cannot update or delete a suspension history row;
  - the platform role cannot update or delete a type row.
- `identity/db/schema.test.ts`: each new action with and without its targets and ticket, one passing and one failing case each.
- Both `manifest.test.ts` files: every column classified.
- `packages/db` `generate.test.ts` fails until the migration is committed.
- `provision-owner.integration.test.ts` runs unchanged and passes.

**Must not break:** §6.3. The `platform` tables get no `org_id` and no RLS, and the `platform` role still has no privileges on `app` (the existing grants test).

## Task 2: Tenancy writes and reads

**Files:** `modules/core/tenancy/domain/community-input.ts` (validators), `infrastructure/communities.ts` (extended), `infrastructure/community-types.ts`, `infrastructure/organisations.ts`, `public/index.ts`. `listDirectory` is **not** changed here, because its shape is asserted by the strict ops contract and `ops-flow.integration.test.ts`; task 6 changes all three together.

All functions take a platform-role `Sql` and run one transaction each:

- `resolveOrCreateCommunity(sql, input)`:
  - `input` is `{organisation: {new: {id, name, slug, several}} | {existingId}, community: {id, name, slug, typeKey}}`, with server-generated IDs.
  - **New organisation:** if neither slug exists, inserts both rows, with `kind = several ? 'explicit' : 'implicit'` (D8), `region = 'au'` and the type's default pack. If both exist and their organisation, kind, names and type all match the input, it returns them with `resumed: true`. Anything else is `slug_taken`.
  - **Existing organisation:** inserts the community under it, and if the organisation is `implicit`, sets it `explicit` in the same transaction (§6.2). An exact match resumes.
  - Errors are typed results, never thrown strings: `slug_taken`, `slug_invalid`, `type_unknown`, `not_found`.
- `updateOrganisation(sql, {organisationId, name})` and `updateCommunity(sql, {communityId, name?, typeKey?, verticalPack?})`. A type change never touches `vertical_pack` (D4).
- `getOrganisation(sql, organisationId)`: the organisation and its communities, with type label and pack. No owner data.
- `listCommunityTypes(sql)`, with a community count per type, and `createCommunityType(sql, {key, label, defaultVerticalPack})`, which refuses a duplicate key.

**Test first:**

- `community-input.test.ts`: name lengths, type key pattern, label lengths, pack membership.
- `communities.integration.test.ts`:
  - create new, then the same input again resumes with the same IDs;
  - a new single organisation is `implicit`; with `several` it is `explicit`;
  - adding a community to an implicit organisation makes it `explicit`;
  - the same slug with a different name, type, kind or organisation is `slug_taken`;
  - two concurrent creates of one slug with **different** input end with one row and one `slug_taken`; with **identical** input, both answer the same IDs;
  - adding to an existing organisation; adding to a missing one is `not_found`;
  - a type change leaves the pack as it was.
- `community-types.integration.test.ts`: list with counts; a duplicate key is refused.

**Must not break:** the platform role only. No function here touches `app` or `identity`.

## Task 3: Operator events for platform actions

**Files:** `modules/core/identity/infrastructure/operator.ts`, `modules/core/identity/public/index.ts`.

- A new public function `recordPlatformOperatorEvent(sql, {operatorUserId, action, targetOrganisationId?, targetCommunityId?, ticketReference?, requestId, now})`.
  - It accepts only the seven new actions, and inserts through the existing internal `appendOperatorEvent` in its own identity transaction.
  - `appendOperatorEvent` gains the two target fields.
- The support and enrolment actions keep their own internal callers. The new function cannot write them.

**Test first:** `operator.integration.test.ts`:

- each new action is written with its targets and nothing else;
- a support action passed to the new function is refused before any write;
- the row holds IDs only. A test reads every column of the written row and checks that none is a name, slug or address.

## Task 4: Shared first-owner step and pin 42

**Files:** `apps/api/src/first-owner.ts` (new), `apps/api/src/provision-owner.ts`, `apps/api/src/setup-code-route-scan.test.ts`, `apps/api/src/first-owner-callers.test.ts` (new), `apps/api/src/first-owner.integration.test.ts` (new).

**`bootstrapFirstOwner(deps, {orgId, communityId, email})`** holds exactly what `provision-owner.ts` lines 133 to 158 do today:

- `findOwner` first;
- with no owner: `findOrCreateUserByEmail(..., {setupCodeRequired: true})`, which marks inside `email-lookup.ts`. `first-owner.ts` never calls `requireSetupCode` directly, which pin 42 forbids;
- `in_use` is returned before any tenant write;
- `bootstrapOwner` in one `withAppTransaction` with tenant scope;
- with an owner: a read-only `findUserByEmail`, giving `already_bootstrapped` or `owner`.

It returns `created`, `same_owner` (this address already owns this organisation: a retry), `other_owner` (a different address does) or `in_use`. `provision-owner.ts` maps `same_owner` to its existing `already_bootstrapped` output and `other_owner` to `owner`, so its output is unchanged. A lost race in `bootstrapOwner` (`AccessError("already_bootstrapped")`, `grants.ts:393`) re-reads the owner and returns `same_owner` or `other_owner`.

**Dependencies:** `deps` holds plain `Sql` handles for identity and app, the KMS port, the key ARN and `now`, as `provision-owner` passes today. The route opens its identity and app checkouts once, outside `bootstrapFirstOwner`, and passes the handles in, so a credential-rotation retry of a checkout never re-runs the whole step. It does not open its own request context: `provision-owner.ts` keeps its `withRequest`, and the route already has one. `provision-owner.ts` calls it, and its stdout, stderr (including `owner`) and exit codes are unchanged.

**Pin 42** (`setup-code-route-scan.test.ts`):

- `findOrCreateWithOption` now expects `first-owner.ts` / `bootstrapFirstOwner` in place of `provision-owner.ts`.
- The `toContain(PROVISION_OWNER_FILE)` coverage check becomes `toContain(FIRST_OWNER_FILE)`, because `provision-owner.ts` no longer contains the marked names.
- The test's name changes to say the mark is reached only from `first-owner.ts` and the support reset.

**`first-owner-callers.test.ts`** (new) pins the call sites, not just the imports. Its import scan and route finder are copies of `importedSpecifiers` (`ops-isolation.test.ts:65`) and `enclosingRoute` (`setup-code-route-scan.test.ts:63`), about 40 lines, because those helpers are not exported and live in test files:

- Static and dynamic imports and re-exports are all found. Only `provision-owner.ts` and `ops-community-routes.ts` may reference `first-owner`.
- The route finder checks the call site. The only route that calls `bootstrapFirstOwner` is `/v1/ops/communities/create`, and only inside its `organisation.new` branch.
- In this task, `ops-community-routes.ts` does not exist yet, so the test asserts the single caller `provision-owner.ts`. Task 6 extends the expected list.

**Test first:**

- `first-owner-callers.test.ts` fails until `first-owner.ts` exists and `provision-owner.ts` calls it.
- `provision-owner.test.ts` and `provision-owner.integration.test.ts` pass unchanged, which proves the move changed no behaviour.
- `first-owner.integration.test.ts`:
  - `created` marks the new user in the transaction that inserts it;
  - an existing user with a factor is `in_use`, with no membership row and no grant written;
  - a re-run with the same address is `same_owner`; a different address for an owned organisation is `other_owner`;
  - two concurrent calls with the same address end `created` and `same_owner`; with different addresses, `created` and `other_owner`.

**Must-fail (spec setting 3), each run once and never committed:**

- import `first-owner.ts` from a third file: `first-owner-callers.test.ts` fails;
- call `bootstrapFirstOwner` from the update route (task 6): it fails;
- re-export `first-owner` from a barrel file: it fails;
- call `bootstrapOwner` before the `in_use` check: the integration test fails.

**Must not break:** ADR 0024 points 8 and 10. The mark commits on the identity connection before the organisation lock, as today.

## Task 5: Extract the ops write guard

**Files:** `apps/api/src/ops-guard.ts` (new), `apps/api/src/ops-routes.ts`.

- `requireSecurityOperator`, `handleSecurityOptions` and `verifyOperatorAssertionAndRecheck` are closures inside `opsRoutes()` today, tied to the `platform_security` role through `hasSecurityPermission`.
- They move to `ops-guard.ts` as `requireOperator(deps, req, rule)`, `handlePasskeyOptions(deps, req, rule)` and `verifyAssertionAndRecheck(deps, ..., rule)`, where `rule` is `{permission, requiredRole?}`. The check is what `hasSecurityPermission` does today: the operator holds `requiredRole` when one is given, **and** a role that maps to `permission`. The order is unchanged (ADR 0023 point 8): Origin, session, rule, then the assertion and the rule read again.
- `opsRoutes()` passes `requiredRole: "platform_security"` for the reset and set-up code routes, so they behave exactly as today. The new routes in task 6 pass no required role.

**Test first:** the existing ops route tests (`ops-flow.integration.test.ts`, `ops-second-factor-reset*.test.ts`, `ops-setup-code.integration.test.ts`, `ops-isolation.test.ts`) pass unchanged. A new `ops-guard.test.ts` covers the order, a role removed between the first check and the assertion, and that a permission map granting the reset permission to `platform_admin` still gives 403 when `requiredRole` is `platform_security` (as `ops-setup-code.integration.test.ts:949-958` expects). Must-fail: drop the `requiredRole` check, and that test and the existing integration test fail.

**Must not break:** ADR 0023 point 8. No support route's behaviour changes.

## Task 6: Ops routes, contracts and directory fields

**Files:**

- `packages/contracts/src/ops.ts` and `ops.test.ts`: the new request and answer schemas, and the directory's new fields.
- `modules/core/tenancy/infrastructure/directory.ts` and `directory.integration.test.ts`: `name` on organisations; `name`, `typeKey` and `typeLabel` on communities. The 500 cap and `truncated` stay.
- `apps/api/src/ops-flow.integration.test.ts`: its directory key-set assertions.
- `apps/api/src/ops-community-routes.ts` (new), its unit and integration tests, and `ops-routes.ts` (permission map and registration).
- `modules/core/tenancy/module.manifest.ts`: the three new `ops.communities.*` keys and `ops.community_types.manage`, as its `manifest.test.ts` requires.
- `modules/core/tenancy/public/index.ts`: registers the tenant audit action and purpose `tenancy.community.added` (literal `defineAuditAction` and `defineAuditPurpose` calls).
- `first-owner-callers.test.ts`: the expected callers gain the create route.

**Contracts:** strict Zod objects for each route in the spec's Contracts table.

- `ownerEmail` is required with `organisation.new` and refused with `organisation.existingId`. It uses the same format check as the reset route (`checkEmailFormat`).
- The ticket pattern is the existing one.

**Permission map:**

- `platform_admin` gains `ops.communities.view`, `ops.communities.create`, `ops.communities.edit` and `ops.community_types.manage`;
- `platform_support` and `platform_security` gain `ops.communities.view`;
- `ops.directory.view` stays on all three, and the directory route keeps checking it. `ops.communities.view` guards only the new read routes.

Every write uses `ops-guard.ts` with its own permission. Create also runs the passkey assertion and the role read again.

**Create:**

1. Take the existing IDs on a retry (a read-only lookup of both slugs runs first), or generate new ones.
2. `recordPlatformOperatorEvent(community_create)`. If it fails, answer `503` and stop.
3. `resolveOrCreateCommunity`.
4. **Existing organisation:** write `tenancy.community.added` to that organisation's tenant audit log, in a `withAppTransaction` scoped to the organisation and the new community's ID, with `actorKind: "support"` and the operator's user ID (the existing kind for operator actions in the tenant audit log), and the community ID as the target (D6). A resumed create writes it again; a duplicate row is accepted and documented.
5. **New organisation:** `bootstrapFirstOwner`. `created` and `same_owner` answer `200` with `owner: "marked"` (a resumed create after `incomplete` succeeds). `in_use` and `other_owner` both answer `409 owner_unavailable` (D7). Any failure answers `500 incomplete`.

**Updates and type create:** event first, then the change. They answer `204` or `201`.

**Answers:** all `no-store`. The owner's email never appears in a response or a log line. Errors are `{ error }` with the codes from the spec.

**Test first:**

- `ops-community-routes.test.ts`, with stubbed dependencies:
  - each route refuses a missing session (401), a role without the permission (403) and a bad Origin, in the guard's order;
  - a `platform_security`-only operator gets 403 on create, edit and type add;
  - create without a valid assertion is refused before any write, and a role removed before the assertion is refused;
  - `ownerEmail` with `existingId` is a 400; a malformed address is a 400;
  - a failing operator event write stops the create before any platform call.
- `ops-community-routes.integration.test.ts`, with Postgres:
  - create new end to end: platform rows, a marked user, `org_owner` and `community_admin` grants, `access.owner.bootstrapped`, and one `community_create` event with both targets;
  - an address with a factor, and a resumed create of an organisation that already has a different owner, get the same `owner_unavailable` body, and no grant is written;
  - a resumed create with the same address after an injected `incomplete` answers `200`;
  - a failure injected after step 3 answers `incomplete`, and the same body again completes it, with no second organisation;
  - adding a community to an implicit organisation makes it explicit and writes `tenancy.community.added` in its audit log;
  - the same slug with a different type is `slug_taken`;
  - logs captured during a create do not contain the owner's address, and no response body does;
  - `platform_support` can list and get, but not create or edit.

**Security settings pinned:**

| Spec setting                         | Test                                       | Must-fail change                                    |
| ------------------------------------ | ------------------------------------------ | --------------------------------------------------- |
| 1. `platform_admin` only for writes  | the permission-map test and the role cases | give `ops.communities.create` to `platform_support` |
| 2. Check order with fresh passkey    | the assertion and role-recheck unit cases  | skip `verifyAssertionAndRecheck` on create          |
| 4. Retry never grants elsewhere      | the `slug_taken` integration case          | match on slug alone in `resolveOrCreateCommunity`   |
| 5. Event before change               | the failing-event unit case                | write the event after `resolveOrCreateCommunity`    |
| 6. Email never echoed or logged      | the log and body scans                     | add `ownerEmail` to the create answer               |
| 7. One answer for unavailable owners | the same-body integration case             | answer `owner_in_use` for the factor case           |
| 8. Tenant audit on add               | the implicit-to-explicit integration case  | skip the `tenancy.community.added` write            |

**Must not break:**

- Pin 40: no `withUnscopedAppTransaction` in ops files. The audit write is scoped to the one organisation.
- Pin 82: no people or groups imports.
- Rule 5: no ID or personal data in a path. Every new route is `POST` with a fixed path.

## Task 7: Suspend and unsuspend, staff side

**Files:**

- `modules/core/tenancy/infrastructure/lifecycle.ts` (new) and `lifecycle.integration.test.ts`: `suspendCommunity`, `unsuspendCommunity` (platform transaction; columns plus a history row; `already_suspended` / `not_suspended`), `isCommunitySuspended`, `organisationSuspensionState` (count of communities, count suspended).
- `modules/core/tenancy/infrastructure/implicit-organisation.ts`: `findCommunityBySlug` and `findCommunityById` select `suspended_at`.
- `modules/core/tenancy/public/index.ts`: exports, and registers `tenancy.community.suspended` and `tenancy.community.unsuspended` as audit action and purpose.
- `modules/core/tenancy/module.manifest.ts`: `ops.communities.lifecycle`.
- `apps/api/src/billing-guard.ts`: `assertCommunityWritable(scope, {suspension})`, billing first (`402`), then suspension (`423`); `guardWrite` calls it after its "no grant" early return and inside its `try`.
- `apps/api/src/invitation-routes.ts`: accept calls `assertCommunityWritable` in place of its inline `assertWritable`.
- `apps/api/src/family-sweep.ts`, `contact-sweep.ts`: pass `{suspension: "ignore"}`.
- `apps/api/src/access-routes.ts` and `packages/contracts/src/access.ts` (and its test, OpenAPI regenerated): capabilities adds `suspended`.
- `apps/api/src/ops-community-routes.ts`: `lifecycle/options`, `suspend`, `unsuspend` (without billing; task 8 adds the reconcile call), and the permission map (`platform_admin` gains `ops.communities.lifecycle`).
- `apps/admin/src/api.ts` (the `423` handler, beside the existing error handling in `send()`), `apps/admin/src/suspended-banner.tsx` (new) and the layout; tests with axe.

**Test first:**

- a suspended community's staff write answers `423`; the same user writing to a second, active community of the organisation succeeds; a read succeeds; a public (`billing: "exempt"`) route is unaffected; a user with no grant gets `403`, not `423`; billing read-only and suspension together answer `402`;
- accepting a pre-issued invitation into a suspended community answers `423` and writes no grant;
- the family and contact sweeps still purge for a suspended community;
- suspend writes the columns, a history row and the tenant audit row; unsuspend clears the columns and appends a history row; a second suspend answers `409` before any operator event;
- a failing tenant audit write leaves the suspension in place and answers `audit: "failed"`;
- `platform_support` gets `403`; no assertion gets `fresh_required`; no ticket gets `400`;
- capabilities answers `suspended: true`; the banner renders from capabilities and after a `423`; axe is clean.

**Security settings pinned:**

| Spec setting                                                                       | Test                                                | Must-fail change                                                                                                                                                  |
| ---------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 9. `platform_admin` only, fresh passkey, ticket                                    | role, assertion and ticket cases                    | give `ops.communities.lifecycle` to `platform_support`; skip the assertion; make the ticket optional                                                              |
| 10. Read-only per community, accept covered, sweeps not stopped, non-members `403` | the two-community, accept, sweep and no-grant cases | check by organisation instead of community; remove the call from accept; drop `{suspension: "ignore"}` from a sweep; move the check before the grant early return |

## Task 8: Billing reconcile for suspended organisations

**Files:**

- `modules/core/billing/domain/port.ts`: `StripeSubscription.pauseCollection` (`"keep_as_draft" | "void" | "mark_uncollectible" | null`), `StripeBilling.setPauseCollection(subscriptionId, behavior | null, idempotencyKey)`.
- `apps/api/src/billing/stripe-adapter.ts`: maps `pause_collection` on retrieve, implements `setPauseCollection` (`pause_collection: {behavior}` or `""`), and `rejectingStripeBilling` and every test double implement it.
- `modules/core/billing/infrastructure/reconcile.ts` (new) and its integration test: `reconcileCollection(deps, organisationId, {operatorEventId})` with the `for update` lock and an `afterLock` hook for tests, as `apply.ts` has.
- `apps/api/src/ops-community-routes.ts`: suspend, unsuspend and create call it after their commits; the new `organisations/billing/reconcile` route; the organisation detail adds `billingCollection`.
- `apps/api/src/billing-webhook.ts`: after `checkout.session.completed` links a subscription, call `reconcileCollection`.
- `modules/core/billing/infrastructure/apply.test.ts`: the paused-subscription case.

**Test first:**

- the adapter sends exactly `{pause_collection: {behavior: "keep_as_draft"}}` to pause and `pause_collection: ""` to resume, with the given key;
- only community suspended, live self-serve subscription: one pause; one of two suspended: no call; zero communities: no pause; invoiced, no subscription, `canceled` or `incomplete_expired`: `unchanged`, no call;
- **concurrency, with the `afterLock` hook:** two suspends of the last two active communities end paused with one Stripe call; a suspend racing an unsuspend ends in the state the database shows after both commit;
- a Stripe failure answers `failed`, the organisation detail then shows expected and actual differing, and the reconcile route fixes it with its own `billing_reconcile` event;
- a new community in a fully suspended organisation resumes billing; a checkout completed while every community is suspended ends paused;
- `apply.ts`: a subscription `active` with `pauseCollection: "keep_as_draft"` keeps `stripe_status` `active`, the state `ok`, and `assertWritable` passing.

**Security settings pinned:**

| Spec setting                                               | Test                                                                 | Must-fail change                                                                          |
| ---------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 11. Pause only when all suspended, exact behaviour, locked | the one-of-two, zero-community, adapter-params and concurrency cases | drop the "all suspended" check; change `keep_as_draft` to `void`; remove the `for update` |
| 12. Paused subscription keeps the billing state            | the `apply.ts` case                                                  | have the adapter map `pause_collection` into `status`                                     |

**Must not break:** pin 40 and pin 82; today's billing webhook outcomes (the existing webhook tests run unchanged); rule 5.

## Task 9: Ops console screens

**Files:** `apps/ops/src/directory.tsx` (extended), `new-community.tsx`, `organisation.tsx`, `community-types.tsx`, `messages.ts`, `api.ts`, `shell.tsx` (routes and nav), and a test file per screen.

- **Directory:** names, kind in words, a type column, "No name yet" for legacy rows, a type filter, a "New community" button for `platform_admin`, and organisation names linking to `#/organisations/<uuid>`.
- **New community:** the form from the spec, with the slug suggestion and its "cannot be changed later" warning, the "several communities" checkbox, the passkey step through the existing `webauthn.ts`, and the result and error messages.
- **Organisation:** the detail and the edit form, with the "changing the type does not change the pack" note; per community **Suspend** and **Unsuspend** with the reason list and the confirmation wording from the spec; the expected and actual billing collection state, with **Reconcile billing** when they differ; the `audit: "failed"` note.
- **Directory:** "Suspended" on suspended communities, and a filter for it.
- **Community types:** the list and the add form.
- Nav and buttons are shown by role from `GET /v1/ops/me`. The API enforces them regardless.

**Test first** (jsdom, as the existing ops screens):

- each screen renders its loading, empty, error and loaded states;
- the create form refuses submit without a ticket, and shows each API error beside its field, including `owner_unavailable`'s message;
- a `platform_support` user sees no create or edit controls;
- the form never shows the email address back after submit;
- axe has no violations on each screen (the existing ops axe pattern).

## Task 10: ADR, runbook, architecture, roadmap and work split

- `docs/adr/0026-ops-console-first-owner.md` (0025 is planned for A2's ADR, which is not merged; take the next free number at merge):
  - **Context:** `provision-owner` is a one-off, and ADR 0024 point 8 allows no route to mark.
  - **Decision:** the create route marks a new organisation's first owner, through `first-owner.ts` only, with a fresh `platform_admin` passkey and a ticket; `platform_security` issues the code. An operator route may write exactly the first-owner rows and the `tenancy.community.added` audit row, and the only tenant read is whether the organisation has an owner and who, compared and never returned (D6). Unavailable owners get one answer (D7), which still tells a usable address from an unusable one.
  - **Consequences:** ADR 0024's consequence "Every API task must run this build before anything marks" applies to the route. A person marked by the route loses sessions in any other organisation (ADR 0024 R1). In a race between two addresses, the loser's account is already marked and signed out before the organisation lock decides, because the mark commits first (ADR 0024 point 10).
  - **Alternatives:** email invitation; owner-less console create.
  - **Suspend (project owner decision, 2026-12-06):** read-only for staff, public content up, Stripe collection paused with `keep_as_draft` only when every community of the organisation is suspended.
  - It amends ADR 0024 point 8 and O2, and ADR 0023's "the operator reads no tenant record" is restated, not weakened.
- `docs/runbooks/suspend-community.md`, about 40 lines: when to suspend, the reasons, **Reconcile billing** when expected and actual differ, what a `409` after an operator event means, and what to do with draft invoices on unsuspend (finalise or delete in the Stripe Dashboard).
- `docs/runbooks/onboard-client.md`, about 80 lines: create in the console, the call-back check, issue the set-up code, what to do on `owner_unavailable` (a `platform_security` lookup) and `incomplete`, and that slugs are permanent. `apply-staging-au.md`'s "Provision the first owner" section gains one line pointing to it, and keeps `provision-owner` for new environments (D5).
- `docs/ops-console.md`: area 1 marked built, with what changed from the proposal (POST routes, D3 and D7).
- `architecture.md`: §13.1 notes that `name`, `type` and `vertical_pack` now exist on `platform.communities`; §11.4 notes that the ops console creates communities and the first owner.
- `docs/work-split.md`: A5 split into A5 (`ops-communities`, done) and A5b (Modules per community), per D1.
- `docs/roadmap.md`: the row at line 164 split in two. "Communities and first admin" is marked **done**. "Community lifecycle (close, slug change)" is new and not started; suspend is done here (D3). The snapshot is updated.
- `AGENTS.md:9`: the Repository state row.

**Verification on staging:** operator passkeys cannot be automated, so the harness cannot drive the ops console. The PR body names the next milestone proof (the first one after `staging-proof-harness` merges), where the project owner creates one synthetic community in the ops console by hand, and the harness's journey 1 then signs in as its owner.
