Spec: docs/specs/2026-12-06-ops-plan-prices.md

# Plan: Plan prices, the setup fee and GST in the ops console

Slug: ops-plan-prices
Status: approved (2026-12-06, Abdus Salam)
Branch: feat/2026-12-06-ops-plan-prices
Sensitive: yes (money). The owner's assistant runs the second review in a fresh session when the PR opens.

## Before task 1

- **A5 (`ops-communities`) merges first.** This plan uses what A5 adds: `apps/api/src/ops-guard.ts` (`requireOperator`, `handlePasskeyOptions`, `verifyAssertionAndRecheck`), `recordPlatformOperatorEvent` in identity's public index, the `target_organisation_id` column on `identity.operator_events`, the organisation page `apps/ops/src/organisation.tsx`, and the Stripe port on the ops routes' dependencies (A5 task 8). The spec's fallback ("if A5 has not merged, this chunk adds the column") is not used.
- Merge `origin/main` into this branch before task 1 (no apply has happened, so a rebase is also allowed). If A4 has merged too, its `operator_events` check changes are the base for task 1.
- **Numbers:** the migration takes the next free number after `origin/main` (the drafts all said `0027`). The ADR takes the next free number after A2's and A5's (expected `0027`; renumber if taken).

## Shape

| #   | Task                                                       | Main files                                                                                                                                |
| --- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Migration, manifests, operator actions                     | `modules/core/billing/db/schema.ts`, `modules/core/identity/db/schema.ts`, `packages/db/drizzle/00NN_*`, both manifests                   |
| 2   | Stripe port and adapter                                    | `modules/core/billing/domain/port.ts`, `apps/api/src/billing/stripe-adapter.ts`, every test double                                        |
| 3   | Plan lookup by metadata                                    | `modules/core/billing/infrastructure/apply.ts`                                                                                            |
| 4   | Price history store and the shared GST functions           | `modules/core/billing/infrastructure/plan-prices.ts`, `tax-settings.ts`, `apps/api/src/billing-admin.ts`                                  |
| 5   | Price operations: tag, create, change, sync                | `modules/core/billing/infrastructure/price-operations.ts`                                                                                 |
| 6   | Checkout: setup fee line and one open session              | `apps/api/src/billing-routes.ts`, `modules/core/billing/infrastructure/checkout-slot.ts`, `packages/contracts/src/billing.ts`             |
| 7   | Webhook: setup fee paid, session clean-up, the events list | `apps/api/src/billing-webhook.ts`, `modules/core/billing/infrastructure/accounts.ts`                                                      |
| 8   | Ops billing routes                                         | `apps/api/src/ops-billing-routes.ts`, `ops-routes.ts`, `packages/contracts/src/ops.ts`                                                    |
| 9   | Ops console screens                                        | `apps/ops/src/plans-and-prices.tsx`, `gst-settings.tsx`, `organisation-billing.tsx`, `amount-words.ts`                                    |
| 10  | ADR, runbook, architecture, roadmap and work split         | `docs/adr/0027-*`, `docs/runbooks/apply-staging-au.md`, `architecture.md`, `docs/ops-console.md`, `docs/roadmap.md`, `docs/work-split.md` |

**Migration wave:** one expand migration in task 1: two new tables, four nullable columns on `billing_accounts`, and the `operator_events` check changes. Nothing is dropped or narrowed. The deployed build ignores the new columns.

**Rollback:**

- Revert the merge. The new tables and columns stay, which is harmless.
- Stripe Prices made by the console stay in Stripe (Prices are never deleted). Their `ch_plan_key` metadata is ignored by the old build.
- **After the first Change price, do not roll back to a build without task 3.** The old build finds the plan only by lookup key, so a webhook for a client on an older Price returns `unknown_price` and clears `plan_lookup_key` (the plan itself stays, and the status route falls back to `currentPlan`). If a rollback is unavoidable, the runbook's step moves each lookup key back to the Price most clients are on, in the Stripe Dashboard, before the old build takes traffic.
- The GST settings rows are append-only, as today. Going back to inclusive is a new row, not a delete.

**No Terraform change**, so no probe. **Staging stays parked.** The Stripe test-mode checks are done and recorded in the spec. The spec's behaviour on the staging hostname is covered by the next milestone staging proof after merge (AGENTS.md §6), which the PR body names.

**Shared files with other lanes:** `identity/db/schema.ts` and `identity/infrastructure/operator.ts` (A4, A5), `ops-routes.ts` (A4, A5), `billing-webhook.ts` and `stripe-adapter.ts` (A5 task 8). Resolve per `docs/work-split.md` when merging `origin/main`.

## Task 1: Migration, manifests and operator actions

**Files:**

- `modules/core/billing/db/schema.ts`:
  - `platform.plan_prices` with the spec's columns and checks (`price_key` in `starter`, `growth`, `setup_fee`; `amount_minor` 1 to 10,000,000; `currency = 'AUD'`; `reason` in `tagged`, `created`, `changed`, `synced`), and an index on `(price_key, created_at desc, id desc)`;
  - `platform.stripe_products` (`price_key` primary key with the same check, `stripe_product_id`, `created_at`);
  - `billing_accounts.setup_fee_paid_at`, `checkout_session_id`, `checkout_session_expires_at`, nullable, with a check that the two checkout columns are both set or both null;
  - `billing_accounts.stripe_price_id`, nullable text, `internal`: the Price of the client's subscription as last applied. **This is a fourth column the spec's Data section does not list.** The spec's "how many subscriptions are still on an older Price, counted from `billing_accounts`" needs it, because today's row holds only the lookup key. It is an ID, not personal data.
- `modules/core/billing/module.manifest.ts`: `dataClasses` for every new table and column (`internal`), and `permissions` gains `ops.billing.view` and `ops.billing.edit`.
- `modules/core/identity/db/schema.ts`, `operator_events`, starting from the checks as A5 (and A4, if merged) left them:
  - seven new actions in `operator_events_action`: `price_tag`, `price_create`, `price_change`, `price_sync`, `tax_settings_change`, `tax_rate_apply`, `setup_fee_mark_paid`;
  - `operator_events_ticket`: a ticket required for all seven;
  - the organisation target check: `target_organisation_id` set exactly for `tax_rate_apply` and `setup_fee_mark_paid` among the new actions (A5's existing rule for its own actions unchanged);
  - `role_key`, `target_user_id` and `target_community_id` stay null for all seven.
- `modules/core/identity/infrastructure/operator.ts` and `modules/core/identity/public/index.ts`: `recordPlatformOperatorEvent` (A5 task 3) accepts only A5's actions today. Its allowlist, the `OperatorAction` union and its target rules gain the seven actions above (organisation target required for the last two, refused for the other five).
- `packages/db/drizzle/00NN_<name>.sql`: generated with `pnpm exec drizzle-kit generate` from `packages/db`, then hand-edited as `0010` was: `REVOKE UPDATE, DELETE, TRUNCATE ON platform.plan_prices FROM platform;` and `REVOKE UPDATE, DELETE, TRUNCATE ON platform.stripe_products FROM platform;`. The check changes are DROP and ADD, as in `0026`.

**Test first:**

- `modules/core/billing/db/schema.integration.test.ts` (the pattern at `:43-66`):
  - the platform role inserts and selects in both new tables; `update` and `delete` reject with `42501` (**setting 7**);
  - each check refuses a bad value: unknown key, amount 0 and 10,000,001, currency `USD`, unknown reason, one checkout column set without the other.
- `modules/core/billing/db/schema.test.ts` and `domain/manifest.test.ts`: the manifest classes match the schema.
- A migration test in `packages/db/test/` modelled on `staff-2fa-setup-code-migration.integration.test.ts`: applied on top of the previous migrations with existing `operator_events` rows, the new checks accept each new action with a ticket (and an organisation target for the last two), and refuse it without a ticket, with a user target, or (for `price_change`) with an organisation target. A5's `community_create` row still needs its ticket.
- `operator.integration.test.ts`: `recordPlatformOperatorEvent` writes each of the seven new actions with its ticket and targets; an organisation target on `price_change`, or none on `tax_rate_apply`, is refused before any write; a support action is still refused.

**Must not break:** existing `billing_accounts` rows (all new columns null), the `billing_settings` revoke, A5's operator actions.

## Task 2: Stripe port and adapter

**Files:** `modules/core/billing/domain/port.ts`, `modules/core/billing/public/index.ts`, `apps/api/src/billing/stripe-adapter.ts` and its test, and every `StripeBilling` double: `createFakePort` (`billing-webhook.test.ts:93`), `fakePort` (`billing-flow.integration.test.ts:113`), the `Pick` literals in `apply.integration.test.ts`, and any A5 added.

**Port changes:**

- `StripeSubscription` gains `priceId` and `planKeyTag` (`metadata.ch_plan_key` of `items.data[0].price`, or null).
- `StripePrice` gains `productId`, `currency`, `planKeyTag`, `unitAmount` (nullable), `recurring` (boolean) and `taxBehavior`.
- New methods:
  - no new list method: the existing `findPriceByLookupKey` (`stripe-adapter.ts:327`, already `active: true, limit: 1`) returns the wider `StripePrice`. Below, "the active Price" means its answer;
  - `createPlatformPrice({productId, amountMinor, recurring, taxBehavior, lookupKey, planKeyTag, idempotencyKey})`: AUD, `recurring: {interval: "month"}` when recurring, `lookup_key`, `transfer_lookup_key: true`, `metadata.ch_plan_key`;
  - `updatePriceMetadata(priceId, {planKeyTag}, idempotencyKey)`;
  - `createPlatformProduct({priceKey, name, idempotencyKey})`;
  - `checkoutSessionLineItems(sessionId)`: each line's Price ID and `planKeyTag`;
  - `expireCheckoutSession(sessionId)`: `{expired: true}`, or `{expired: false}` when Stripe answers `invalid_request_error` (the test-mode result: no error code, only a message);
  - `checkoutSessionStatus(sessionId)`: `open`, `complete` or `expired`.
- `createCheckoutSession` gains `extraLineItems?: {priceId, taxRateId}[]` (each sent with `tax_rates: [taxRateId]` on the line) and `expiresAt: Date`.
- `StripeClient` (the narrow SDK type, `:33-95`) gains exactly the SDK calls these need: `prices.update`, `checkout.sessions.expire`, `checkout.sessions.retrieve`, `checkout.sessions.listLineItems`.
- `rejectingStripeBilling` implements each new method by throwing `BillingUnavailable("BILLING_KEY_UNAVAILABLE")`.

**Key mode (setting 8):** every new method goes through `runStripeCall`, which reads the key through `billingSecret` and its existing `BILLING_KEY_MODE_MISMATCH` check (`apps/api/src/billing/secret.ts`). No new method takes a client another way.

**Test first** (`stripe-adapter.test.ts`, with `createFakeStripeClient`):

- each new method sends exactly the documented parameters and idempotency key, and maps the answer;
- `createPlatformPrice` sends `transfer_lookup_key: true` and the metadata tag; a one-time Price sends no `recurring`;
- `createCheckoutSession` with an extra line sends `tax_rates` on that line and `expires_at` as Unix seconds; without one it sends today's single line (existing tests unchanged);
- `retrieveSubscription` maps `priceId` and `planKeyTag`;
- `expireCheckoutSession` maps an `invalid_request_error` to `{expired: false}` and any other error to `BillingUnavailable`;
- **setting 8:** with the environment `staging` and a live key from the secret reader, each new write method rejects with `BILLING_KEY_MODE_MISMATCH` and the fake client records no call.

**Must not break:** today's adapter tests; `index.test.ts:84,508`; the typecheck of every double.

## Task 3: Plan lookup by metadata

**Files:** `modules/core/billing/infrastructure/apply.ts`, `apply.integration.test.ts`, `apps/api/src/billing-webhook.test.ts` (one case), `apps/api/src/billing-routes.test.ts` (one status case).

**Change:**

- Inside the transaction, the plan is resolved before the update:
  1. if `sub.planKeyTag` is `starter` or `growth` and `platform.plans` has that key, that plan;
  2. else if `sub.lookupKey` matches `plans.stripe_lookup_key`, that plan (today's path);
  3. else unresolved. A `setup_fee` tag never resolves a plan.
- `plan_lookup_key` is written from the resolved plan's `plans.stripe_lookup_key`. When unresolved, the update leaves `plan_lookup_key` unchanged (today it writes null).
- `stripe_price_id` (task 1) is written from `sub.priceId` on every apply.
- After commit, an unresolved `self_serve` account returns `unknown_price` with the plan unchanged, as today.

**Test first:**

- a subscription on an old Price that has the tag `growth` and no lookup key (the key moved) keeps plan `growth` and `plan_lookup_key = 'growth_monthly'`;
- a Price with neither tag nor key: `unknown_price`, plan and `plan_lookup_key` unchanged;
- a tag naming an unknown plan, or `setup_fee`, falls through to the lookup key;
- the existing `unknown_price` case (`:396-416`) is updated: `plan_lookup_key` is now kept, not cleared.

**Must not break:** the lock test (`:162`), trial, quantity and settings-missing cases.

## Task 4: Price history store and the shared GST functions

**Files:**

- `modules/core/billing/infrastructure/plan-prices.ts` (new): `appendPlanPrice(tx, row)`, `latestPlanPrice(tx, key)`, `planPriceHistory(sql, key, limit)`, `subscriptionsOnOlderPrice(sql, key)` (counts `self_serve` accounts whose `stripe_price_id` is set and differs from the latest row's Price, among those whose `plan_lookup_key` is that plan's key; for `setup_fee` it is always 0).
- `modules/core/billing/infrastructure/stripe-products.ts` (new): `productFor(tx, key)`, `recordProduct(tx, key, productId)` (insert only; a conflicting insert returns the existing row).
- `modules/core/billing/infrastructure/tax-settings.ts` (new): the bodies of `billing-admin`'s `settings` (`:141-225`) and `apply-tax-rate` (`:256-292`) moved into `changeTaxSettings(deps, {gstRateBps, pricesIncludeGst, trialDays?, graceDays?, note})` and `applyCurrentTaxRate(deps, {organisationId})`. When `trialDays` or `graceDays` is not given (the console never gives them), they are carried over from `currentSettings`; no current row refuses with `BILLING_SETTINGS_MISSING`. The CLI keeps passing both. Same validation, same idempotency keys (`taxrate:<row id>`, `taxmove:<subscription>:<settings id>`), same order (TaxRate before the row).
- `apps/api/src/billing-admin.ts`: `seed-test-catalogue` adds `metadata.ch_plan_key` to the Prices it creates (a one-line change, with its test); `settings` and `apply-tax-rate` call the new functions; `apply-tax-rate` still takes a slug and resolves it first. Output strings unchanged.
- `modules/core/billing/public/index.ts`: exports.

**Test first:**

- `plan-prices.integration.test.ts`: append and read back; newest by `created_at desc, id desc`; the older-Price count with three accounts on two Prices.
- `tax-settings.integration.test.ts`: the cases `billing-admin.test.ts` has for `settings` and `apply-tax-rate`, now against the functions; a change without trial and grace days keeps the current row's values; no current row refuses.
- `billing-admin.test.ts` passes unchanged (output strings).

**Must not break:** the `billing-admin` CLI's behaviour and its tests. This task moves code without changing it; the PR says so (AGENTS.md §3 allows it here because the console needs the same functions, and nothing else changes).

## Task 5: Price operations

**Files:** `modules/core/billing/infrastructure/price-operations.ts` (new) and `price-operations.integration.test.ts`.

Functions, each taking the platform SQL handle, the Stripe port, the operator ID and `now`. The route (task 8) writes the operator event before calling them. **Every writing function** (tag, create, change, record) takes the per-key `pg_try_advisory_xact_lock` first and answers `price_busy` if it is held; tagging takes the keys one at a time. The transaction stays open across at most two Stripe calls (about 25 seconds each at worst). This assumes no `idle_in_transaction_session_timeout` or `statement_timeout` shorter than a minute on the platform role; the implementer checks `infra/` and `packages/db/sql/` and reports what is set.

- `tagCurrentPrices()`: for each key, the active Price (`findPriceByLookupKey`); skip one that already has the tag; `updatePriceMetadata` with key `tag:<price id>`; record the Product in `stripe_products` if missing; append a `tagged` history row if the newest row does not already name that Price. Running it twice changes nothing.
- `createPrice({priceKey, amountMinor})`: refused unless Stripe has no active Price for the key **and** there is no history row. Creates the Product if missing (`product:<key>`), then the Price as `changePrice` step 4 with key `price:<key>:none:<amount>`, then a `created` row.
- `changePrice({priceKey, amountMinor, expectedCurrentPriceId})`:
  1. Validate: integer, 1 to 10,000,000, not equal to the latest amount (`same_amount`).
  2. Open a platform transaction and run `select pg_try_advisory_xact_lock(hashtextextended('price:' || $1, 0))`. False answers `price_busy` at once.
  3. Under the lock: the latest row must name `expectedCurrentPriceId` (`price_changed`); the active Price (`findPriceByLookupKey`) must be that same Price (`stripe_ahead`).
  4. `createPlatformPrice` with the Product from `stripe_products`, `taxBehavior` from `currentSettings` exactly as `billing-admin.ts:408`, the plan's lookup key (`setup_fee` for the fee), `recurring` false for the fee, and the key `price:<key>:<previous price id>:<amount>`.
  5. Append the `changed` row in the same transaction; commit.
  6. A Stripe refusal (an API error with a status) rolls back and answers `stripe_failed` ("Stripe did not accept the change. Nothing was changed."). A timeout or network error rolls back and answers `stripe_unknown` ("Stripe did not answer. Run Sync to check."), because Stripe may have created the Price. A database failure after Stripe succeeded answers `recorded_in_stripe_only`.
- `previewSync()`: per key, the active Price and its amount beside the latest row. `recordSync({priceKey, stripePriceId})`: re-reads Stripe, refuses if the active Price is no longer the one shown (`price_changed`), tags it if untagged, appends a `synced` row.

**Test first (setting 4)**, with a fake port that counts calls:

- **busy:** a holder transaction on another connection takes the same advisory lock; `changePrice` answers `price_busy` within one second, and an observer connection never sees it waiting (`pg_stat_activity` with `wait_event_type = 'Lock'`, the poll at `operator.integration.test.ts:2490-2580`); the fake port records no create;
- **stale:** `expectedCurrentPriceId` of an older row answers `price_changed`, no create;
- **Stripe ahead:** the fake's active Price differs from the latest row: `stripe_ahead`, no create;
- **idempotency keys:** the fake port records the exact keys: `price:<key>:<previous price id>:<amount>`, `price:<key>:none:<amount>`, `product:<key>`, `tag:<price id>`. The key is defence in depth for a timeout after Stripe created the Price; the history and Stripe checks are what stop a second change from the console;
- **database failure after Stripe:** the append is made to fail (a hook, as `apply.ts`'s `afterLock`); the answer is `recorded_in_stripe_only`, no row; the next change answers `stripe_ahead`; `recordSync` records it and the change then succeeds;
- tag twice: one metadata update per Price, one row per key; create refused when a Price exists; `same_amount`; amount bounds;
- tag, create and record each answer `price_busy` while the key's lock is held;
- tagging refuses a Price whose `unitAmount` is null or whose `currency` is not `aud`, answering `unsupported_price` with no row, so the `plan_prices` checks never fail mid-way.

**Must-fail changes for setting 4** (run once, see the test fail, restore): `pg_advisory_xact_lock` (waiting) instead of `pg_try_…`; remove the `expectedCurrentPriceId` check; remove the Stripe check; a random idempotency key.

## Task 6: Checkout: setup fee line and one open session

**Files:** `apps/api/src/billing-routes.ts`, `modules/core/billing/infrastructure/checkout-slot.ts` (new), `packages/contracts/src/billing.ts` (the `checkout_open` and `checkout_busy` answers), `billing-routes.test.ts`, `billing-flow.integration.test.ts`, and on the admin side `apps/admin/src/general-settings.tsx` (`:149-160`) and its test.

**Admin:** a `409` whose body is `{"error":"checkout_open"}` shows "Your sign-up has just finished. Reload the page."; `{"error":"checkout_busy"}` shows "A sign-up is already in progress. Wait a minute and try again." Neither offers the Customer Portal or Contact support. An empty `409` keeps today's handling.

**Change in `handleCheckout`.** All reads come first; the claim is the last step before Stripe; everything after the claim is in `try/finally`.

1. **Reads** (after today's checks): the plan Price as today; then, unless `setup_fee_paid_at` is set, the active Price for `setup_fee`. No fee Price, or one whose `planKeyTag` is not `setup_fee`, answers `503` with `BILLING_UNKNOWN_PRICE` logged (an untagged fee Price would be charged but never recorded as paid).
2. **Claim**, one clock, the database's: `claimCheckoutSlot(sql, orgId, requestId)` runs `update billing_accounts set checkout_session_id = 'pending:' || $2, checkout_session_expires_at = now() + interval '2 minutes' where organisation_id = $1 and (checkout_session_expires_at is null or checkout_session_expires_at < now()) returning now() + interval '35 minutes' as session_expires_at`. A `pending:` claim lives 2 minutes, so a crash locks nobody out for long.
3. **No row:** read the held ID.
   - A real session ID: `expireCheckoutSession`. `{expired: true}`: clear the slot where the ID still matches, then claim again (once). `{expired: false}`: `checkoutSessionStatus`; `expired` clears and claims again (once); `complete` answers `409 {"error":"checkout_open"}`; `open` (Stripe refused the expiry but the session is still open) answers `409 {"error":"checkout_busy"}`.
   - A `pending:` ID (another request is creating one), or the second claim fails: `409 {"error":"checkout_busy"}`.
4. **Create:** `createCheckoutSession` with the fee in `extraLineItems` (with the current TaxRate) and `expiresAt` from the claim's answer. Success: `update ... set checkout_session_id = <session id>, checkout_session_expires_at = <that expiry> where checkout_session_id = 'pending:' || <request id>`.
5. **`finally`:** if the session ID was not stored, clear both columns where the ID is still `'pending:' || <request id>`. This covers a Stripe failure and any throw after the claim.
6. **Orphan guard:** if Stripe created a session but storing its ID failed or matched no row (the 2-minute claim was taken over by another request), the route calls `expireCheckoutSession` on that new session (best effort, logged with an error code) before answering `409 {"error":"checkout_busy"}`, so two payable sessions never exist for one organisation.

Today's empty `409` (`:210`) for an existing subscription is unchanged and comes first.

**Test first (setting 6, Checkout half):**

- fee unpaid: two line items, the fee with `tax_rates`; fee paid: one line item;
- two concurrent requests (a barrier in the fake `createCheckoutSession`): one session created, the other `409 {"error":"checkout_busy"}`;
- an open session from an earlier request: it is expired, then a new one is created; expire refused and status `complete`: `409 checkout_open`, no new session;
- a create failure clears the slot, and the next request succeeds; a throw between the claim and the create (a fake that throws in `extraLineItems` preparation, or a failing slot update) also clears it;
- a `pending:` claim older than 2 minutes is taken over by the next request; when the stalled request then finishes creating its session, its store matches no row and it expires its own session (the fake records the expire call);
- a failing store after a successful create expires the new session;
- `expires_at` sent to Stripe equals the stored expiry, both from the database clock;
- an untagged fee Price answers `503`, no session;
- the existing-subscription case still answers an empty `409`;
- admin: a `checkout_open` or `checkout_busy` `409` shows its message and calls neither `setOfferPortal` nor `setContactSupport`; an empty `409` with state `none` still offers the Portal.

**Must-fail changes:** remove the `where ... is null or < now()` condition from the claim; drop `tax_rates` from the fee line; skip the `setup_fee_paid_at` gate; remove the `finally` release; remove the orphan expiry (the taken-over case fails).

## Task 7: Webhook: setup fee paid, session clean-up, the events list

**Files:** `apps/api/src/billing-webhook.ts`, `modules/core/billing/infrastructure/accounts.ts`, `billing-webhook.test.ts`.

**Change:**

- `export const STRIPE_WEBHOOK_EVENTS` lists exactly the handled types: today's six plus `checkout.session.expired` and `checkout.session.async_payment_succeeded`. The dispatch checks membership first; anything else is `ignored`, as today.
- A5 task 8 calls `reconcileCollection` after `completed` links a subscription. That call moves into the `completed` handler unchanged, and A5's reconcile cases stay in the test file.
- `checkout.session.completed`: after today's branches, and only when `client_reference_id` is a UUID, the account is `self_serve`, and the branch did not end in `BILLING_ORGANISATION_MISMATCH`:
  - clear `checkout_session_id` and `checkout_session_expires_at` where the ID matches the event's session;
  - if `payment_status` is `paid`: `checkoutSessionLineItems`; if a line's `planKeyTag` is `setup_fee`, `markSetupFeePaid(sql, orgId, now)` (`update ... set setup_fee_paid_at = now where organisation_id = $1 and setup_fee_paid_at is null`).
  - The `invoiced`, `missing` and `duplicate` branches set nothing (unchanged).
- `checkout.session.async_payment_succeeded`: the same fee step, by `client_reference_id`, without linking.
- `checkout.session.expired`: clear the slot where the ID matches; outcome `processed`.

**Test first:**

- **setting 9:** the dispatch is a table `handlers: Record<HandledEventType, Handler>` (a new union name; `StripeWebhookEvent` is already the event-object type at `port.ts:48`) keyed by `STRIPE_WEBHOOK_EVENTS`, so a type cannot be handled without being listed (typecheck) and a listed type without a handler fails to compile. A test asserts the table's keys equal the constant, and that a type outside it is `ignored` with no port or SQL call; a test per new type asserts its handler ran (the `expired` event clears the slot and records `processed`). The test does not read `docs/`.
- **setting 6, webhook half:** `completed` + `paid` + a fee line sets `setup_fee_paid_at`; replayed (a new event ID, same session) changes nothing; `unpaid` sets nothing; a session without a fee line sets nothing; `async_payment_succeeded` sets it; `invoiced` sets nothing; a mismatched session ID does not clear another session's slot; an organisation mismatch sets no fee; a line-item call that fails leaves the event `received` (500), and the retried event then sets the fee.

**Must-fail changes:** drop `and setup_fee_paid_at is null`; set the fee on `unpaid`; remove `checkout.session.expired` from the constant (the keys test and the `expired` case fail).

## Task 8: Ops billing routes

**Files:** `apps/api/src/ops-billing-routes.ts` (new), its unit test and integration test, `apps/api/src/ops-routes.ts` (permission map, registration), `apps/api/src/index.ts` (the ops dependencies gain the platform `Sql` handle and the Stripe port; A5's plan does not state that it adds them, so this task adds whichever is missing after the merge, with an `index.test.ts` case), `packages/contracts/src/ops.ts` and `ops.test.ts`, `apps/api/src/ops-isolation.test.ts` (if it lists route modules).

**Permission map** (`DEFAULT_OPS_PERMISSIONS`): `platform_admin` gains `ops.billing.view` and `ops.billing.edit`; `platform_support` gains `ops.billing.view`.

**Routes:** the spec's Contracts table, all `POST`, `surface: "ops"`, `billing: "exempt"`, `no-store`. Reads use `requireOperator` with `ops.billing.view`. Every write uses A5's guard with `ops.billing.edit` in the ADR 0023 order: Origin, session and permission, body (strict Zod, `ticketReference` with the existing pattern), `verifyAssertionAndRecheck`, then `recordPlatformOperatorEvent` with the action (and `targetOrganisationId` for `tax_rate_apply` and `setup_fee_mark_paid`), then the task 4 or task 5 function. The event failing answers `503` and nothing else runs.

**Contracts:** `amountMinor` is `z.number().int().min(1).max(10_000_000)`; `gstRateBps` is `z.number().int().min(0).max(5000)`; `priceKey` is the enum; `organisationId` a UUID. Error answers are `{error}` with the spec's codes: `price_busy`, `price_changed`, `stripe_ahead`, `same_amount`, `recorded_in_stripe_only` (500), `stripe_failed` (502), `stripe_unknown` (504), `not_tagged`, `price_exists`, `unsupported_price`, `already_paid`.

**List and sync:**

- `prices/list` reads the database only, so it loads when Stripe is down: per key, the latest row or none. For a key with no row the UI offers **Tag current Prices** and **Create a price**; `createPrice` checks Stripe itself and answers `price_exists` if an active Price already holds the key (tag it instead).
- `prices/sync` (preview) needs `ops.billing.edit` but no passkey, no ticket and no event: it reads only. `prices/sync/record` is a write: passkey, ticket and a `price_sync` event.
- `not_tagged` is answered by `changePrice` when the key has no history row.

**Answers carry no personal data:** organisation IDs, Price IDs, amounts and dates only. `organisations/get` returns the state, mode, plan key, quantity, the client's `stripePriceId` and its amount from the `plan_prices` row with that Price (or `null`, shown as "Not recorded"; no Stripe call on a view), whether the TaxRate is current, and `setupFeePaidAt`. The older-Price count shows accounts with a null `stripe_price_id` separately as "not yet known" until their next webhook.

**Test first:**

- **setting 1:** for each write route, `platform_support` and `platform_security` get `403`; `platform_admin` passes; for each read route, `platform_support` passes and `platform_security` gets `403`;
- **setting 2:** no assertion answers `403 {"error":"fresh_required"}`; a missing or malformed ticket answers `400`; the role removed between the assertion and the re-read answers `403`; a cross-origin request answers `403`; in each, the fake port records no call and no operator event is written;
- **setting 3:** `amountMinor` of `0`, `10000001`, `150.5` and `"200"` answer `400`;
- the event is written before the change: a Stripe failure leaves exactly one `price_change` event;
- `organisations/get` for an unknown ID answers `404`; the answer's keys are exactly the listed ones.

**Must-fail changes:** give `ops.billing.edit` to `platform_support`; skip `verifyAssertionAndRecheck`; make `ticketReference` optional; `z.number()` without `.int()`.

## Task 9: Ops console screens

**Files:** `apps/ops/src/plans-and-prices.tsx`, `gst-settings.tsx`, `organisation-billing.tsx` (a panel on A5's `organisation.tsx`), `amount-words.ts`, `messages.ts`, `shell.tsx` (route `/billing/prices` and nav), `auth-state.tsx` (`canViewBilling`, `canEditBilling` from the roles in `/v1/ops/me`, the same way A5 shows its controls), and a test file for each.

- **Plans and prices:** the table (amount as "AUD 200.00 a month, plus GST" or "AUD 1,500.00 once, plus GST", lookup key, since when, the older-Price count); the not-tagged banner with **Change price** disabled; **Tag current Prices**, **Create a price**, **Change price**, **Sync from Stripe** and **Record**, each with a ticket field and the passkey step copied from `setup-code.tsx`.
- **Change price confirmation:** repeats the amount in words from `amount-words.ts` ("two hundred and twenty dollars and fifty cents") before the passkey step. The form converts dollars and cents to integer cents and refuses a third decimal place before sending.
- **GST settings:** current rate and inclusive or exclusive; **Change** with the rate in percent shown and basis points sent.
- **Organisation billing panel:** the fields from `organisations/get`, **Apply current GST settings**, **Mark setup fee paid** (hidden once paid).
- Error codes map to the spec's messages in `messages.ts`.
- Edit controls are hidden for `platform_support`; the API refuses them regardless.

**Test first:** each screen renders loading, empty ("Not set in the console. Tag current Prices."), error (the ops error banner) and data; each write sends the exact body; `amount-words.ts` unit cases (0.01, 1, 200, 220.5, 1,500, 100,000); axe passes on each screen and open dialog, as `setup-code.test.tsx:588-609`; `platform_support` sees no edit control.

**Must not break:** `no-console.test.ts`, `no-injected-style.test.tsx`, `build.test.ts`, `shell.test.tsx`.

## Task 10: ADR, runbook, architecture, roadmap and work split

**Files:**

- `docs/adr/0027-plan-prices-and-setup-fee.md` (renumber if taken): Q1 (Stripe is the source of what is charged; local append-only history; metadata lookup), Q2 (GST exclusive, amends ADR 0014 B3), Q3 (the wider key), Q5 to Q9; consequences, including the rollback rule; alternatives from the spec. ADR 0014 gains an "Amended by" line.
- `docs/runbooks/apply-staging-au.md`:
  - **Key rights:** Prices write and Products write in production (Q3), owner-run;
  - **Webhook endpoint:** "exactly these six event types" becomes the list in `STRIPE_WEBHOOK_EVENTS` (eight), with the step to compare the Dashboard list after each apply;
  - **First tagging:** list active Prices per product in the Dashboard and tag by hand any untagged Price whose lookup key has already moved; then **Tag current Prices** in the console;
  - **First exclusive settings row:** confirm in production that no live subscription exists, then change GST in the console, then **Apply current GST settings** per organisation;
  - **Rollback:** the rollback rule in this plan's header.
- The PR body names the owner steps before the first sign-up with a setup fee: subscribe the endpoint to the two new events, widen the production key, tag the Prices.
- `architecture.md` §10.2 and §14: amounts are set in the ops console and recorded locally; plan lookup by metadata; the setup fee in Checkout.
- `docs/ops-console.md` area 3: what shipped, and A6b remaining.
- `docs/roadmap.md`: the row "Plan prices and setup fee in the ops console" marked done (A6a), the snapshot updated, A6b named as next for this row.
- `docs/work-split.md`: row A6 split into A6a (done) and A6b `ops-special-pricing` (lane A, not started).

- `docs/specs/2026-12-06-ops-plan-prices.md`: the Data section gains `billing_accounts.stripe_price_id`, and the tenant contracts gain `409 {"error":"checkout_busy"}` (the plan's two additions), marked "added at plan approval, 2026-12-06". The PR body says the spec changed.

**Test first:** none (docs only). `pnpm gate` (Prettier) passes.

## Security-relevant settings: where each is pinned

| Spec setting                                                            | Test (task)                                                                       | Must-fail change                                                                                        |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1. Only `platform_admin` writes                                         | role cases (8)                                                                    | give `ops.billing.edit` to `platform_support`                                                           |
| 2. Ops write order, passkey, ticket                                     | assertion, ticket, re-read and origin cases (8)                                   | skip `verifyAssertionAndRecheck`; ticket optional                                                       |
| 3. Integer amounts in range                                             | contract cases (8); validation (5)                                                | `z.number()` without `.int()`; raise the maximum                                                        |
| 4. Lock without waiting, CAS, Stripe check, deterministic key           | busy (change, tag, create, record), stale, ahead, exact-key, DB-failure cases (5) | waiting lock; drop CAS; drop Stripe check; random key (the exact-key test fails)                        |
| 5. Plan kept from the tag after the key moves                           | moved-key and neither cases (3)                                                   | drop the tag branch; write `sub.lookupKey` to `plan_lookup_key`                                         |
| 6. Setup fee gated, taxed, set once from a paid event; one open session | Checkout and admin cases (6); webhook cases (7)                                   | drop the claim condition; drop `tax_rates`; drop the `finally` release; drop `is null`; set on `unpaid` |
| 7. `plan_prices` append-only                                            | `42501` cases (1)                                                                 | remove the `REVOKE`                                                                                     |
| 8. Key mode on new writes                                               | mismatch case (2)                                                                 | call the SDK client directly in `createPlatformPrice`                                                   |
| 9. One events list                                                      | handler-table keys and per-type cases (7)                                         | remove `checkout.session.expired` from the constant                                                     |

The implementer runs each change once, sees the named test fail, restores the source and reports it. The weakened tree is never committed.

## Laravel parity

None (spec).
