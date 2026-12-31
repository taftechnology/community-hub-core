# Ops console build guide

The Community Hub **ops console** is the SaaS admin surface. SaaS operators sign in on the ops hostname and manage every community and the platform from its dashboard. It is **not being built now**. This document records roadmap rows and a build guide so each part can ship as its own chunk with its own spec, plan and pull request ([`AGENTS.md`](../AGENTS.md) §3).

---

## What exists today

| Piece                     | Path                                               | What it does                                                                                                                                                                                                                                                                                         |
| ------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ops UI shell              | `apps/ops`                                         | Sign-in with passkeys, enrolment, read-only directory (`docs/specs/2026-10-26-ops-console-ui.md`)                                                                                                                                                                                                    |
| Ops HTTP routes           | `apps/api/src/ops-routes.ts`                       | Enrolment, passkeys, session, `GET /v1/ops/me`, `GET /v1/ops/directory`; role → permission map with `ops.directory.view` for all three platform roles                                                                                                                                                |
| Operator cookies          | `apps/api/src/ops-cookies.ts`                      | `__Host-ops_at` / `__Host-ops_rt`, Origin check                                                                                                                                                                                                                                                      |
| Static bundle             | `apps/api/src/ops-static.ts`                       | Serves `apps/ops` when `OPS_STATIC_DIR` is set                                                                                                                                                                                                                                                       |
| First tenant bootstrap    | `apps/api/src/provision-owner.ts`                  | One-off: creates an organisation, community and owner user, and marks a new owner for a set-up code (`docs/runbooks/apply-staging-au.md`, **Provision the first owner**)                                                                                                                             |
| Operator administration   | `apps/api/src/ops-operator.ts`                     | One-off: grant, revoke, recover operators, for self-recovery, a sole `platform_admin` and lock-out (`docs/runbooks/ops-operator.md`)                                                                                                                                                                 |
| Operators and audit view  | `apps/ops`, `apps/api/src/ops-operator-routes.ts`  | List, find by email, grant, revoke and recover operators; the operator audit view (`docs/runbooks/ops-operator.md`, area 2)                                                                                                                                                                          |
| Stripe plan / price setup | `apps/api/src/billing-admin.ts`                    | One-off: Stripe products, prices, tax rate, billing mode (`docs/runbooks/apply-staging-au.md`, **Stripe billing**)                                                                                                                                                                                   |
| Plans and prices          | `apps/ops`, `apps/api/src/ops-billing-routes.ts`   | List prices and the setup fee with history, tag, create, change and sync prices, GST settings, and per-organisation billing with Apply current GST settings and Mark setup fee paid (area 3, A6a)                                                                                                    |
| Communities               | `apps/ops`, `apps/api/src/ops-community-routes.ts` | Create a community and its first owner, edit names, types and packs, add types, suspend and unsuspend, reconcile billing (`docs/runbooks/onboard-client.md`, `docs/runbooks/suspend-community.md`, area 1)                                                                                           |
| Second-factor reset       | `apps/ops`, `apps/api/src/ops-routes.ts`           | A screen and two routes for `platform_security`: reset a person's tenant second factor, mark them and show their set-up code once (`docs/runbooks/ops-second-factor-reset.md`, area 10)                                                                                                              |
| Issue set-up code         | `apps/ops`, `apps/api/src/ops-routes.ts`           | A screen and two routes for `platform_security`: issue a set-up code for a marked person with no factor (`docs/runbooks/ops-second-factor-reset.md`, area 10)                                                                                                                                        |
| Support requests          | `apps/ops`, `apps/api/src/ops-support-routes.ts`   | An inbox of every community's requests (metadata only), Find by reference, and for one request a passkey-gated open, answer, close and Remove text; on only while `SUPPORT_REQUESTS_ENABLED` is on (`docs/runbooks/ops-support-requests.md`, [ADR 0032](adr/0032-support-requests-operator-read.md)) |

Merged specs: `docs/specs/2026-10-22-ops-operator-identity.md`, `docs/specs/2026-10-25-ops-console-api.md`, `docs/specs/2026-10-26-ops-operator-oneoff.md`, `docs/specs/2026-10-26-ops-console-ui.md`, `docs/specs/2026-10-27-ops-console-proof.md`, `docs/specs/2026-10-17-stripe-billing.md`, `docs/specs/2026-10-19-billing-read-only.md`, `docs/specs/2026-10-12-entitlements-plans.md`, `docs/specs/2026-10-28-usage-facts.md`, `docs/specs/2026-11-29-staff-2fa-recovery.md`, `docs/specs/2026-12-02-staff-2fa-setup-code.md`.

---

## Rules every ops chunk keeps

| Rule                                                                                                                                                                  | Source                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Operators sign in with passkeys on the ops hostname; platform roles require passkeys (no email OTP to start or recover a platform session)                            | [`architecture.md`](../architecture.md) §11.4                                                                                                |
| Operator identity actions are recorded in `identity.operator_events` (ids only, no personal data in the payload). Tenant-visible grant reads use the tenant audit log | [`architecture.md`](../architecture.md) §11.4, §19.2; operator identity specs. **Proposed:** new ops-area audit action names in later chunks |
| The `platform` database role has **no** privileges on the `app` schema                                                                                                | [`architecture.md`](../architecture.md) §11.4, §7.2                                                                                          |
| Tenant data is read only under a §11.4 grant, using the `app` role with tenant scope set per transaction                                                              | [`architecture.md`](../architecture.md) §11.4                                                                                                |
| Support grants and break-glass never include a minor's details (except support request text, ADR 0032)                                                                | [ADR 0017](adr/0017-childrens-data-access.md); [`architecture.md`](../architecture.md) §11.4                                                 |
| No personal data in URLs, logs, traces, analytics or AI calls                                                                                                         | [`AGENTS.md`](../AGENTS.md) §1 rules 5–6; [`architecture.md`](../architecture.md) §17, D17                                                   |
| Personal data stays in Australia (`ap-southeast-2`); Stripe Billing and webhooks use the Sydney hostname                                                              | [`AGENTS.md`](../AGENTS.md) §1 rule 1; [`architecture.md`](../architecture.md) §7.3, §14                                                     |
| Ops UI composes `packages/ui` and meets WCAG 2.2 AA                                                                                                                   | [`architecture.md`](../architecture.md) §8.5, §21.1; [`AGENTS.md`](../AGENTS.md) §6                                                          |
| Permissions are enforced in the API, not only hidden in the UI                                                                                                        | [`architecture.md`](../architecture.md) §8.5 rule 3; [`AGENTS.md`](../AGENTS.md) §6                                                          |
| Destructive actions ask for confirmation                                                                                                                              | Product convention; each area spec states which actions                                                                                      |

---

## Areas (build order)

### 1. Communities and first admin

**Status: built (`ops-communities`), except close and slug change.** Spec `docs/specs/2026-12-06-ops-communities.md`, ADR [0027](adr/0027-ops-console-first-owner.md). Close needs the offboarding job ([`architecture.md`](../architecture.md) §18) and is the roadmap row "Community lifecycle (close, slug change)".

**What operators can do.** A `platform_admin` creates an organisation, its first community and its first owner, or adds a community to an existing organisation. They name organisations and communities, change a community's type and pack, add community types, and suspend and unsuspend a community. All three platform roles see the directory and an organisation's detail. A `platform_security` operator then issues the owner's set-up code on the existing screen. Runbooks: [`onboard-client.md`](runbooks/onboard-client.md) and [`suspend-community.md`](runbooks/suspend-community.md).

**Community type (project owner, 2026-12-06).** Every community has a type, set by a `platform_admin` when the community is created and changeable later. Types come from a list in the `platform` schema (`platform.community_types`), and a `platform_admin` can add a type from the console. The list starts with `church` (shown as "Parish / church", pack `faith-church`). The type is shown and filterable in the directory. It decides which apps may list the community (App Registry `community_types`) and picks the community's default vertical pack when it is created. Changing the type changes the type only; the pack stays.

**What it replaces.** The `provision-owner` one-off (`apps/api/src/provision-owner.ts`) for a client. The one-off stays for a new environment before any operator exists.

**Data.** `platform.organisations` and `platform.communities` gain `name`; communities gain `type_key`, `vertical_pack`, `suspended_at` and `suspended_reason`. New tables `platform.community_types` and `platform.community_suspension_events` (migration `0031`). `identity.operator_events` gains `target_organisation_id` and `target_community_id`.

**Routes.** What changed from the proposal: every new route is a `POST` on a fixed path with ids in the body (no ids in paths), and the write routes take a fresh passkey assertion and a ticket reference.

- `GET /v1/ops/directory` (unchanged method), with the name, type and `suspended` for each community.
- `POST /v1/ops/communities/create/options` and `/create`: organisation, community and first owner. The owner's address is in the body and in no answer.
- `POST /v1/ops/communities/update`, `/organisations/update`, `/organisations/get`.
- `POST /v1/ops/community-types/list` and `/create`.
- `POST /v1/ops/communities/lifecycle/options`, `/suspend` and `/unsuspend`.
- `POST /v1/ops/organisations/billing/reconcile`: sets Stripe collection to match the communities.

**Permissions.**

| Key                          | Role holders                                              |
| ---------------------------- | --------------------------------------------------------- |
| `ops.communities.view`       | `platform_admin`, `platform_support`, `platform_security` |
| `ops.communities.create`     | `platform_admin`                                          |
| `ops.communities.edit`       | `platform_admin`                                          |
| `ops.community_types.manage` | `platform_admin`                                          |
| `ops.communities.lifecycle`  | `platform_admin`                                          |

`ops.directory.view` is the same check as `ops.communities.view`.

**Audit.** Every create, edit, type creation, suspend, unsuspend and billing reconcile appends an operator event with action and target ids only. The create route also writes the tenant audit rows `access.owner.bootstrapped` (new organisation) or `tenancy.community.added` (existing organisation).

**What changed from the proposal.**

- The owner is attached by a set-up code, not an email invitation (D2). This area marks an account through `first-owner.ts` only (ADR 0027 point 1). Both second-factor resets mark too ([ADR 0050](adr/0050-set-up-codes-for-resets-and-invitees.md)).
- An address that cannot be used, or an organisation that already has a different owner, gives one answer, `owner_unavailable` (D7).
- Suspend is built, and close is not (D3). A suspended community is read-only for staff (`423`), its public content stays up, and Stripe collection pauses only when every community of the organisation is suspended.
- A community's slug cannot be changed, and organisations and communities have a name. Close and slug change come later.

**Sensitive?** Yes — tenancy, authentication and billing side-effects.

**Depends on.** Ops sign-in and directory (`ops-console-api`, `ops-console-ui` — done).

**Decided.** Directory today: each organisation returns `id`, `slug`, `kind` and `region`; each community returns `id` and `slug` (`GET /v1/ops/directory`, `listDirectory` in `modules/core/tenancy/infrastructure/directory.ts`; the UI shows slug, kind and region for organisations, not ids). Closing a community follows the **tenant offboarding** resumable job in the regional service ([`architecture.md`](../architecture.md) §18). Billing read-only behaviour when an organisation cannot write is already specified in `docs/specs/2026-10-19-billing-read-only.md` — cite that spec; do not redesign the 402 guard here.

**Open for the spec.** What **suspend** and **close** mean in product terms; whether suspend blocks sign-in, writes, or public surfaces; timing relative to Stripe subscription state; whether the first admin is invited by email or linked to an existing identity user.

---

### 2. Operators and the operator audit view

**Status: built (`ops-operators`).** Spec `docs/specs/2026-12-06-ops-operators.md`, ADR [0028](adr/0028-operators-in-the-ops-console.md).

**What operators can do.** `platform_admin` and `platform_security` see the **Operators** page: every user with a live grant, by user ID, with roles, statuses, passkey counts and dates, and **Find by email**, which never echoes the address. They grant and revoke operators with a ticket reference and their own passkey. Anything that involves `platform_security` needs an actor who holds it. A `platform_security` operator recovers another operator. Nobody acts on themselves, and no console action leaves no active `platform_security` or `platform_admin` holder. The API generates the enrolment code and shows it once. All three roles see the **Audit** page: operator events, newest first, the last 30 days without routine sign-ins by default, filtered by an ID, with **Load more**. Runbook: [`ops-operator.md`](runbooks/ops-operator.md).

**Routes.** `POST /v1/ops/operators/list`, `/find`, `/options`, `/grant`, `/revoke`, `/recover`, and `POST /v1/ops/audit/events`.

**Permissions.**

| Key                     | Role holders                                              |
| ----------------------- | --------------------------------------------------------- |
| `ops.operators.view`    | `platform_admin`, `platform_security`                     |
| `ops.operators.manage`  | `platform_admin`, `platform_security` (plus D1's rule)    |
| `ops.operators.recover` | `platform_security` (the role is also required)           |
| `ops.audit.view`        | `platform_admin`, `platform_support`, `platform_security` |

**Data.** `identity.operator_events.actor_user_id` (migration `0032`), with the ticket and actor checks, and an index for the audit view's paging. No `app` reads.

**Built (A18, `ops-data-gaps`, [ADR 0037](adr/0037-operator-enrolment-links-and-role-changes.md)).** Spec `docs/specs/2026-12-15-ops-data-gaps.md`.

- **Change roles.** An active operator's row opens a dialog with the three roles. Added roles work at once, removed roles are revoked at once, passkeys and the other grants stay, and the next request reads the new roles. Refused on yourself, with no role left, with no change, on a pending or window-closed operator, under D1 and under D5.
- **Send a new enrolment link.** A pending or window-closed operator's row emails them a link to the enrol page with a new code in the URL fragment and a new 24-hour window. Passkey and ticket needed. The console never shows the code or the address.
- **Revoked operators.** The list shows revoked operators on request, with the revoked date, and **Grant** again.
- **Audit.** An **Action** filter, and an organisation filter chip from the organisation page's **Recent operator actions** panel.
- **Directory and organisation.** Billing, Plan and Created columns and a Billing filter for `ops.billing.view` holders; Created on the organisation page and **Current period ends** in its Billing panel.
- **Support.** Counts on the status tabs (`POST /v1/ops/support/requests/counts`) and an Activity list on a request.
- **Routes added.** `POST /v1/ops/operators/roles`, `/v1/ops/operators/enrolment-link` and `/v1/ops/support/requests/counts`.
- **Data.** Migration `0047_ops_data_gaps`: `platform.organisations.created_at` (null for existing rows), a partial index on `identity.operator_events` by target organisation, `enrolment_link_sent` in three checks, and `app.support_inbox_counts()`.

**Not built.** Two-person recovery (ADR 0015 still applies, review by 2027-04-30); exporting the audit view; audit date filters. The `ops-operator` one-off stays.

---

### 3. Plans, prices and billing

**Built (A6a, `ops-plan-prices`, [ADR 0030](adr/0030-plan-prices-and-setup-fee.md)).** **Plans and prices** shows each plan and the setup fee with its amount, lookup key, since when and how many subscriptions are on an older Price; **Tag current Prices**, **Create a price**, **Change price** (the amount repeated in words), **Sync from Stripe** with **Record**, and **GST settings**. Each organisation page has a **Billing** panel: state, mode, plan, quantity, the Price the client is on, whether its GST rate is current, **Apply current GST settings** and **Mark setup fee paid**. Routes are `POST /v1/ops/billing/...` (spec Contracts). `ops.billing.view` is held by `platform_admin` and `platform_support`; `ops.billing.edit` by `platform_admin`. Checkout adds the setup fee once per organisation. Runbook: **Plan prices in the ops console** in `docs/runbooks/apply-staging-au.md`.

**Built (A6b, `ops-special-pricing`, [ADR 0036](adr/0036-special-pricing-through-stripe-schedules.md)).** Each organisation's **Billing** panel gains:

- **Special pricing:** give it (percentage off, amount off each month, or custom price per community; one month, N months or forever; from the next paid invoice or a date; reason, ticket and invoice label), cancel it before it starts, or end it early with 30 days' notice.
- **Change setup fee for this client:** waive, reduce or clear, until the fee is paid.
- **Move to current price:** with an emailed notice and a start on the first billing date at least 30 days later.

**Plans and prices** gains **Move clients to the current price**: a preview of counts, then a run whose membership is frozen at start, processed 25 at a time and resumable with a passkey. The project owner's decisions S1 to S11 and E1 to E3 (2026-12-15) are in the spec, `docs/specs/2026-12-15-ops-special-pricing.md`. Steps: **Special pricing and price moves** in `docs/runbooks/apply-staging-au.md`. The routes and permissions below were the earlier proposal; A6a's and A6b's are the ones built.

**What operators can do (target).** Edit the two plan prices (AUD 200 and AUD 500 per month), the AUD 1,500 one-off setup fee, and GST handling (listed prices exclude GST; tax charged on top); sync Stripe Billing products and prices from the regional service; view billing mode and account state per organisation.

**What it replaces.** `billing-admin` one-off (`apps/api/src/billing-admin.ts`).

Both plans include `module.engagement` (Mass Times), as Laravel does.

**Data.** `platform.plans`, billing settings and accounts (`core/billing`, `core/entitlements` — see stripe-billing and entitlements-plans specs). Stripe ids stored as internal platform columns.

**Routes (Proposed).**

- `GET /v1/ops/billing/plans`
- `PATCH /v1/ops/billing/plans/{planId}` — integer minor units only
- `PATCH /v1/ops/billing/setup-fee`
- `POST /v1/ops/billing/sync` — re-read from Stripe
- `GET /v1/ops/billing/organisations/{organisationId}` — state and mode (ids only)

**Permissions (Proposed).**

| Key                | **Proposed** role holders            |
| ------------------ | ------------------------------------ |
| `ops.billing.view` | `platform_admin`, `platform_support` |
| `ops.billing.edit` | `platform_admin`                     |

**Audit.** Every price or fee change and every sync.

**Sensitive?** Yes — billing and money.

**Depends on.** Stripe Billing on `main` (`stripe-billing`, `billing-read-only`).

**Decided.** Two plans at **AUD 200 and AUD 500 per month**, **AUD 1,500** one-off setup fee, **excluding GST** with tax on top; integer minor units; editable in the ops console (owner 2026-11-04, [`architecture.md`](../architecture.md) §10). Billing is **Stripe Billing from the regional service**; webhooks on the **Sydney hostname** ([`architecture.md`](../architecture.md) §14, [`AGENTS.md`](../AGENTS.md) §1). When existing Laravel clients move (deferred, project owner 2026-12-06), they move with **no loss of features** whatever plan they land on (owner decisions 2026-11-04).

**Price changes and special pricing (project owner, 2026-12-06).** A `platform_admin` can change a plan's list price and the setup fee at any time. New sign-ups pay the new price. Clients already subscribed keep their current price until an operator moves them, one by one or all at once, with notice to the client. A `platform_admin` can also give one client (its organisation's subscription; for a single parish this is the same as its community) special pricing: a percentage off, a fixed amount off, or a custom monthly price, each for one month, a set number of months, or forever; and a waived or reduced setup fee. Each special price needs a reason, shows on that client's billing page in the console, and is audited. Amounts are integer minor units, GST on top as for list prices. Discounts are applied through Stripe Billing (coupons, or a price for that client) from the regional service.

**Open for the spec.** How an operator moves existing clients to a new price; whether sync is automatic on save or explicit; display currency and rounding rules in the UI.

---

### 4. Modules per community

**Built (A5b).** Spec [`docs/specs/2026-12-14-ops-modules.md`](specs/2026-12-14-ops-modules.md). The **Modules** panel on the organisation page shows the plan, add-ons, contract exceptions and a table of communities against modules.

**What operators can do.**

- **Set the plan** of an invoiced organisation, or one with no billing row. A self-serve organisation's plan is set by Stripe and shows read-only; the route answers 409 `plan_set_by_billing`.
- **Set the add-ons.**
- **Grant or revoke a contract exception:** a key from the catalogue, with an expiry from tomorrow (Sydney) to three years ahead.
- **Allocate or remove one module for one community,** for keys the organisation is entitled to. Removing hides the module and deletes nothing.
- **Give every community all its modules,** which also fixes communities that have none.

Plan contents and feature flags stay one-offs.

**Keep-choices rule.** A plan, add-on or exception change only adds or removes the keys whose entitlement changed. Every other allocation, including an operator's per-community removal, stays. A key the organisation loses and later regains goes back to every community. A community created in the console gets every entitled key straight after it is created.

**Key catalogue.** `packages/contracts/src/entitlements.ts` names every key. `guardEntitlement` and `checkEntitlement` take only catalogue keys, and the parish **Module Toggles** page shows the names.

**Routes.** All `POST`, ids in the body; every write takes `ticketReference` and a passkey `assertion` from its `/options` route.

- `/v1/ops/entitlements/organisations/get`
- `/v1/ops/entitlements/plan/options` and `/set`
- `/v1/ops/entitlements/add-ons/options` and `/set`
- `/v1/ops/entitlements/exceptions/options`, `/grant` and `/revoke`
- `/v1/ops/entitlements/allocations/options`, `/set` and `/all`

**Permissions.**

| Key                       | Role holders                         |
| ------------------------- | ------------------------------------ |
| `ops.entitlements.view`   | `platform_admin`, `platform_support` |
| `ops.entitlements.manage` | `platform_admin`                     |

**Audit.** Each change writes an operator event before the change (503 if it can't), with the key in `subject_key`:

- `entitlements_plan_set`
- `entitlements_add_on_add` and `entitlements_add_on_remove`
- `entitlements_exception_grant` and `entitlements_exception_revoke`
- `entitlements_allocation_add` and `entitlements_allocation_remove`
- `entitlements_allocate_all`

After the change, each affected community gets an `entitlements.operator.changed` row in its own audit log. If one can't be written the answer is 500 `incomplete`; sending the same request again finishes it.

**Effect.** Communities see a change within a minute (the snapshot cache).

---

### 5. Support access (grants and break-glass)

**What operators can do (target).** Open a time-boxed support grant after ticket reference and in-product tenant approval; read tenant data only through grant-scoped `app` role sessions; run break-glass with two `platform_security` operators; never browse tenant data outside a grant.

**What it replaces.** No one-off; grants are a future tenant/API feature referenced in [`architecture.md`](../architecture.md) §11.4.

**Data.** **Proposed:** needs tables for grant requests, active grants, break-glass episodes — classification in the spec. Reads use existing `app` tables under RLS with tenant scope.

**Routes (Proposed).**

- `POST /v1/ops/support/grants` — request with ticket reference
- `GET /v1/ops/support/grants/{grantId}`
- `POST /v1/ops/support/grants/{grantId}/end`
- `POST /v1/ops/support/break-glass` — two-operator ceremony per spec
- Grant-scoped read routes reuse tenant module paths with ops session + grant id (ids only in paths)

**Permissions (Proposed).**

| Key                       | **Proposed** role holders        |
| ------------------------- | -------------------------------- |
| `ops.support.grant`       | `platform_support`               |
| `ops.support.break_glass` | `platform_security` (two-person) |

**Audit.** Every grant read is audited and visible to the tenant ([`architecture.md`](../architecture.md) §11.4). Operator events for grant lifecycle.

**Sensitive?** Yes — authentication, tenancy, children's data (excluded), residency.

**Depends on.** Tenant approval flow in admin; Area 2 for operator roles.

**Decided.** Exactly [`architecture.md`](../architecture.md) §11.4: ticket reference, in-product approval, default **4-hour** time-box, scoped to named modules, every read audited; break-glass needs **two** `platform_security` people and the tenant is told afterwards; grants and break-glass **never** include a minor's details ([ADR 0017](adr/0017-childrens-data-access.md)).

**Project owner decision (2026-12-06): admin sessions.** This replaces the in-product approval, the time box and the module scope above, once the area's ADR is written. An operator opens a client's community as its admin, to do what the community asked. Each session needs a ticket reference only: no approval in the product and no notice to the community. It lasts until the operator ends it, and never longer than the operator's own eight-hour sign-in. A `platform_admin` can do everything a community admin can, including adding users, creating roles and giving roles. `platform_support` and `platform_security` can do the rest of an admin's work but cannot add or invite users, create roles or give roles, so they can never give themselves or anyone full access. No operator ever sees sensitive data in any community: restricted and confidential fields stay masked, nothing about a minor is shown, and pastoral notes, certificates, per-donor giving, exports and the per-field View are refused. Every action is audited under the operator's id and appears in the community's audit log. The spec must stop an operator from reaching sensitive data another way, for example a `platform_admin` adding an address they control and then signing in as that user. Users and roles added in an admin session are audited under the operator's id. **Also decided (project owner, 2026-12-06):** a user or role added during an admin session works for everything except sensitive data until a community admin confirms it in the product; an operator may overwrite a masked field (for example a member's email or phone) without seeing its old or new value; the ADR also updates AGENTS.md §1 rule 1 so that an admin session counts as a grant, and the client terms need a clause that our staff may access a community to handle its requests. Break-glass is unchanged.

**Built (A7a, [ADR 0034](adr/0034-admin-sessions.md)).** On an organisation's page each community row has **Open admin**, for holders of `ops.admin_sessions.open` (all three operator roles).

1. The operator enters a ticket reference and confirms with their passkey. The challenge comes from `POST /v1/ops/admin-sessions/options` and is bound to the organisation, community and ticket.
2. `POST /v1/ops/admin-sessions/start` writes the operator event `admin_session_started` with the ticket, creates a `support` session and writes `support.session.started` in the community's audit log (no ticket).
3. It returns a 60-second one-time code. The console opens the admin with `#support=<code>`, and the admin claims it at `POST /v1/auth/support-session/claim`.
4. The admin shows a support banner and **End session**, and offers only the safe screens: Module toggles, Service times, Bulletins, Notice Board, Events without RSVPs, and Giving campaigns.

Every write is audited with actor kind `support` and a `support.session.action` row. The session ends:

- on **End session**;
- from the console's own sessions list (`POST /v1/ops/admin-sessions/{list,end}`);
- when the operator's ops session family ends or their grant is revoked;
- after eight hours at most.

The steps are in [`docs/runbooks/ops-admin-sessions.md`](runbooks/ops-admin-sessions.md). **A7b** adds the masked people screens, overwriting a masked field, and `platform_admin` user and role management.

**Open for the spec.** Module list for scope; UI for tenant approvers; how operators invoke read APIs without personal data in URLs; break-glass ceremony details.

---

### 5b. Support requests (built, A16)

**Built.** The **Support requests** page (`/support`) lists every community's requests, metadata only, by status, with **Find by reference**. Opening a request (`/support/:orgId/:requestId`) needs the operator's own passkey and shows the subject and thread for that request only. An operator can answer, close and remove text, each with a fresh passkey. Held by `platform_support` and `platform_admin` through `ops.support.view` (inbox, Find) and `ops.support.answer` (open, answer, close, remove text). `platform_security` holds neither.

**Routes.** `POST /v1/ops/support/requests/{list,find,options,open,answer,close,remove-text}`, all `POST` with ids in the body. They answer 404 while `SUPPORT_REQUESTS_ENABLED` is off, and `GET /v1/ops/me` carries `supportRequests`.

**Rules.** The text is read with the `app` role scoped to the located community, never through `platform`. Every open writes an ops event and a row in the community's own audit log. On seeing a child's details the operator removes that text first. The basis, the exception to ADR 0017 point 4 and the inbox boundary are in [ADR 0032](adr/0032-support-requests-operator-read.md). The steps are in [`docs/runbooks/ops-support-requests.md`](runbooks/ops-support-requests.md).

---

### 6. Default tax receipt wording

**Built** in `giving` (spec `docs/specs/2026-12-14-giving.md`). The ops console **Receipt wording** page sets the platform default tax receipt and DGR wording. A parish uses it unless it sets its own wording in Giving settings in its admin.

**Data.** `platform.giving_receipt_default`, one row, `internal` (not personal). No `org_id`; owned by `core/tenancy`.

**Routes.**

- `POST /v1/ops/giving/receipt-default/get`, `/options` and `/set`
- `POST /v1/ops/giving/stripe-emails-off/options` and `/confirm`

**Permissions.**

| Key                               | Role holders                         |
| --------------------------------- | ------------------------------------ |
| `ops.giving.receipt_default.view` | `platform_admin`, `platform_support` |
| `ops.giving.receipt_default.edit` | `platform_admin`                     |
| `ops.giving.stripe_emails_off`    | `platform_admin`                     |

`ops.giving.stripe_emails_off` records that Stripe's own donor emails are off for one community's connected account. It is on the community's card on the organisation page, as **Confirm Stripe emails are off**. A community takes gifts only after it is confirmed, so donors get one receipt, from the community. It is audited as `giving_stripe_emails_off` with the organisation and community, and the receipt wording change as `giving_receipt_default_update`. Both need a ticket reference and a passkey check.

**Go-live, per parish.** Open the parish's connected account with **View Dashboard as this account** in Stripe, turn off **Successful payments** under Customer emails, then press **Confirm Stripe emails are off** here. GivingJar's deploy runbook lists the same step.

**Audit.** Every change to default wording.

**Sensitive?** No — product copy, not PII.

**Depends on.** `giving` module and receipts behaviour ([`architecture.md`](../architecture.md) §14.3).

**Decided.** Default set in the ops console; a parish that does not use it sets its own in **Giving settings** in admin (owner 2026-11-04, [`architecture.md`](../architecture.md) §14.3, Q18 closed).

**Open for the spec.** Rich text versus plain; versioning; whether parishes see a diff when the default changes; hash or version id in audit, not full text in logs.

---

### 7. Restore one community

**What operators can do (target).** Run a restore for one community from backup or point-in-time, given the parish's ticket reference, without affecting other communities in the shared database; see progress and outcome without any minor's details.

**What it replaces.** Manual runbook steps today (no console).

**Data.** RDS backup / PITR in `ap-southeast-2` only ([`architecture.md`](../architecture.md) §22). **Proposed:** needs a table for restore jobs (community id, ticket reference, status, operator id).

**Routes (Proposed).**

- `POST /v1/ops/restore/communities/{communityId}` — body: ticket reference id only
- `GET /v1/ops/restore/jobs/{jobId}`

**Permissions (Proposed).**

| Key                | **Proposed** role holders             |
| ------------------ | ------------------------------------- |
| `ops.restore.run`  | `platform_admin`                      |
| `ops.restore.view` | `platform_admin`, `platform_security` |

**Audit.** Logged in the **ops audit** and in **that parish's audit log** (owner 2026-11-04).

**Sensitive?** Yes — residency, tenancy, encryption, children's data (tool must not show minors).

**Depends on.** Area 2 audit view; backup design in architecture §22.

**Decided.** Community staff cannot see or restore backups; parish asks with a **ticket reference**; restore **one community** without affecting others; restore tool **never shows a minor's details**; data stays in **`ap-southeast-2`** ([`architecture.md`](../architecture.md) §22, [ADR 0017](adr/0017-childrens-data-access.md)).

**Open for the spec.** PITR versus snapshot; dry-run; communication to the parish; technical isolation mechanism in a shared database (Q21 requirement closed — design in this chunk).

---

### 8. Mobile app listings

**Status.** Shipped as A10b (spec `docs/specs/2026-12-16-app-registry.md`, [ADR 0038](adr/0038-app-registry.md)).

**What operators can do.** Create and edit App Registry rows (name, other names, bundle IDs, push app ID, community types, vertical, oldest supported version; the key and the mode cannot change); search for an eligible community and add it to an app as a draft; set a listing draft, live or hidden, featured, ordered, with a suburb, state, postcode, optional street address, coordinates and verified. Going live is refused in words when the community's plan lacks `mobile.listing`, when it is suspended, or when the suburb, state or coordinates are missing. A support operator reads everything and changes nothing.

**What it replaces.** Staff screens in the Website Control Panel, where every row was public.

**Data.** `platform.mobile_apps` and `platform.app_listings` ([`architecture.md`](../architecture.md) §13). Coordinates are stored to two decimal places, about a kilometre.

**Routes.** All `POST`, ids in the body, on the ops hostname.

- `/v1/ops/apps/list`, `/v1/ops/apps/get`, `/v1/ops/apps/listings/list`, `/v1/ops/apps/listings/eligible` (view)
- `/v1/ops/apps/create`, `/v1/ops/apps/update`, `/v1/ops/apps/listings/set` (manage)

Errors: `community_not_eligible`, `entitlement_missing`, `community_suspended`, `location_required`, `unknown_community_type`, `alias_taken` (with the field), `version_conflict`.

**Permissions.**

| Key               | Role holders                         |
| ----------------- | ------------------------------------ |
| `ops.apps.view`   | `platform_admin`, `platform_support` |
| `ops.apps.manage` | `platform_admin`                     |

**Audit.** Each write records an operator event before it changes anything: `app_create`, `app_update` and `app_listing_set`. The event holds IDs and a ticket reference only (`target_app_id`, and the community for a listing), never a name, alias, suburb or coordinate. Every write needs a ticket reference. None needs a fresh passkey: this is directory metadata.

**Sensitive?** No. Directory metadata with no personal data.

**Depends on.** Entitlement `mobile.listing`; Community Info (A10a) for the Site Title, description and logo.

**Decided.** Operators create app rows and listings in the ops console; entitlement is necessary but **nothing appears in an app until an operator lists the community** ([`architecture.md`](../architecture.md) §13). White-label (`single`) apps are deferred until store accounts are decided.

---

### 9. Website templates

**Status.** Built on the website lane's branch, waiting for review (spec `docs/specs/2026-12-31-jellycube-host-adapter.md`, "Website templates").

**What operators can do.** See the templates a community's website can start from, and upload one: a .zip of up to 64 MB, a name and an optional cover picture. Jellycube then builds it once to check it, and the card shows **Checking**, **Ready**, or **Failed** with the reason. One template is checked at a time. A template that is not being checked can be edited (its name and its cover, never its .zip) and deleted. Websites made from it keep their own copy.

**Data.** `platform.website_templates`, and `platform.website_template_pieces`, which holds a zip only while it is on its way to Jellycube. No personal data. Jellycube keeps the file; we keep the name, the state and the cover.

**Routes.** All `POST`, ids in the body, on the ops hostname.

- `/v1/ops/website-templates/list`, `/v1/ops/website-templates/cover` (view)
- `/v1/ops/website-templates/start`, `/v1/ops/website-templates/piece`, `/v1/ops/website-templates/finish`, `/v1/ops/website-templates/update`, `/v1/ops/website-templates/delete` (manage)

Errors: `not_set_up`, `busy`, `not_found`, `unreachable`, `file_invalid`, `cover_invalid`.

**Permissions.** The two of area 8: `ops.apps.view` and `ops.apps.manage`.

**Audit.** `website_template_upload`, `website_template_update` and `website_template_delete`, each recorded before anything changes. Only an update takes a ticket reference. The template's row keeps the id of its upload's event. No fresh passkey: none of them changes a community's website.

**Sensitive?** No.

---

### 9. Usage views

**What operators can do (target).** See platform product intelligence: feature adoption (entitled / toggled / used), idle communities, surface mix, adoption lag — as described in [`architecture.md`](../architecture.md) §19.3 ops console bullets. Not tenant billing dashboards and not user-level analytics.

**What it replaces.** No one-off; `core/usage` writes `app.usage_facts_daily` today (`docs/specs/2026-10-28-usage-facts.md`).

**Data.** `app.usage_facts_daily` (regional) and, **Proposed**, a `platform` copy table filled by a scheduled job (allow-list of count columns only — leaning in architecture, not decided).

**Routes (Proposed).**

- `GET /v1/ops/usage/summary` — query: date range and feature keys only (no personal data in query strings)
- `GET /v1/ops/usage/communities/{communityId}` — aggregate counts only

**Permissions (Proposed).**

| Key              | **Proposed** role holders            |
| ---------------- | ------------------------------------ |
| `ops.usage.view` | `platform_admin`, `platform_support` |

**Audit.** Read-only views; optional log of exports if added later.

**Sensitive?** Yes — residency (aggregates derived from tenant data); small-count suppression required.

**Depends on.** `usage-facts` on `main`; optional platform copy job (Q17).

**Decided.** Views match [`architecture.md`](../architecture.md) §19.3 ops console subsection. **Where counts are read is Q17 (open)** — leaning: scheduled job under tenant scope writes allow-listed columns to `platform`; `platform` role still has no privileges on `app`.

**Open for the spec.** Q17 resolution; suppression rules for small communities; refresh cadence; whether operators can export CSV.

---

### 10. Second-factor reset (implemented)

**What operators can do.** A `platform_security` operator resets a person's tenant second factor when the product cannot: the person belongs to another organisation, is the only owner of their organisation, or no owner or admin of their organisation can act. The operator enters the person's address and a ticket reference, confirms, and proves their own identity with a passkey. The screen is **Second-factor reset** in `apps/ops`. It shows the link and the route only when `GET /v1/ops/me` grants `ops.second_factor.reset`.

**What the operator sees.** Only the answer: "Done. They have been signed out of the admin." with the person's set-up code, or a refusal ("No account uses that address.", "This person is a Community Hub operator. Their recovery goes to the project owner.", "That is your own account. Ask another platform_security operator.", "This person has a passkey on another site. Nothing was changed. Ask the project owner to clear it first.", a ticket reference or passkey message, or a general error). Never the person's name, organisations, roles or grants. The address is cleared from the form after every answer and is never kept in the URL, storage or logs.

**What it does.** It removes the person's tenant TOTP, tenant passkeys and backup codes, ends their `tenant` and `second_factor` sessions, and removes every `community_admin` grant they hold. It never touches an operator passkey, grant or session, and it refuses a person who holds an operator grant. It marks the person, so they cannot set up a new factor without a set-up code, and shows that code to the operator once. The person is emailed, without the code. No link or session is made for the operator or the person. A person with a user-verified staff passkey on another site is refused and nothing changes.

**Routes.**

- `POST /v1/ops/second-factor/reset/options` makes a passkey challenge for the signed-in operator.
- `POST /v1/ops/second-factor/reset` takes `{ email, ticketReference, assertion }`. The address is in the body, never in the path or the query. It answers `{ code }` with `Cache-Control: no-store`, or `409 { "error": "other_passkey_remains" }`.

**Permissions.**

| Key                       | Role holders        |
| ------------------------- | ------------------- |
| `ops.second_factor.reset` | `platform_security` |

`platform_admin` and `platform_support` do not hold it.

**Set-up code from the reset ([ADR 0050](adr/0050-set-up-codes-for-resets-and-invitees.md)).** There is no option: every support reset marks the person in the same transaction as the factor removal. The screen shows the code once, with a button to hide it, and clears it when the operator leaves the screen. The operator reads it to the person on the call-back. It works once and lasts 7 days. If it is lost, issue another (below).

**Issue set-up code.** A `platform_security` operator issues a set-up code for a person who is marked and has no factor, when the product cannot serve them (a new or imported organisation's first owner, a sole owner, a person in two organisations, or a person whose code from a support reset was lost or has expired). The screen is **Issue set-up code** in `apps/ops`. It shows the link and the route only when `GET /v1/ops/me` grants `ops.second_factor.setup_code`. The operator enters the person's address and a ticket reference, confirms, and proves their own identity with a passkey. The code is shown once, with a button to hide it, and is cleared when the operator leaves the screen. The address is cleared after every answer. The operator reads the code to the person by phone after the call-back check in the runbook. It is never sent by email.

- `POST /v1/ops/second-factor/setup-code/options` makes a passkey challenge for the signed-in operator.
- `POST /v1/ops/second-factor/setup-code` takes `{ email, ticketReference, assertion }` and answers `{ code }` with `Cache-Control: no-store`.

| Key                            | Role holders        |
| ------------------------------ | ------------------- |
| `ops.second_factor.setup_code` | `platform_security` |

The checks run in the reset's order: Origin, operator session and role, body, passkey, the role read again, then the address lookup. It refuses a person with a live operator grant (`422`), the operator's own account (`422`), and a person who is not marked or already has a factor (`409`). It writes an operator event `setup_code_issue` with the ticket reference and target, and a linked `setup_code_issued_by_support` row, in one identity transaction. It writes no tenant audit row and does not remove `community_admin`. The person is emailed a notice that never contains the code.

**Audit.** An operator event `second_factor_reset` with the ticket reference and the target, in `identity.operator_events`. One audit row in every organisation the person belongs to, showing the operator's user id and never the ticket. One audit row for each `community_admin` grant removed.

**Sensitive?** Yes — authentication, operator access and children's data.

**Decided.** The runbook, the two reconciliation queries and the identity check done out of band are in [`docs/runbooks/ops-second-factor-reset.md`](runbooks/ops-second-factor-reset.md). The design, the order of the three steps and the owner decisions are in [ADR 0023](adr/0023-staff-2fa-recovery.md). Two-person approval of a support reset waits for the two-person `platform_security` work of [ADR 0015](adr/0015-interim-operator-recovery.md).

---

## Build order and dependencies

1. **Communities and first admin** — replaces `provision-owner`; foundation for every other area that targets a tenant.
2. **Operators and audit view** — replaces `ops-operator`; needed before sensitive actions are delegated away from the owner.
3. **Plans, prices and billing** — replaces `billing-admin`; commercial truth for entitlements and read-only billing.
4. **Modules per community** — built (A5b).
5. **Support access** — needs operator roles and tenant approval flows; must not ship before ADR 0017 rules are clear in UI.
6. **Default receipt wording** — independent; small surface.
7. **Restore one community** — needs audit view and §22 design; highest operational risk.
8. **Mobile app listings** — needs App Registry from Phase 2 mobile work.
9. **Usage views** — needs usage facts and Q17 decided; read-only analytics last.

---

## Not in the ops console

From owner decisions:

- **No tenant data browsing** outside an §11.4 grant (minors' details excluded) or, once built, an admin session (area 5). The one exception is the text of a support request a community sent to Community Hub support, which an operator reads only by opening that request ([ADR 0032](adr/0032-support-requests-operator-read.md)). An admin session never shows sensitive data ([`architecture.md`](../architecture.md) §11.4).
- **No minors' details ever**, including under break-glass ([ADR 0017](adr/0017-childrens-data-access.md)) (except support request text, [ADR 0032](adr/0032-support-requests-operator-read.md)).
- **No backup download** for anyone ([`architecture.md`](../architecture.md) §22).
