# Spec: Modules per community

Slug: ops-modules
Status: approved (2026-12-14, Abdus Salam)
Architecture refs: §10.1 to §10.4, §11.3, §12.1, ADR 0012 (entitlement visibility), ADR 0014 decision 4 (invoiced plans are operator-managed), ADR 0030 (plan prices). Builds on `docs/specs/2026-10-12-entitlements-plans.md` and gives its write functions their first operator routes. Work split row A5b. Ops console guide §4.

## Problem

An operator cannot see or change which modules an organisation and its communities have:

- **Invoiced organisations have no way to get a plan.** Billing sets the plan only for self-serve organisations, from Stripe. An invoiced organisation, such as a diocese on a contract, has no way to get a plan except a one-off script, so every module stays off for it.
- **Add-ons can't be attached.** Add-ons are sold outside Checkout, and nothing writes `organisation_add_ons`.
- **Contract exceptions can't be granted.** Contracted exceptions (overrides) have a table but no route.
- **New communities get nothing.** A community added to an organisation gets no allocations, so all its modules are off until the next plan change.
- **Operator choices are lost.** A plan change wipes every allocation and gives every community everything again. An operator who turned a module off for one community loses that choice.
- **Parishes see raw keys.** The parish **Module Toggles** page shows raw keys, such as `module.engagement`, with no names.

## Scope

In:

- **Key catalogue.** A catalogue of entitlement keys in `packages/contracts` (`entitlements` export): each key, its name, its kind (`boolean` or `limit`) and a one-line description. The console and the parish Module Toggles page both use it for names. The console refuses a key that is not in it. The catalogue holds every key in architecture §10.2 and every key the code checks today (listed under Data).
- **The Modules panel.** On the ops console organisation page, it shows:
  - the plan, and whether billing sets it;
  - the add-ons;
  - unexpired contract exceptions, with their expiry dates;
  - a table of communities against modules: allocated, and switched off by the parish.
- **Operator writes,** each with a ticket reference and a passkey check, audited:
  - **Set plan,** for an organisation whose billing mode is `invoiced` or which has no billing row. A self-serve organisation's plan is set by Stripe, so it shows read-only, and the route refuses with `plan_set_by_billing`.
  - **Set add-ons:** the organisation's full set of add-ons.
  - **Grant contract exception:** a key from the catalogue, with an expiry from tomorrow to at most three years ahead. **Revoke contract exception.**
  - **Allocate or remove one module for one community.** The key must be one the organisation is entitled to.
  - **Give every community all its modules:** allocates every key the organisation is entitled to, to every community.
- **Allocation keeps operator choices.** Changing the plan or the add-ons, or granting or revoking an exception, changes only the keys whose entitlement changed:
  - A key the organisation is newly entitled to is allocated to every community.
  - A key it is no longer entitled to is removed from every community.
  - Every other allocation stays as it was.
  - A per-community removal is kept only while the organisation stays entitled to that key. If the organisation loses the key and later regains it, every community gets it again.
  - Adding an allocation that already exists does nothing. This covers an exception that expired on its own and is granted again.
  - Every writer first locks the organisation row (`select … for update` on `platform.organisations`), so two changes to one organisation run one after the other.
  - The billing webhook's `assignPlan` call for self-serve organisations uses the same rule. That is intended: a self-serve upgrade or downgrade also keeps the operator's per-community choices.
- **New communities.** A community created in the ops console gets every key its organisation is entitled to, straight after the community row is written.
  - The two writes are separate, because `core/tenancy` creates the community and `core/entitlements` depends on `core/tenancy`, not the other way round.
  - The allocation step is idempotent, and it also runs when a create is retried and the community already exists (the `resumed` path).
  - If the step fails, the create answers 503 and the operator retries.
- **Communities with no allocations,** whether created before this chunk or by a one-off such as `provision-owner`, which this chunk leaves alone. The panel warns about any community with no allocations while the organisation has entitlements: "This community has no modules. Use Give every community all its modules." The button fixes it.
- **Permissions.** `ops.entitlements.view` is held by `platform_admin` and `platform_support`. `ops.entitlements.manage` is held by `platform_admin`.
- **Tenant audit.** Each operator write also writes a tenant audit row, `entitlements.operator.changed`, for each affected community, so the community's audit log shows that Community Hub changed its modules. It holds ids only.
- **Parish Module Toggles.** The page shows names and descriptions from the catalogue instead of raw keys. Nothing else on it changes.

Out:

- **Plan contents.** Which keys each plan holds is Q8b, a project owner decision, and stays with the existing `upsertPlan` one-off. The console assigns plans; it does not edit them.
- **Feature flags.** These are release switches for engineering, not commercial terms, and stay a one-off. A roadmap row is added for a later console screen.
- **Stripe.** No Stripe call. A self-serve organisation's plan stays Stripe's. Changing billing mode stays the existing one-off. Add-ons and exceptions are invoiced by hand, as today.
- **Usage limits** (Q15). `limit()` and its values are unchanged, and no key is enforced as a limit.
- **Community-scoped contract exceptions.** The table is organisation-wide. A community-only need is met by allocating the module to that community alone.
- **Prices for add-ons.**

## Behaviour

**Who sees what.** Only an operator with `ops.entitlements.view` sees the Modules panel. Every control is hidden from an operator without `ops.entitlements.manage`.

**Plan.**

- **Self-serve organisation:** the panel shows the plan with "Set by Stripe billing", and no control.
- **Invoiced organisation, or one with no billing row:** a plan picker lists the plans in `platform.plans` (today `starter` and `growth`), with "No plan" shown when there is none.
- **Saving** asks for the ticket reference and the passkey. It then assigns the plan and adjusts allocations as Scope says, and shows "Saved. Communities see the change within a minute." The snapshot cache is up to 60 seconds old on other API tasks.

**Add-ons.** One checkbox per add-on in `platform.add_ons`. Saving sets the organisation's full set, then adjusts allocations.

**Contract exceptions.**

- **Grant:** a key picker from the catalogue (name shown, key under it), an expiry date and a note field. The note is not stored. The ticket reference is the record.
- **The expiry must be:**
  - after today, in Australia/Sydney;
  - at most three years ahead.
- **One exception per key per organisation.** Granting a key that already has one replaces its expiry.
- **Revoke** deletes the row, then adjusts allocations.
- **An expired exception** no longer counts in evaluation, as today. Allocations that came from it stay but have no effect.

**Allocation table.**

- **Rows:** the organisation's communities.
- **Columns:** the keys the organisation is entitled to (plan, add-ons and unexpired exceptions), named from the catalogue.
- **Each cell** shows one of:
  - On: allocated, and the parish has not switched it off.
  - Switched off by the parish: allocated, with a toggle row.
  - Not allocated.
- **Changing a cell:** allocating a module that is already allocated, or removing one that isn't, succeeds and changes nothing.
  - A cell has an allocate or remove control.
  - Removing asks for confirmation: "The community's people stop seeing this module. Nothing is deleted. Turning it back on brings everything back."
  - Removing an allocation leaves the parish's toggle row in place.
- **Wide tables:** on a phone the table becomes a list per community. With more than 8 keys, the table scrolls sideways inside its card.

**Give every community all its modules** asks for confirmation, then allocates every entitled key to every community. It does not touch toggles.

**Order of a write.**

1. The route checks everything it can before the operator event: the organisation exists, the community belongs to it, the key is in the catalogue and is entitled, the plan or add-on exists, and the expiry is in range.
2. It then writes the operator event, before the change, and answers 503 if the event can't be written.
3. It then makes the platform write under the organisation lock, which checks again. If that check refuses (a concurrent change removed the entitlement), the answer is the refusal (for example 422 `not_entitled`), no change is made, and the operator event stays as a record of the attempt. An allocation that is already in the requested state answers 200 and writes no event, no change and no audit row.
4. It then writes the tenant audit rows. The platform and app databases use different logins, so these can't share a transaction. If a tenant row can't be written, the answer is 500 `incomplete`, as community create does today. The platform change and the operator event stand, and the operator runs the same write again. Every write is idempotent.

Affected communities: one community for an allocation change, and every community in the organisation for the other writes.

**Errors.**

- **API answers:**
  - 404 `organisation_not_found`, or 404 `community_not_found` (the community is in another organisation).
  - 409 `plan_set_by_billing`.
  - 422:
    - `unknown_key` (not in the catalogue);
    - `not_entitled` (an allocation of a key the organisation has no entitlement for);
    - `unknown_plan`;
    - `unknown_add_on`;
    - `expiry_out_of_range`.
  - 503, when the operator event cannot be written; the change is not made.
- **On screen:** an `Alert` in the panel, with Try again for 503.
- **Empty states:**
  - No communities: "This organisation has no communities yet."
  - No entitlements: "No plan, add-ons or exceptions yet, so no modules can be allocated."

**Evaluation is unchanged.** The order stays flag, entitlement, allocation, then toggle. Downgrades hide and never delete (§10.4).

## Data

- **Catalogue.** No new platform table. The catalogue is code in `packages/contracts/src/entitlements.ts`. Keys today:
  - Checked by code: `module.engagement`, `module.giving`, `people.directory`, `people.households`, `people.custom_fields`, `groups.basic`.
  - Named in §10.2 or the runbooks:
    - modules: `module.forms`, `module.content`, `module.membership`, `module.volunteers`, `module.records`, `module.commerce`;
    - communications: `communications.email`, `communications.push`;
    - giving: `giving.one_off`, `giving.recurring`, `giving.tax_receipts`;
    - safeguarding: `safeguarding.incidents`;
    - website and mobile: `website.jellycube`, `mobile.listing`, `mobile.whitelabel`;
    - limits: `sms.monthly` (limit).

  The catalogue exports an `EntitlementKey` type, the union of its keys. `guardEntitlement` and `checkEntitlement` take `EntitlementKey`, so a key outside the catalogue fails typecheck, including keys held in constants. A test checks every manifest's `features` and `entitlement` values against the catalogue.

- **`identity.operator_events`.** It gains a nullable `subject_key` text column, classification `internal`: an entitlement, plan or add-on key, never personal data. A CHECK limits it to the key patterns, at most 64 characters.
  - New actions, which widen the four action CHECKs:
    - `entitlements_plan_set`: `subject_key` is the plan key.
    - `entitlements_add_on_add` and `entitlements_add_on_remove`: one event for each add-on that changes, with `subject_key` the add-on key.
    - `entitlements_exception_grant` and `entitlements_exception_revoke`: `subject_key` is the entitlement key.
    - `entitlements_allocation_add` and `entitlements_allocation_remove`: `subject_key` is the entitlement key.
    - `entitlements_allocate_all`: no `subject_key`.
  - Each names the organisation. The two allocation actions also name the community.
  - `subject_key` holds one key, never a list. A CHECK allows a plan or add-on key (`^[a-z][a-z0-9_]{1,31}$`) or an entitlement key (the entitlement pattern, at most 64 characters), and nothing else.
- **`app.audit_events`.** A new action and purpose, `entitlements.operator.changed`, registered with `defineAuditAction` and `defineAuditPurpose` in `modules/core/entitlements/public`. One row for each affected community, with ids only.
- **Platform writes.** These are new functions in `modules/core/entitlements` (`platform` role):
  - `setOrganisationAddOns`
  - `revokeOverride`
  - `setAllocation` (allocate or remove one key)
  - `allocateAll`
  - `allocateNewCommunity`

  `assignPlan` and `grantOverride` change to the keep-choices rule. Their old wipe-and-rebuild behaviour is not kept.

- **Migration:** one expand migration (the next number) for the operator events column and CHECKs. No platform table changes.
- **No personal data is added anywhere.**

## Rules touched

- **New permissions:** `ops.entitlements.view` (`platform_admin`, `platform_support`) and `ops.entitlements.manage` (`platform_admin`).
- **No tenant permission changes.** `entitlements.view` and `entitlements.manage` stay as they are.
- **Sensitive:** this chunk touches tenancy and billing, so it gets the second fresh-context review when its pull request opens (AGENTS.md §2).
- **Tenancy:**
  - Every route checks that the community belongs to the organisation before writing.
  - Platform tables are written only through `modules/core/entitlements`, on the `platform` role.
  - The `app` audit row is written through the existing tenant audit writer, with that community's scope.
- **Residency:** unchanged. Everything runs in the regional service.
- **Minors:** not touched.

## Contracts

Routes follow the console's existing pattern: `POST`, ids in the body, an `/options` route for the passkey challenge. Every write takes `ticketReference` and `assertion`.

| Route                                                       | Permission                |
| ----------------------------------------------------------- | ------------------------- |
| `POST /v1/ops/entitlements/organisations/get`               | `ops.entitlements.view`   |
| `POST /v1/ops/entitlements/plan/options` and `/set`         | `ops.entitlements.manage` |
| `POST /v1/ops/entitlements/add-ons/options` and `/set`      | `ops.entitlements.manage` |
| `POST /v1/ops/entitlements/exceptions/options` and `/grant` | `ops.entitlements.manage` |
| `POST /v1/ops/entitlements/exceptions/revoke`               | `ops.entitlements.manage` |
| `POST /v1/ops/entitlements/allocations/options` and `/set`  | `ops.entitlements.manage` |
| `POST /v1/ops/entitlements/allocations/all`                 | `ops.entitlements.manage` |

- **Schemas:** Zod schemas in `packages/contracts/src/ops.ts`.
- **`get` returns:**
  - the plan key and whether billing sets it;
  - the plan list;
  - add-ons, with which are on;
  - exceptions (key and expiry);
  - entitled keys;
  - communities, with allocated keys and switched-off keys.
- **Events and the website:** no events, no website surface.

## Risks

- **A plan change on a self-serve organisation reverted by Stripe.** Mitigation: the route refuses it, with a test.
- **An allocation write reaching another organisation's community.** Mitigation: the community-belongs check runs in the same transaction, with a must-fail test.
- **Keep-choices rule bugs** that give a community a module the operator removed, or drop one it should keep. Mitigation: table tests for each change kind (plan, add-on, exception grant and revoke, new community), and a must-fail that brings back wipe-and-rebuild.
- **Audit gaps.** Mitigation: the operator event is written before the change, and the answer is 503 without it, as today. A test checks the tenant row.
- **Stale snapshot on other tasks**, for up to 60 seconds. The screen says so.
- **Two writes to one organisation at once**, computing allocations from stale sets. Mitigation: the organisation row lock, with a two-connection test.
- **A tenant audit row that can't be written after the change.** Mitigation: the operator event is already recorded, the answer is 500 `incomplete`, and the idempotent write is run again.
- **A Stripe-driven plan change** writes no operator event and no tenant audit row. It is the parish's own Stripe purchase, and billing's records cover it, as today.
- **Add-on events are written before the change, one per add-on.** If a later event fails with 503, no change is made, and the events already written record an attempt. The operator runs it again.
- **Cost:** no new resource billed by the hour or month. Staging stays parked.

## Laravel parity

Laravel has one parish per install, a developer-only Module Toggles page with 11 module switches and feature checklists, no plans, no add-ons and no limits.

| Laravel behaviour                                        | Core                                                                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Modules on or off per parish, set by a developer account | Kept, changed: an operator allocates modules per community in the ops console, with a ticket and passkey, audited.                               |
| Features on or off inside a module                       | Kept, changed: features are their own keys (for example `giving.recurring`) and are allocated the same way.                                      |
| A switched-off module hides its pages and keeps its data | Kept: allocation and toggles hide, never delete (§10.4).                                                                                         |
| Disabled module answers 403 or 404 inconsistently        | Changed: the API's existing entitlement guard decides, the same way everywhere.                                                                  |
| Parish admins cannot switch modules                      | Changed (already shipped in `entitlements-plans`): a parish can switch off, and back on, what the operator allocated. It can never add a module. |
| Unvalidated settings blob, no audit                      | Changed: keys come from the catalogue, and every change is audited for the operator and the parish.                                              |
| Module names in the toggles page                         | Kept: the parish page shows names from the catalogue.                                                                                            |

Nothing is dropped.

## Out-of-band

- **Legal:** none.
- **New subprocessor:** none.
- **Architecture:** §10.3 gains the keep-choices rule and the console as the writer for invoiced plans, add-ons, exceptions and allocations. No ADR is needed, because ADR 0014 decision 4 already says invoiced plans are operator-managed.
- **Project owner decisions this chunk does not take:** Q8b (plan contents) and which plans include `module.giving`.
