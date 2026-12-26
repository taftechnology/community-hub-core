# ADR 0027: Communities, the first owner and suspension in the ops console

- Status: accepted (2026-12-06, Abdus Salam)
- Date: 2026-12-08
- Spec: docs/specs/2026-12-06-ops-communities.md
- Plan: docs/plans/2026-12-06-ops-communities.md
- Extends: [ADR 0023](0023-staff-2fa-recovery.md) and [ADR 0024](0024-staff-2fa-setup-code.md)
- Amends: [ADR 0024](0024-staff-2fa-setup-code.md) point 8 and O2; architecture §11.4 and §13.1

## Context

Every new client needed the project owner to run `provision-owner` by hand: a secret, an ECS task override with three database roles, and a read of stdout. Operators could see the directory but could not create a community, name it or give it a type.

ADR 0024 point 8 says no HTTP route marks an account for a set-up code. ADR 0023 rests on "the operator reads no tenant record". A console create route has to do both: mark the first owner's account, and write that owner's first rows in a new organisation.

A community can also need to stop being edited, for example for non-payment, without being closed. Closing needs the offboarding job (architecture §18) and is not built here.

The project owner decided D2 to D4 and D6 to D8 on 2026-12-06. The chunk owner decided D1 (the split of row A5) and D5 (`provision-owner` stays).

## Decision

1. **The route marks the first owner (D2).** `POST /v1/ops/communities/create` creates an organisation, its first community and its first owner. It runs the owner steps through `apps/api/src/first-owner.ts` only, the one function `provision-owner` also calls. It marks the owner's account for a set-up code and grants `org_owner` and `community_admin`. A `platform_security` operator then issues the set-up code on the existing screen, after the call-back check in the runbook. This amends ADR 0024 point 8: one route marks an account, and it does so only by calling `first-owner.ts`. No route file marks directly. The repository scan (pin 42 in `setup-code-route-scan.test.ts`) now names `first-owner.ts` where it named `provision-owner.ts`, and still refuses a mark from any route file.
2. **Who and how.** `ops.communities.create` is held by `platform_admin`. The route follows the ops write order (ADR 0023 point 8): Origin, operator session and role, body, a fresh passkey assertion of that operator, the role read again. It carries a ticket reference. The guard is shared in `ops-guard.ts` with the support routes; their behaviour did not change.
3. **What an operator route may write (D6).** Exactly these tenant rows, for a new organisation only: the membership, the two grants and `access.owner.bootstrapped`. For a community added to an existing organisation it writes one audit row, `tenancy.community.added`, at that organisation's scope, so its owners see it. The only tenant read is whether the organisation already has an owner, and who. It is compared inside the transaction and never returned. No operator route returns tenant data. ADR 0023's "the operator reads no tenant record" is restated, not weakened: the operator still sees no tenant record in any answer.
4. **One answer for an unusable owner (D7).** An address that already has a second factor, or an organisation that already has a different owner, both answer `409 owner_unavailable`. The platform admin cannot tell them apart, because ADR 0023 lets only `platform_security` learn that an account exists. One bit remains, usable or not, and is accepted. The organisation and community are created without an owner. The operator asks a `platform_security` operator to check the address (runbook), then sends the form again with a usable one.
5. **Marking ends other sessions.** Marking an existing account with no factor ends that person's sessions in every other organisation (ADR 0024 R1). This is accepted: the person signs in again.
6. **A create is three steps and is safe to repeat.** The platform rows, the identity row and the tenant grants use three database roles, so no one transaction holds them. The route writes the operator event `community_create` first, in its own identity transaction, with the ids it will use. If that write fails, nothing is created. Then it writes the platform rows, then calls `first-owner.ts`, which marks the owner and grants inside one tenant transaction. If a later step fails the answer is `500 incomplete`. The same form sent again finds the rows by slug, checks the names, type and organisation match, and runs the remaining steps. A different value for an existing slug is `slug_taken`. A mark commits before the organisation lock is taken (ADR 0024 point 10), so in a race between two addresses the loser's account is already marked and signed out before the lock decides.
7. **Writes live in `community-writes.ts`.** `modules/core/tenancy/infrastructure/community-writes.ts` holds the platform writes. The `platform` role writes only platform tables. Names and slugs are checked in full by the tenancy module after the passkey.
8. **Types, names and pack.** Migration `0031` adds `platform.community_types` (seeded with `church`, "Parish / church", pack `faith-church`), and `name` on organisations and communities, `type_key` and `vertical_pack` on communities. Changing a type changes the type only; the pack stays (D4). A `platform_admin` adds types with `ops.community_types.manage`. A new organisation is `implicit`; adding a community to it sets `explicit` in the same transaction, unless the form asked for `explicit` from the start (D8). Slugs cannot be changed.
9. **Operator events.** `identity.operator_events` gains `target_organisation_id` and `target_community_id`, and the actions `community_create`, `organisation_update`, `community_update`, `community_type_create`, `community_suspend`, `community_unsuspend` and `billing_reconcile`. Database checks tie the targets and the ticket reference to the action. The events hold ids, enums and a ticket reference only, never an address or a name.
10. **Suspend (D3, project owner, 2026-12-06).** `POST /v1/ops/communities/suspend` and `/unsuspend` take a reason (`non_payment`, `client_request`, `abuse`, `other`), a ticket reference and a fresh passkey, and need `ops.communities.lifecycle` (`platform_admin`). A suspended community is read-only for its staff: the write guard refuses a write with `423`, after the billing check, so a community that is both read-only for billing and suspended answers `402`. Its public content stays up. Retention sweeps still run on it. The community row carries `suspended_at` and `suspended_reason`, and `platform.community_suspension_events` is an append-only history. A suspend of a suspended community, or an unsuspend of one that is not, answers `409` before anything is written. The organisation's own audit log gets a row after the commit; if that row fails the answer says `audit: "failed"` and the suspension stands.
11. **Billing follows suspension.** Stripe collection is paused with `keep_as_draft` only when the organisation has at least one community and every one is suspended. `reconcileCollection` (`modules/core/billing`) locks the organisation's billing account row, reads the communities after the lock, and sets or clears `pause_collection`. It acts only on a live self-serve subscription and never writes the billing columns. It is called after the commit by suspend, unsuspend, a community added to an existing organisation, and the checkout webhook after it links a subscription. Each Stripe call is keyed by the operator or Stripe event id. A Stripe failure answers `200` with `billing: "failed"`; the change stands. `POST /v1/ops/organisations/billing/reconcile` (the **Reconcile billing** button) repeats the step on request, with a ticket reference and a passkey. Invoices raised while paused stay as drafts and an operator finalises or deletes them in the Stripe Dashboard (runbook).
12. **Reads.** `POST /v1/ops/organisations/get` returns the organisation, each community with its type and `suspendedAt` and `suspendedReason`, and `billingCollection` (expected and actual, or `null` with no live self-serve subscription). The directory carries `suspended` for each community. None carries an address, an owner or any tenant data.
13. **`provision-owner` stays (D5).** It is unchanged in behaviour, for a new environment before any operator exists, and as a fallback. It now calls `first-owner.ts`, which gained an optional `beforeGrant` hook that only `provision-owner` uses, for the staging proof's chosen set-up code. The create route does not use it. The runbook points to the console first.

## Consequences

- ADR 0024's consequence "Every API task must run this build before anything marks" applies to the create route. No build without the set-up code gate may serve it. Every build since `staff-2fa-setup-code` has the gate.
- **Accepted residual: one bit about an address.** A `platform_admin` learns whether an address is usable as a new owner (point 4), not why.
- **Accepted residual: a person marked by the route loses their sessions in other organisations** (point 5).
- **Accepted residual: an event with no change after it.** A failed create can leave a `community_create` event with nothing created. It records an attempt.
- **A suspension is not a block on the community's public site.** Public content, reads and the Public Content API are unaffected.
- **The Stripe step is separate from the suspension.** A suspension can stand while collection has not yet paused. The console shows expected and actual, and Reconcile billing fixes it.
- **Close and slug change are not built.** The roadmap row "Community lifecycle (close, slug change)" holds them. Close needs the offboarding job.
- **Verified on the staging hostname on 2026-12-26,** in the milestone proof `day-one-proof`: the project owner's operator created a client and a second parish by hand, and the new owner signed in. The proof found that adding a parish did not raise the count in Stripe, which has its own fix. The plan before it was: operator passkeys cannot be automated. The next milestone proof has the project owner create one synthetic community by hand, and the harness then signs in as its owner.
- **No new subprocessor or AWS resource.** Stripe is called from the regional service, as before.
- **Rollback.** Revert the merge. Migration `0031` adds tables and columns only. Old code ignores them. A revert also removes the write guard, so a suspended community becomes writable again; its Stripe collection stays as it was, so check Stripe by hand.

## Accepted residual risks

- **Resumed create can confirm an owner.** A `platform_admin` who sends a create form that exactly matches an existing organisation learns from 200 versus 409 whether an address is its owner. It is accepted because a retry after a lost answer must succeed, every attempt needs a fresh passkey and a ticket, and every attempt writes an operator event.
- **An event can name IDs never created.** When two identical creates race, the loser's `community_create` event carries IDs that were never created. The event records an attempt.
- **A write can land just after a suspension.** The suspension check and the write are separate transactions, so a write that passed the check just before a suspension still lands. The same window exists for billing read-only.
- **The passkey assertion is not bound to the action.** A challenge is bound to the operator, not the route. A follow-up should store the permission on the challenge and check it at verify. This applies to all ops routes, including the support routes on `main`.
- **Checkout and the portal stay open while suspended**, so a client suspended for non-payment can pay (spec).

## Alternatives considered

- **Invite the first owner by email.** Rejected (D2): it needs an operator invitation path, and invitees are not gated by a set-up code (ADR 0024 O3).
- **Create the organisation and community without an owner in the console.** Rejected (D6): the operator would still need `provision-owner` to finish.
- **Show the detailed reason to the platform admin.** Rejected (D7): ADR 0023 keeps account existence with `platform_security`.
- **Re-derive the pack when the type changes.** Rejected (D4): it would change the wording parishes see.
- **Always create `explicit` organisations.** Rejected (D8): architecture §6.2 makes a single parish `implicit`.
- **Remove `provision-owner`.** Rejected (D5): a new environment has no operator yet.
- **Pause Stripe collection on every suspension.** Rejected (D3): one suspended community of several would stop the others' billing.
- **Close in this chunk.** Rejected (D3): it needs the offboarding job.
