# Spec: Communities, community types and the first owner in the ops console

Slug: ops-communities
Status: approved (2026-12-06, Abdus Salam)
Architecture refs: §6.3 (platform schema), §11.4 (operators), §13.1 (community model and type), §18 (offboarding, not built here); D16; ADR 0009, ADR 0023, ADR 0024
Work split: lane A, row A5, first half. Sensitive: tenancy and authentication (it marks a first owner for a set-up code from a route). The owner's assistant runs the second review when the PR opens.

## Owner decisions

**Decided by the project owner (2026-12-06): D1 and D2 as recommended (split; the first owner by the set-up code), D3 and D4 as marked in their rows, D5 to D8 as recommended.**

These are my recommendations. D1 and D5 are the chunk owner's calls; the rest are the project owner's. Lane A is the project owner's own lane, so both answers come from him.

| #                | Question                                                                                                                                                                                                                                                                                                                                                                             | Recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Alternative                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1 (chunk owner) | Row A5 is "Communities and first admin + Modules per community". It touches tenancy, identity, access and entitlements, which is more than the two modules AGENTS.md §3 allows in one chunk.                                                                                                                                                                                         | **Split A5 into two chunks.** This one: communities, types and the first owner. Even so, this chunk touches tenancy, identity, access, contracts, the API and the ops app; the split removes the entitlements half, which is separate tables and its own decisions. The next (`ops-modules`): plan, add-ons, allocations and overrides per community. Moving the second half is one line in `docs/work-split.md`, made in this chunk's last task.                 | One chunk for the whole row, written as one spec with a stated reason for breaking the §3 split rule.                                                                                  |
| D2               | How does an operator give a new community its first owner?                                                                                                                                                                                                                                                                                                                           | **As `provision-owner` does today.** The create route makes or finds the owner's account, marks it "set-up code required", and grants `org_owner` and `community_admin`. A `platform_security` operator then issues the set-up code on the existing ops screen, by phone, with the call-back check. This needs an ADR (0026) that amends ADR 0024 point 8, which says no HTTP route marks an account.                                                             | Invite the owner by email. The tenant invitation flow needs a tenant inviter, so this needs a new operator-invitation path, and invitees are not gated by a set-up code (ADR 0024 O3). |
| D3               | Suspend and close                                                                                                                                                                                                                                                                                                                                                                    | **Decided by the project owner (2026-12-06): suspend is in this chunk; close stays out** (it needs the offboarding job, architecture §18). A suspended community is read-only for its staff, like billing read-only; its public content stays up; Stripe collection pauses only when every community of the organisation is suspended, with invoices kept as drafts. See "Suspend and unsuspend".                                                                 | —                                                                                                                                                                                      |
| D4               | What does changing a community's type do?                                                                                                                                                                                                                                                                                                                                            | **Decided as recommended (2026-12-06). It changes the type only.** The vertical pack recorded at creation stays. A `platform_admin` can change the pack separately. No website template or app listing exists yet to change.                                                                                                                                                                                                                                      | Re-derive the pack from the new type, which would change the wording parishes see (for example "Mass Times").                                                                          |
| D6               | The create route writes tenant rows (membership, the two grants and `access.owner.bootstrapped`) through `bootstrapOwner`, from an operator route. ADR 0023 rests on "the operator reads no tenant record".                                                                                                                                                                          | **Accept it, and say so in ADR 0026:** an operator route may write exactly these first-owner rows, for a new organisation only. The only tenant read is whether the organisation already has an owner, and who, compared inside the transaction and never returned. No operator route returns tenant data. Adding a community to an existing organisation writes a tenant audit row `tenancy.community.added` at that organisation's scope, so its owners see it. | Keep first-owner creation in the `provision-owner` one-off only, and have the console create the organisation and community without an owner.                                          |
| D7               | A `platform_admin` would learn whether an address has an account with a second factor (`in_use`), or that this organisation already has a different owner (`other_owner`, on a resumed create). ADR 0023 lets only `platform_security` learn account existence. Marking an existing account with no factor also ends that person's sessions in any other organisation (ADR 0024 R1). | **One answer for both: `owner_unavailable`, "This address can't be used as a new owner. Ask a security operator to check it."** The runbook has a `platform_security` operator look it up. Ending other sessions is accepted: the person signs in again. One bit remains (usable or not), which is accepted.                                                                                                                                                      | Show the detailed reason to the `platform_admin`, and accept the disclosure.                                                                                                           |
| D8               | Organisation kind. Architecture §6.2: a single parish is an **implicit** organisation, and adding a second community makes it explicit.                                                                                                                                                                                                                                              | **Follow §6.2.** A new organisation is `implicit`. Adding a community to an implicit organisation sets `explicit` in the same transaction. The form has a checkbox "This organisation will have several communities (for example a diocese)", off by default, which creates it `explicit` from the start.                                                                                                                                                         | Always create `explicit`. That shows organisation features to every single parish.                                                                                                     |
| D5               | Is `provision-owner` kept?                                                                                                                                                                                                                                                                                                                                                           | **Yes, unchanged**, for a new environment before any operator exists, and as a fallback. The runbook points to the console first.                                                                                                                                                                                                                                                                                                                                 | Remove it once the console route ships.                                                                                                                                                |

## Problem

Every new client today needs the project owner to run the `provision-owner` one-off:

- create a secret by hand;
- run an ECS task override with all three database roles;
- read the result from stdout;
- delete the secret.

Operators can see the directory but cannot create a community, name it, or give it a type. Communities have no name and no type in the database, so the ops directory shows only slugs. The project owner's decision of 2026-12-06 says every community has a type from a list, that a `platform_admin` can add types, and that the type picks the community's default vertical pack.

## Scope

In:

- **Data:**
  - A community type list in the `platform` schema, starting with `church` ("Parish / church", pack `faith-church`).
  - `name` on organisations and communities.
  - `type_key` and `vertical_pack` on communities.
  - Operator events for the new actions, with target organisation and community IDs.
- **Ops API:** create an organisation, its first community and its first owner; create a community in an existing organisation; edit names, type and pack; list and add types; read one organisation's detail.
- **Ops console:**
  - the directory gains name, type and a type filter;
  - a "New community" form;
  - an organisation detail page with an edit form;
  - a "Community types" page.
- **Suspend and unsuspend** a community (D3).
- ADR 0026, amending ADR 0024 point 8 for the create route, and recording suspend.
- Runbook: "Onboard a new client", which replaces the `provision-owner` steps for staging and production once this ships.

Out:

- Plans, add-ons, allocations, overrides and feature flags per community. These are the `ops-modules` chunk (D1).
- Close and offboarding (D3).
- Billing. A new organisation has no billing row, which means `invoiced` (ADR 0014 point 4), as with `provision-owner` today. Self-serve checkout and `billing-admin mode` are unchanged.
- App listings, website templates and Jellycube site creation. The type is stored so they can use it later.
- Admin wording per community. The admin still imports `faith-church` directly, which is right while `church` is the only type. A later chunk reads `vertical_pack` once a second type exists.
- Community Info fields such as address, logo and timezone. These are row A10.

## Behaviour

### Who can do what

| Action                                                                                           | Permission                   | Roles                                                     |
| ------------------------------------------------------------------------------------------------ | ---------------------------- | --------------------------------------------------------- |
| See the directory, an organisation's detail and the type list                                    | `ops.communities.view`       | `platform_admin`, `platform_support`, `platform_security` |
| Create an organisation and community with its first owner, or add a community to an organisation | `ops.communities.create`     | `platform_admin`                                          |
| Edit organisation and community name, type and pack                                              | `ops.communities.edit`       | `platform_admin`                                          |
| Add a community type                                                                             | `ops.community_types.manage` | `platform_admin`                                          |
| Suspend or unsuspend a community                                                                 | `ops.communities.lifecycle`  | `platform_admin`                                          |

`ops.directory.view` keeps working: it is the same check as `ops.communities.view`, and the map gives both to the same three roles. Every write follows the existing ops write order (ADR 0023 point 8):

1. Origin.
2. Operator session and role.
3. Body.
4. A fresh check with the operator's own passkey, for create, suspend and unsuspend.
5. The role read again.

### Directory

- Each organisation shows its name, slug, kind ("Single community" for implicit, "Several communities" for explicit) and region. Each community shows its name, slug and type label.
- A type filter, applied in the browser over the loaded list. The list stays capped at 500 with the existing "truncated" notice.
- Communities created before this chunk have no name. They show their slug, with "No name yet" beside it, until an operator edits them.

### New community

A form with:

- **Organisation:** new, or an existing one picked from the directory. New is the default.
- **Organisation name and slug.** For a new organisation only. The slug is suggested from the name and can be edited.
- **"This organisation will have several communities"**, for a new organisation only, off by default (D8).
- **Community name and slug.** The form warns that a slug cannot be changed later.
- **Type:** a picker over the type list, defaulting to `church`. The pack shows beside it, read-only, and is taken from the type.
- **First owner's email address.** For a new organisation only, checked with the same format check the support screens use. An existing organisation already has an owner, so its new community gets no owner here. An `org_owner` can grant `community_admin` in the admin as today.
- **Ticket reference.** Required, `^[A-Za-z0-9-]{3,32}$`, as the support screens use.

On submit, the browser asks for the operator's passkey, then posts.

**Result for a new organisation:**

- "Created. The owner's account needs a set-up code before they can sign in."
- A link to the set-up code screen, which a `platform_security` operator uses (D2).
- The email address is never shown back.

**Result for an existing organisation:** "Community created."

**Errors, each shown beside its field or at the top:**

- `slug_taken`: the slug exists anywhere on the platform.
- `slug_invalid`: shorter than 3 characters, reserved, or outside the pattern (the existing `domain/slug.ts` rules).
- `type_unknown`.
- `owner_unavailable`: the address already has a second factor, or this organisation already has a different owner (D7). The organisation and community are created, but no owner is attached. The message tells the operator to ask a `platform_security` operator, who checks the address with the runbook. The operator then sends the form again with a usable address; the organisation and community resume, because resume matching ignores the email.
- `slug_taken` also covers a lost race: if two operators create one slug at once, one succeeds and the other gets `slug_taken`, unless both sent identical input, in which case the second resumes.
- `not_found`: the existing organisation is gone.
- `incomplete` (500): a later step failed. Send the same form again.
- `unavailable` (503).

**A retry is safe.** The create runs in three steps, because the platform rows, the identity row and the tenant grants use three database roles:

1. **Platform:** organisation and community rows (platform role, one transaction).
2. **Identity:** find or create the user and mark them (identity role, under the second-factor lock, as `requireSetupCode` does).
3. **Tenant:** `bootstrapOwner` grants `org_owner` and `community_admin` and writes `access.owner.bootstrapped` (app role, one transaction).

If step 2 or 3 fails, the answer is `500 incomplete` and the form keeps its values. Sending the same form again finds the organisation and community by slug, checks that the names, type and organisation match, and runs the remaining steps. This mirrors `provision-owner`'s resolution. A different name, type or organisation for an existing slug is `slug_taken`.

**The operator event is written first.** The platform rows, the identity row and the tenant grants use three database roles, so no single transaction can hold the change and its operator event. The route therefore writes the operator event `community_create` (with the organisation and community IDs it is about to use, which the server generates, or the existing IDs on a retry) in its own identity transaction **before** step 1. If that write fails, nothing is created. An event with no change after it records an attempt, which is safe. Step 3 is recorded by the existing tenant audit event `access.owner.bootstrapped`.

Steps 2 and 3 are the same code `provision-owner` runs. This chunk moves them into one shared function, which both call.

### Organisation detail and edit

- Reached from the directory by clicking the organisation's name. The page route carries the organisation ID in the hash (`#/organisations/<uuid>`), never a name or slug. The API call carries it in the JSON body.
- Shows the organisation's name, slug, kind and region, and each community's name, slug, type and pack.
- **Edit** (`ops.communities.edit`): organisation name; each community's name, type and pack.
  - The pack is a picker over the known packs (today only `faith-church`).
  - Changing the type does not change the pack (D4). The form says so under the type field.
  - Slugs are not editable or deletable in this chunk. They are in tenant URLs and the admin's community selection. A typo needs the project owner (a later row adds slug change with offboarding).
- Each save writes one operator event with the action and the target IDs. Edits need no ticket: they change names and the type only, never access.

### Suspend and unsuspend

**Decided by the project owner (2026-12-06).** From the organisation detail page, per community.

**Suspend:**

1. The form takes a reason from a fixed list (`non_payment`, `client_request`, `abuse`, `other`) and a ticket. The confirmation says: "Staff of <community> will be able to sign in and look, but not change anything. Its public website and app content stay up." If this is the organisation's last active community and it pays through Stripe, it adds: "Stripe will not raise new charges while it is suspended. Invoices already open are still collected. Invoices raised while suspended are kept as drafts for you to decide on."
2. Ops write order with a fresh passkey. The API reads the community first and answers `409 already_suspended` before writing anything. Then the operator event `community_suspend` (ticket, organisation and community IDs) is written, as for every write in this chunk. The event records the attempt; a lost race after it (the community suspended meanwhile) answers `409` and the event stays, which the runbook explains.
3. In one platform transaction: `communities.suspended_at` and `suspended_reason` are set (refused again with `409` if already set), and a row is appended to `platform.community_suspension_events` (suspend, the reason, the operator, the time). The history survives unsuspend.
4. A tenant audit row `tenancy.community.suspended` (actor kind `support`, the operator's ID, the community as target) at the organisation's scope, so its owners see it. If that write fails after the commit, the suspension stands, the answer carries `audit: "failed"`, and the operator event and history row are the record.
5. **Billing reconcile** (below), after the commit, never inside the suspend transaction.

**Unsuspend:** the reverse. Precondition read (`409 not_suspended`), operator event `community_unsuspend`, clear the columns and append the history row, tenant audit row `tenancy.community.unsuspended`, then billing reconcile. Draft invoices from the pause are left in Stripe for the operator to finalise or delete in the Dashboard; the runbook says how.

**Billing reconcile** (`reconcileCollection(organisationId)`), one function for every path:

- It locks the organisation's `platform.billing_accounts` row (`for update`, the lock `apply.ts` already takes while it calls Stripe).
- **Desired:** paused exactly when the organisation has at least one community and every one is suspended (zero communities counts as not all suspended).
- **Actual:** read from Stripe (`pause_collection` on the subscription).
- It acts only for `self_serve` accounts with a subscription that is not `canceled` or `incomplete_expired`. Otherwise it answers `unchanged`.
- If desired and actual differ, it sets `pause_collection: {behavior: "keep_as_draft"}` or clears it (`""`), with idempotency key `pause:` or `resume:<organisation id>:<operator event id>`.
- It answers `paused`, `resumed`, `unchanged` or `failed`.
- **Callers:** suspend, unsuspend, community create (a new active community in a fully suspended organisation resumes billing), the `checkout.session.completed` webhook after it links a subscription, and the **Reconcile billing** button.
- **The organisation page shows expected and actual collection state every time it loads.** When they differ it shows "Billing does not match the communities' state" and **Reconcile billing** (its own operator event `billing_reconcile`, ticket and fresh passkey). A lost response therefore always leaves a visible trace.

**What a suspended community's staff see:**

- They sign in as usual. Every staff write answers `423` with body `{"error": "community_suspended"}`.
  - The check lives in one shared `assertCommunityWritable(scope)` that runs billing read-only first (`402`), then suspension (`423`).
  - `guardWrite` calls it after its existing "no grant" early return and inside its `try`, so a non-member still gets the normal `403` and a failed read answers `503`.
  - `POST /v1/invitations/accept`, which checks billing itself today (`invitation-routes.ts:878-887`), calls it too, so no invitation can be accepted into a suspended community.
- **Organisation-level grants:** an org owner or admin can still change organisation-level data through another, active community of the organisation. No write body names a second community, so they cannot write into the suspended one.
- **Retention sweeps are not stopped:** the deleted-records sweeps (`family-sweep.ts`, `contact-sweep.ts`) keep running for a suspended community. They pass `{suspension: "ignore"}` and still respect billing read-only as today.
- The admin shows a banner on every page: "This community is suspended. You can view everything, but changes are turned off. Contact Community Hub support." `/v1/access/capabilities` adds `suspended: true` (a contract change in `packages/contracts/src/access.ts`), and the admin API client turns any `423` into the same banner.
- Public content (website collections, app content) and public writes (forms, RSVPs) are unchanged, as under billing read-only. Billing routes (checkout, portal) stay open so a client suspended for non-payment can pay.
- The ops directory shows "Suspended" on the community and a filter for it.
- **Billing while partly suspended:** one subscription covers the whole organisation, so a suspended community in an organisation with active ones is still counted and billed. That follows from the decision.

**Webhooks:** `apply.ts` reads only the subscription's `status`, and `pause_collection` leaves it `active`, so the billing state is unchanged. Stripe's separate `paused` status (a trial that ended without a payment method) is a different feature and keeps today's handling. A test pins both.

### Community types

- A list of key, label and default pack, with the number of communities of each type.
- **Add type** (`ops.community_types.manage`): key (`^[a-z][a-z0-9-]{1,31}$`), label (1 to 60 characters) and default pack (a picker over the known packs).
- Types cannot be deleted or renamed in this chunk. A type in use must not disappear, and a label change can wait until someone needs it.

### Empty, error and offline states

- No types: impossible, because migration 0027 seeds `church`. The create form still shows "No community types. Add one first." if the list comes back empty.
- An API failure on any page shows the existing ops error banner with a retry button. A form keeps its values.
- No network: the existing ops shell message.

## Data

All in the `platform` schema, except the operator events, which are in `identity`. None of it is personal data, except the owner's email, which is written only to the existing `identity.users` and `identity.invitation_emails` paths that `findOrCreateUserByEmail` already uses.

**New table `platform.community_types`:**

| Column                  | Type              | Class    | Notes                                                                                            |
| ----------------------- | ----------------- | -------- | ------------------------------------------------------------------------------------------------ |
| `key`                   | text, primary key | public   | `^[a-z][a-z0-9-]{1,31}$`                                                                         |
| `label`                 | text              | public   | 1 to 60 characters                                                                               |
| `default_vertical_pack` | text              | internal | Check: in the known pack list (`faith-church` today). Widened by migration when a pack is added. |
| `created_at`            | timestamptz       | internal |                                                                                                  |

Seeded in the migration: `('church', 'Parish / church', 'faith-church')`.

**Changed `platform.organisations`:** `name` text, null for existing rows, 1 to 120 characters when set. Class `internal`. An organisation may be a diocese or a company, and its name is not shown publicly by this chunk.

**Changed `platform.communities`:**

| Column             | Type                                     | Class    | Notes                                                                                                 |
| ------------------ | ---------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `name`             | text, null for existing rows             | public   | 1 to 120 characters. The parish's own public name (architecture §13.1)                                |
| `type_key`         | text, not null, default `'church'`       | public   | FK `platform.community_types(key)`. The default fills existing rows, then stays for `provision-owner` |
| `vertical_pack`    | text, not null, default `'faith-church'` | internal | Same check as the type's pack                                                                         |
| `suspended_at`     | timestamptz, nullable                    | internal | Set while suspended (D3)                                                                              |
| `suspended_reason` | text, nullable                           | internal | Check: `non_payment`, `client_request`, `abuse`, `other`; set exactly when `suspended_at` is          |

**New `platform.community_suspension_events`** (append-only; UPDATE, DELETE and TRUNCATE revoked from the platform role): `id` uuid, `community_id` uuid FK, `action` (check `suspend`, `unsuspend`), `reason` (the four keys, set exactly for `suspend`), `operator_user_id` uuid (no FK, identity), `occurred_at`. All `internal`.

**Changed `identity.operator_events`:**

- Actions gain `community_create`, `organisation_update`, `community_update`, `community_type_create`, `community_suspend`, `community_unsuspend` and `billing_reconcile`.
- New nullable columns `target_organisation_id` uuid and `target_community_id` uuid, classed `internal`. They have no foreign key, because identity must not reference `platform`.
- Two new checks:
  - `target_organisation_id` is set exactly for the new actions other than `community_type_create`, and `target_community_id` for `community_create`, `community_update`, `community_suspend` and `community_unsuspend`;
  - `ticket_reference` is required for `community_create` and the three suspend and billing actions, as for the support actions.
  - Both checks are written as action lists that A4 and A6 extend, and are rebased on whatever is on `origin/main` when this chunk merges.
- `community_type_create` carries no target. The type key is not stored in the event; the event's time and the type's `created_at` link them.
- No payload holds a name, slug, email or label.

**No blind index or encryption.** Nothing here is personal data, and the email takes the existing identity path.

**Migration wave:** one expand migration, `0027` (renumber per `docs/work-split.md` if A2 or another lane merges `0027` first):

- the type table and its seed row;
- three nullable or defaulted columns on two platform tables, the two nullable suspend columns with their check, and the suspension history table;
- the identity check changes.

Nothing is dropped or narrowed. The old service build ignores the new columns, and `provision-owner` relies on the defaults.

## Rules touched

- **Tenancy (rule 2):** `platform` tables have no `org_id` and no RLS (§6.3). Tenant rows are written only through `bootstrapOwner` with the app role and tenant scope set per transaction, as `provision-owner` does. No ops file uses `withUnscopedAppTransaction` (pin 40 holds).
- **Authentication:**
  - The create route is the third place that marks an account for a set-up code, after `provision-owner` and the support reset.
  - It refuses an account that has a factor, never clears a factor, and the owner still cannot set up a first factor without a code a `platform_security` operator issues by phone.
  - The marking code moves out of `provision-owner.ts` into a shared `first-owner.ts`, which `provision-owner` and the create route both call. Pin 42 is updated to allow exactly `first-owner.ts` and the support reset, and a new pin checks that `first-owner.ts` is imported only by those two callers.
  - ADR 0026 records the change.
- **Separation of duties:** `platform_admin` creates and marks, and `platform_security` issues the code. The permission map does not give `ops.second_factor.setup_code` to `platform_admin` (unchanged).
- **Rule 5:** IDs only in operator events and logs. The owner's email is in the request body only, is never logged, and is never returned. A test captures logs during a create and searches them for the address.
- **Security-relevant settings** (the plan pins each with a must-fail test):
  1. Only `platform_admin` holds `ops.communities.create`, `ops.communities.edit` and `ops.community_types.manage`.
  2. Create checks, in order: Origin, session and role, body, fresh operator passkey, role read again. A missing passkey check, or a role read only before it, fails a test.
  3. The create route marks only through the shared `first-owner.ts` (`findOrCreateUserByEmail` with `setupCodeRequired: true`), refuses `in_use` before any tenant write, and pin 42 allows only `first-owner.ts` and the support reset. `first-owner.ts` is imported only by `provision-owner.ts` and the create route.
  4. A retried create with the same slug and a different organisation, name or type is refused. It never grants an owner in someone else's organisation.
  5. Every create, edit and type add writes an operator event with IDs only, committed **before** the change. If the event cannot be written, the change is not made.
  6. A `platform_admin` gets the same `owner_unavailable` answer for an address with a factor and for an organisation that already has a different owner (D7).
  7. Adding a community to an existing organisation writes `tenancy.community.added` to that organisation's tenant audit log (D6).
  8. The owner's email never appears in a response, a log line or an operator event.
  9. Only `platform_admin` holds `ops.communities.lifecycle`; suspend and unsuspend need a fresh passkey and a ticket.
  10. A suspended community refuses every staff write (`423 community_suspended`) through `assertCommunityWritable`, including invitation accept; a write to another community of the same organisation still succeeds; a non-member still gets `403`; the retention sweeps still run.
  11. `reconcileCollection` pauses with exactly `keep_as_draft` only when the organisation has at least one community and all are suspended, resumes otherwise, acts only for a live self-serve subscription, and serialises on the billing account row, so concurrent suspends and unsuspends end in the right state.
  12. A subscription that is `active` with `pause_collection` set keeps the billing state `ok` and writes allowed.

## Contracts

Routes, all `POST`, JSON only, IDs in the body, `surface: "ops"`, `billing: "exempt"`:

| Route                                          | Permission                   | Body → answer                                                                                                                                                                                                   |
| ---------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/ops/directory` (existing `GET`, extended) | `ops.communities.view`       | adds `name` to organisations; `name`, `typeKey`, `typeLabel` to communities                                                                                                                                     |
| `/v1/ops/organisations/get`                    | `ops.communities.view`       | `{organisationId}` → organisation with communities and packs                                                                                                                                                    |
| `/v1/ops/communities/create/options`           | `ops.communities.create`     | `{}` → WebAuthn options for the operator's fresh check, as the support screens use                                                                                                                              |
| `/v1/ops/communities/create`                   | `ops.communities.create`     | `{organisation: {new: {name, slug, several: boolean}} \| {existingId}, community: {name, slug, typeKey}, ownerEmail?, ticketReference, assertion}` → `{organisationId, communityId, owner: "marked" \| "none"}` |
| `/v1/ops/organisations/update`                 | `ops.communities.edit`       | `{organisationId, name}` → `204`                                                                                                                                                                                |
| `/v1/ops/communities/update`                   | `ops.communities.edit`       | `{communityId, name?, typeKey?, verticalPack?}` → `204`                                                                                                                                                         |
| `/v1/ops/community-types/list`                 | `ops.communities.view`       | `{}` → `[{key, label, defaultVerticalPack, communityCount}]`                                                                                                                                                    |
| `/v1/ops/community-types/create`               | `ops.community_types.manage` | `{key, label, defaultVerticalPack}` → `201`                                                                                                                                                                     |
| `/v1/ops/communities/lifecycle/options`        | `ops.communities.lifecycle`  | `{}` → WebAuthn options                                                                                                                                                                                         |
| `/v1/ops/communities/suspend`                  | `ops.communities.lifecycle`  | `{communityId, reason, ticketReference, assertion}` → `200 {billing: "paused" \| "unchanged" \| "failed", audit?: "failed"}`                                                                                    |
| `/v1/ops/communities/unsuspend`                | `ops.communities.lifecycle`  | `{communityId, ticketReference, assertion}` → `200 {billing: "resumed" \| "unchanged" \| "failed", audit?: "failed"}`                                                                                           |
| `/v1/ops/organisations/billing/reconcile`      | `ops.communities.lifecycle`  | `{organisationId, ticketReference, assertion}` → `200 {billing}`                                                                                                                                                |

**Tenant changes:** every `billing: "write"` route and `/v1/invitations/accept` may answer `423 {"error": "community_suspended"}`; `/v1/access/capabilities` adds `suspended` (contract and OpenAPI regenerated); the organisation detail answer adds `billingCollection: {expected, actual}`. The billing port's `StripeSubscription` gains `pauseCollection`, and `StripeBilling` gains `setPauseCollection(subscriptionId, behavior | null, idempotencyKey)`.

`ownerEmail` is required for a new organisation and refused for an existing one. Schemas live in `packages/contracts/src/ops.ts`. All answers are `no-store`.

There are no events, website collections or entitlement keys.

## Cost

None. No new AWS resource.

## Risks

| Risk                                                                  | Mitigation                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An operator gives a stranger owner rights in an existing organisation | Owners are created only with a new organisation. Retries are matched on slug, organisation and type, and a mismatch is refused. Every create needs a fresh passkey and a ticket, and is recorded.                                                                |
| A marked owner sets up a first factor from the inbox alone            | The set-up code gate from ADR 0024 is unchanged, and the route marks before granting. Pin 42 and a test prove the mark is set in the transaction that creates the user.                                                                                          |
| An account with a factor is attached                                  | `in_use` is refused before step 3. A test pins it.                                                                                                                                                                                                               |
| A half-finished create leaves an organisation with no owner           | The operator event records the attempt, and the operator sees `incomplete` or `owner_unavailable`. A retry resumes. No operator route reads tenant data to show owner status (D6).                                                                               |
| Two operators create the same slug at once                            | Slugs are unique. The loser gets `slug_taken`, or resumes if its input was identical.                                                                                                                                                                            |
| The route runs on a build without the set-up code gate                | ADR 0024's consequence "Every API task must run this build before anything marks" applies: nothing may mark until every API task runs the gated build. The route ships in a build that already has the gate, and the rollback note forbids rolling back past it. |
| The new columns break `provision-owner`                               | Defaults fill `type_key` and `vertical_pack`. Its integration tests run unchanged.                                                                                                                                                                               |
| Suspending one parish of a diocese stops the diocese's billing        | Collection pauses only when every community is suspended (setting 11).                                                                                                                                                                                           |
| Suspension and Stripe disagree after a failed call or a race          | One locked `reconcileCollection`; the organisation page shows expected and actual on every load with **Reconcile billing**.                                                                                                                                      |
| A suspension stops retention purges                                   | The sweeps ignore suspension (setting 10).                                                                                                                                                                                                                       |
| A suspended community gains a user through an old invitation          | Accept runs the same check (setting 10).                                                                                                                                                                                                                         |
| Draft invoices pile up during a long suspension                       | Kept as drafts by decision; the runbook has the operator finalise or delete them on unsuspend.                                                                                                                                                                   |
| A suspended community still takes public form submissions             | By decision: public content and public writes continue, as under billing read-only.                                                                                                                                                                              |

## Laravel parity

Laravel has no multi-tenant onboarding. Each install is one community, seeded by `php artisan migrate:fresh --seed` (`DatabaseSeeder.php`).

| Laravel                                                                              | Here                                                                                                                                   |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| A new install per client, by a developer                                             | **Changed**: an operator creates a community in the ops console.                                                                       |
| Seeded admin users with fixed passwords                                              | **Changed**: the first owner is marked for a set-up code and sets up a second factor. No fixed password exists in the new product.     |
| `community_name` in General Settings                                                 | **Kept** as `communities.name`. The other General Settings fields belong to Community Info (row A10).                                  |
| `denomination` (a nine-value dropdown defaulting to "Other"; nothing reads it)       | **Changed**: the community type list, which drives the vertical pack. Denomination as a profile field belongs to Community Info (A10). |
| Seeded general settings, including a default timezone                                | **Moved**: Community Info (A10). A new community has none until then.                                                                  |
| Seeded email templates                                                               | **Moved**: the row that owns tenant email templates (A3).                                                                              |
| Seeded website settings and default website template                                 | **Moved**: lane C (the website template chunks). The type is stored for them.                                                          |
| Seeded module defaults (family, membership, records and e-commerce off, the rest on) | **Moved**: the `ops-modules` chunk (D1).                                                                                               |
| A seeded `is_developer` all-access user                                              | **Dropped**: operators replace it, with passkeys and audit. Needs the project owner (AGENTS.md §12), listed under D2.                  |
| Module toggles behind the developer flag                                             | **Moved**: the `ops-modules` chunk (D1).                                                                                               |
| Suspend or close                                                                     | None in Laravel. **Added**: suspend and unsuspend (D3, project owner decision 2026-12-06). Close stays out.                            |

## Out-of-band

- **ADR 0026:** "A route may mark a new organisation's first owner for a set-up code". It amends ADR 0024 point 8 and O2. The decision is the project owner's (AGENTS.md §12).
- No legal sign-off. No new subprocessor. No architecture change beyond §13.1 now matching the database, and a note in §11.4 that the ops console creates communities.
