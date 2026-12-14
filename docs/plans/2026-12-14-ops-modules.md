# Plan: Modules per community

Spec: docs/specs/2026-12-14-ops-modules.md
Status: approved (2026-12-14, Abdus Salam)
Branch: feat/2026-12-14-ops-modules

Seven tasks, one commit each, each with its test first. Implementers run `pnpm gate` before reporting. Reports go to `.superpowers/sdd/task-N-report.md`, never `docs/plans/`.

**Migration wave.** One expand migration in Task 2: it adds a nullable column and widens the CHECKs on `identity.operator_events`. There is no backfill and no contract step.

**Rollback.** Revert the merge.

- The extra column and the wider CHECKs are harmless to the code that was there before.
- Platform rows written by operators stay valid for the old code. Its next plan change rebuilds allocations its own way.

**Must-fail runs.** Each security-relevant setting the spec names has a test, and a source change that must make that test fail. The implementer makes the change once, sees the test fail, restores the source, and reports the result. A weakened tree is never committed.

## Task 1: Key catalogue and parish names

Files:

- `packages/contracts/src/entitlements.ts`: `ENTITLEMENT_CATALOGUE`, giving each key from the spec its name, kind and description, the `EntitlementKey` union type, and `isCatalogueKey()`. Exported from `@community-hub/contracts/entitlements`.
- `apps/api/src/entitlement-guard.ts`: `guardEntitlement` and `checkEntitlement` take `EntitlementKey`. Constants such as `GIVING_ENTITLEMENT` are typed `EntitlementKey`.
- `apps/admin/src/module-toggles.tsx`: each row shows the name and description from the catalogue, falling back to the raw key.
- A manifest test: every module manifest's `features` and `entitlement` values are in the catalogue.

Tests:

- The catalogue test: keys match the key pattern, names are unique, `sms.monthly` is the only `limit`.
- Module Toggles component test: names are shown, and an unknown key falls back to the raw key.
- The manifest test passes, and typecheck passes.

Must-fail:

- Change `GIVING_ENTITLEMENT` to `"module.not_in_catalogue"`: typecheck fails.
- Add `"people.not_in_catalogue"` to the people manifest's `features`: the manifest test fails.

## Task 2: Operator event column, actions and permissions

Files:

- The next `packages/db` migration (0043): it adds `subject_key` (nullable text; a CHECK allows a plan or add-on key or an entitlement key, at most 64 characters) to `identity.operator_events`, and widens the action, ticket, organisation-target and community-target CHECKs for the eight new actions.
- `modules/core/identity`: the schema mirror, `PlatformOperatorAction`, and the four action sets in `infrastructure/operator.ts`. `recordPlatformOperatorEvent` takes an optional `subjectKey`.
- `packages/contracts/src/ops.ts`: `OPERATOR_ACTION_LABELS` for the eight actions, and the two permissions.
- `apps/api/src/ops-routes.ts`: `DEFAULT_OPS_PERMISSIONS`, `ops.entitlements.view` for `platform_admin` and `platform_support`, and `ops.entitlements.manage` for `platform_admin`.
- `modules/core/entitlements/public`: `defineAuditAction` and `defineAuditPurpose` for `entitlements.operator.changed`.
- `dataClasses`: `subject_key` is `internal`.

Tests:

- An identity schema integration test:
  - Each new action needs a ticket and an organisation.
  - the two allocation actions need a community.
  - `subject_key` refuses a comma-joined list, and a value with `@` or a space.
- An ops permission catalogue test checks the holders.
- `check:boundaries` passes.

Must-fail:

- Give `platform_support` `ops.entitlements.manage`: the permission test fails.
- Drop the community-target requirement for `entitlements_allocation_add`: the schema test fails.

## Task 3: Entitlement writes keep operator choices

Files, all in `modules/core/entitlements/infrastructure/`:

- `writes.ts`:
  - **Shared helper.** A `entitledKeys(tx, organisationId, now)` helper returns the union of plan, add-on and unexpired exception keys. A `reconcile(tx, organisationId, before, after)` helper takes the before and after sets. Each community:
    - loses the allocations in `before − after`;
    - gains the allocations in `after − before`;
    - keeps every other row.
  - **`assignPlan`** reads `before`, sets the plan, then reads `after` and reconciles. The wipe-and-rebuild code goes.
  - **`grantOverride`** does the same. Granting replaces the expiry of an existing exception for the same key.
  - **New writers:**
    - `setOrganisationAddOns(sql, {organisationId, addOnKeys, now})` sets the full add-on set and reconciles.
    - `revokeOverride(sql, {organisationId, entitlementKey, now})` deletes the row and reconciles.
    - `setAllocation(sql, {organisationId, communityId, entitlementKey, allocated, now})` checks the community is in the organisation (`not_found` otherwise) and the key is entitled (`not_entitled` otherwise), then inserts or deletes. It is idempotent.
    - `allocateAll(sql, {organisationId, now})`.
    - `allocateNewCommunity(sql, {organisationId, communityId, now})` opens its own transaction and takes the organisation lock like every writer.
  - **Every writer:**
    - starts its transaction with `select id from platform.organisations where id = … for update`;
    - inserts gains with `on conflict do nothing`;
    - clears the snapshot pairs it affects;
    - returns its affected communities as the spec defines them (the one community for an allocation change, every community in the organisation otherwise), whether or not any row changed, so a re-run after a 500 still writes the missing tenant audit rows.
- `public/index.ts` exports the new functions and `entitledKeys`.

Tests: integration, real Postgres.

- Plan change from starter to growth:
  - A key removed by hand for one community stays removed.
  - New growth keys reach every community.
  - Keys starter had and growth lacks are removed.
- Add-on set and clear.
- Exception grant: a new key reaches every community.
- Exception revoke: a key still in the plan stays.
- `setAllocation` refuses a community from another organisation, and a key not entitled.
- `allocateAll` refills a removed key.
- `allocateNewCommunity` gives the new community every entitled key.
- Toggle rows are never touched.
- Grant, expire (move `now` past the expiry), then grant again: it succeeds.
- Two connections run `revokeOverride` and `grantOverride` on one key at the same time; the result matches the last write.
- The billing path: `applySubscription`'s `assignPlan` call (`modules/core/billing/infrastructure/apply.ts`) keeps a per-community removal on a self-serve plan change.

Must-fail:

- Put back the delete-all-then-insert loop in `assignPlan`: the "removed key stays removed" test fails.
- Drop the organisation check in `setAllocation`: the cross-organisation test fails.

## Task 4: New communities get their modules

Files:

- `apps/api/src/ops-community-routes.ts`: after `resolveOrCreateCommunity` returns, including when it returns `resumed: true`, it calls `allocateNewCommunity` on the platform connection. This is not the same transaction: `core/tenancy` can't call `core/entitlements`. A failure answers 503, and a retry of the create completes it.
- `createImplicitOrganisation` and `provision-owner.ts` are left alone. Their communities get modules from the plan assignment or from **Give every community all its modules**.

Tests:

- An integration test: create a community in an organisation on `starter`, and its snapshot passes the allocation step for every starter key.
- The same create retried (the `resumed` path) after a failed allocation step ends with the allocations.

Must-fail:

- Remove the call: the test fails.

## Task 5: Ops API routes

Files:

- `apps/api/src/ops-entitlement-routes.ts`: the routes in the spec's Contracts table. Each write follows `ops-billing-routes.ts`:
  - Origin check, then the session and role, then the Zod body, then the passkey assertion with the role re-read;
  - then every read check the spec lists (organisation, community ownership, catalogue key, entitlement, plan or add-on, expiry), before any event is written;
  - then the operator event through `recordPlatformOperatorEvent`, which gains an optional `subjectKey`, written before the change, answering 503 if it can't be written;
  - then the platform write;
  - then one tenant `entitlements.operator.changed` audit row per affected community, answering 500 `incomplete` if one can't be written.
  - The plan route reads the billing account first and answers 409 `plan_set_by_billing` for `self_serve`.
  - Keys are checked against the catalogue (`unknown_key`).
  - Expiry runs from the next day in Australia/Sydney to three years ahead (`expiry_out_of_range`).
- `packages/contracts/src/ops.ts`: the request and response schemas.
- `apps/api/src/index.ts` and `server.ts`: mount the routes; route table snapshot; ops hostname only.

Tests:

- **Route unit tests:**
  - permission per route;
  - 409 on self-serve;
  - 422 codes;
  - 503 when the operator event fails, and the platform write is then not made;
  - Origin refused.
- **Integration:** each write changes the platform rows, writes one operator event with the right action and `subject_key`, and one tenant audit row per affected community.
- **Route snapshot** updated.

Must-fail:

- Skip the billing-mode read on the plan route: the 409 test fails.
- Skip the passkey assertion on allocation set: the assertion test fails.
- Move the community ownership check after the operator event: the test "a community from another organisation writes no operator event" fails.
- Write the platform change before the operator event: the 503 test fails.

## Task 6: Modules panel in the ops console

Files:

- `apps/ops/src/organisation-modules.tsx`, and its place on `organisation.tsx`, built only from `packages/ui` parts as the restyled pages are (`Panel`, `DataTable`, `Dialog`, `ConfirmDialog`, `Alert`, `Checkbox`, `Select`).
- The write dialog reuses the existing ticket and passkey flow from the billing panel.
- `apps/ops/src/shell.tsx`: `canViewModules` and `canEditModules`, derived from the roles in `/v1/ops/me` the same way `billingCaps` and `givingCaps` are. No API change.
- The panel shows the warning for a community with no allocations.

Tests:

- **Component tests:**
  - the self-serve plan is read-only;
  - the invoiced plan picker;
  - add-on save;
  - exception grant and revoke;
  - the allocation cell states, with the remove confirmation text;
  - the empty states;
  - support sees no controls.
- **Axe** in each state.

Must-fail:

- Show the plan picker for self-serve: the read-only test fails.

Visual check: the reviewer checks the panel at 1280 and 375 widths against the local stack.

## Task 7: Docs, roadmap and work split

Files:

- `docs/ops-console.md` §4: replace the proposed `GET`/`PUT` routes with the built `POST` routes, and add the permissions and the keep-choices rule.
- `architecture.md` §10.3: the keep-choices rule, and the console as the writer for invoiced plans, add-ons, exceptions and allocations.
- `docs/runbooks/onboard-client.md`: an invoiced client gets its plan in the console.
- `docs/roadmap.md`: Modules per community **done**, a new row for feature flags in the console, and the snapshot.
- `docs/work-split.md`: A5b done.

Test: Prettier.
