# Spec: Plan prices, the setup fee and GST in the ops console

Slug: ops-plan-prices
Status: approved (2026-12-06, Abdus Salam)
Architecture refs: §10.2 (pricing), §14 (payments), §11.4 (operators); ADR 0014 (B3, B5, B7); `docs/specs/2026-10-17-stripe-billing.md` (its decisions D1, D2, D4, D6, D12, D15); owner decisions 2026-11-04 (6, 13) and 2026-12-06 (price changes and special pricing)
Work split: lane A, row A6, first half (A6a). Sensitive: money. The owner's assistant runs the second review when the PR opens.

The owner questions below are numbered Q1 to Q9, so they do not collide with the stripe-billing spec's D1 to D15.

## Why this is half of row A6

Row A6 covers list prices, the setup fee, price changes and special pricing. It spans billing, identity (operator events), the API, the ops console and the tenant Checkout path, which is more than AGENTS.md §3 allows in one chunk. It also splits cleanly:

- **A6a, this chunk:** list prices, the setup fee in Checkout, GST settings, Sync, and the plan lookup that every later price change depends on. Self-serve sign-up needs this on day one.
- **A6b, `ops-special-pricing`, a later spec:** special pricing per client, pending special prices, notices and moving existing clients to a new price. Its owner questions are listed at the end, so the owner can answer them now.

The split is by risk and module, not by size. `docs/work-split.md` gains A6b in this chunk's last task.

## Owner questions

My recommendation is first. Q1 to Q3 change written decisions, so ADR 0030 records them.

**Decided by the project owner (2026-12-06): Q1 to Q9 as recommended.** S1 to S11 (A6b) stay open until A6b starts.

| #   | Question                                                                                                                                                                                                | Recommendation                                                                                                                                                                                                                                                                 | Alternative                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Q1  | **Where amounts live.** ADR 0014 B7 says code and the database never hold amounts. Owner decision 6 and architecture §10.2 say amounts are stored as integer minor units and edited in the ops console. | **Stripe stays the source of what is charged. The database keeps an append-only history** of the prices the console set, so the console can show and audit them. ADR 0030 amends B7.                                                                                           | Keep B7: the console reads amounts from Stripe each time and stores nothing.                                       |
| Q2  | **GST.** The seeded settings row and the staging proof are GST-inclusive. Owner decision 13 says exclusive, with tax on top.                                                                            | **Exclusive, as decided.** After merge, the operator appends an exclusive settings row from the console. That makes a new exclusive Stripe TaxRate. Each existing subscription moves to it with the per-client "Apply current GST settings" button (today's `apply-tax-rate`). | Keep inclusive, and change decision 13.                                                                            |
| Q3  | **Wider Stripe rights in production.** The production restricted key has Prices and Products read only, and no Coupons (`apply-staging-au.md:1662-1663`).                                               | **Grant Prices write and Products write** (create, and update metadata). A6b will need Coupons write too. The key stays restricted, and every call still comes from the regional service. The project owner changes the key.                                                   | Keep the key narrow, and have operators make each Price by hand in the Stripe Dashboard, then record it with Sync. |
| Q4  | Plan names. The database has `starter` and `growth`.                                                                                                                                                    | **`starter` is the AUD 200 plan and `growth` the AUD 500 plan.**                                                                                                                                                                                                               | Rename the keys. That touches entitlements, billing, the admin and staging data.                                   |
| Q5  | Is the setup fee charged once per organisation, or again when a community is added later?                                                                                                               | **Once per organisation**, at first sign-up. Adding communities changes only the subscription quantity, as today.                                                                                                                                                              | Per community.                                                                                                     |
| Q6  | Is the setup fee charged again when a client re-subscribes after cancelling?                                                                                                                            | **No.** Once paid, never charged again for that organisation.                                                                                                                                                                                                                  | Charge again after a gap, for example 12 months.                                                                   |
| Q7  | The setup fee during a free trial. Stripe does not apply a trial to one-time items.                                                                                                                     | **Charged at sign-up, even during the Starter trial.** The client terms say so (out-of-band). To be confirmed in Stripe test mode on staging.                                                                                                                                  | Charge it when the trial ends, with a one-off invoice item from the regional service.                              |
| Q8  | Organisations moved from `invoiced` to `self_serve` after being invoiced the fee by hand.                                                                                                               | **The operator marks the fee as paid** on the organisation's billing page before the switch, with a ticket. Checkout then never adds it.                                                                                                                                       | No special handling: the client is charged again and refunded by hand.                                             |
| Q9  | Superseded Prices that no subscription uses.                                                                                                                                                            | **Left active.** A6b moves clients off them. A Price is never deleted in Stripe.                                                                                                                                                                                               | Archive each one once no subscription uses it.                                                                     |

## Problem

- The AUD 200 and AUD 500 plans and the AUD 1,500 setup fee exist only in owner decisions. Staging has placeholder Prices of AUD 10 and AUD 20. **Nothing charges the setup fee.**
- To change a price today, someone creates a Price in the Stripe Dashboard and moves the lookup key by hand. Nothing records who did it or why.
- **The plan lookup breaks on the first price change.** The webhook finds a client's plan only from the Price's lookup key (`stripe-adapter.ts:305`, `apply.ts:85` and `apply.ts:110-112`). Moving the key to a new Price removes it from the old one, so every existing client's next webhook returns `unknown_price`, clears `plan_lookup_key`, and stops plan assignment.
- GST is stored as inclusive, against owner decision 13.

## Scope

In:

- **Plan lookup by metadata.**
  - Every Price the platform uses carries `metadata.ch_plan_key` (`starter`, `growth` or `setup_fee`).
  - The adapter returns it, and `applySubscription` finds the plan from the metadata first, then from the lookup key as today.
  - `plan_lookup_key` keeps the plan's own lookup key (`starter_monthly` or `growth_monthly`), taken from the plan row, not from the Price.
  - A one-off console action, "Tag current Prices", adds the metadata to the Prices that hold the lookup keys today. It runs before any price change.
- **Ops console "Plans and prices":**
  - the current list price of each plan and the setup fee, with history;
  - **Change price**;
  - GST settings;
  - **Sync from Stripe**, which also repairs history after a failed save.
- **Ops console, per organisation "Billing":**
  - state, mode, plan, quantity, the Price the client is on and its amount;
  - "Apply current GST settings";
  - "Setup fee paid", set by hand (Q8).
- **Checkout:**
  - adds the setup-fee line item with its own tax rate;
  - gates it on `setup_fee_paid_at`;
  - refuses a second open session.
- **Audit:** an operator event for every action (IDs only), plus the history rows.
- ADR 0030 (Q1 to Q3); a runbook section for the key rights, the first tagging and the first exclusive settings row.

Out:

- Special pricing, pending special prices, notices and moving clients (A6b).
- Add-on prices (stripe-billing spec D15).
- Annual billing, other currencies, Stripe Tax.
- Refunds and credit notes. These stay in the Stripe Dashboard.

## Behaviour

### Who can do what

| Action                                                                                            | Permission         | Roles                                |
| ------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------ |
| See prices, settings and an organisation's billing                                                | `ops.billing.view` | `platform_admin`, `platform_support` |
| Change a price or the GST settings, tag Prices, sync, apply GST settings, mark the setup fee paid | `ops.billing.edit` | `platform_admin`                     |

Every write runs the ops write order (ADR 0023 point 8): Origin, session and role, body, the operator's fresh passkey, then the role read again. Every write needs a ticket reference.

### Plans and prices page

- A table of `starter`, `growth` and `setup_fee`:
  - current amount, shown as "AUD 200.00 a month, plus GST" or "AUD 1,500.00 once, plus GST";
  - the lookup key;
  - when the price took effect;
  - how many subscriptions are still on an older Price, counted from `billing_accounts`.
- Before any Price is tagged: a banner "Prices are not tagged yet. Tag current Prices before changing a price." **Change price** is disabled.

**Create a price** (only for a key that no Stripe Price holds yet, for example `setup_fee` in production today):

- Shown instead of **Change price** when Stripe has no active Price for the lookup key and there is no history row for it.
- Creates the Product if `platform.stripe_products` has none for the key (idempotency key `product:<key>`), then the Price exactly as **Change price** step 5 does, with `expectedCurrentPriceId` null and the idempotency key `price:<key>:none:<amount>`.
- Appends a history row with reason `created`. The same refusals, lock and Stripe check as **Change price** apply.

**Tag current Prices:**

- For each lookup key, reads the active Price that holds it.
- Sets `metadata.ch_plan_key` on it, with an idempotency key `tag:<price id>`.
- Records it as the first history row, with reason `tagged`.
- A Price that already has the tag is skipped.
- Running it twice changes nothing.

**Change price:**

1. The operator enters the new amount in dollars and cents. The form sends integer cents and the Price ID the operator is looking at (`expectedCurrentPriceId`).
2. The confirmation repeats the amount in words ("two hundred and twenty dollars") before the passkey step.
3. **The API refuses:**
   - a fraction of a cent;
   - zero;
   - more than AUD 100,000;
   - the same amount as now.
4. The API writes the `price_change` operator event (ops write order, as in A5: the event is written before the change, so every attempt is audited even if a later step fails; the history row, or its absence, is the outcome).
5. **It takes the per-key lock without waiting.** `pg_try_advisory_xact_lock` on the price key. If another change holds it, the answer is `409 price_busy` ("Another change to this price is running. Try again in a minute."). The lock is held for at most one Stripe list and one Stripe create, each bounded by the client's 10-second timeout and one retry (`stripe-adapter.ts:100-101`). Nobody waits on it, so it cannot starve the platform pool (`max: 4`).
6. **Two checks under the lock:**
   - the newest history row still names `expectedCurrentPriceId`, otherwise `409 price_changed` ("Someone changed this price. Reload.");
   - Stripe agrees: `prices.list` for the lookup key returns the same active Price as the newest history row. Otherwise `409 stripe_ahead` ("Stripe has a price the console has not recorded. Run Sync first."). This stops a second change after a `recorded_in_stripe_only`, and a retry after Stripe's 24-hour idempotency window has passed.
7. **It creates the Stripe Price:**
   - AUD, with the plan's product from `platform.stripe_products`, monthly (or one-time for the setup fee);
   - `metadata.ch_plan_key` set;
   - `tax_behavior` derived from the current settings row exactly as `billing-admin` does today (`billing-admin.ts:408`);
   - the lookup key, with `transfer_lookup_key: true`;
   - the idempotency key `price:<key>:<previous price id>:<amount>`. Every other field of the request is fixed by the key and the settings row, so a retry within Stripe's idempotency window sends an identical body and returns the same Price, never a second one. If the GST settings changed in between, Stripe refuses the retry as a mismatch, and step 9 applies.
8. In the same locked transaction, it appends the history row (amount, new and previous Price IDs, the reason) and releases the lock.
9. **If Stripe fails,** nothing is stored: "Stripe did not accept the change. Nothing was changed."
10. **If Stripe succeeds but the database write fails,** the answer is `500 recorded_in_stripe_only`: "Stripe has the new price. Run Sync to record it." New sign-ups already pay the new price. Existing clients are unaffected. Further changes to that key answer `409 stripe_ahead` until Sync records it.

Existing subscriptions stay on their own Price. Their plan still resolves through the metadata tag, so nothing changes for them until A6b moves them.

**Sync from Stripe:**

- For each lookup key, reads the active Price that holds it.
- If that Price differs from the newest history row, it shows the difference ("Stripe shows AUD 210.00; the console last set AUD 200.00").
- A **Record** button appends a history row with reason `synced`. It also adds the metadata tag if the Price lacks it.

### GST settings

- Shows the current rate and inclusive or exclusive.
- **Change:** rate in basis points (0 to 5,000) and inclusive or exclusive.
  - The API appends a `billing_settings` row through the same code as `billing-admin settings`, carrying over the current trial and grace days.
  - It writes the note `ops console` in printable ASCII.
  - It creates the new Stripe TaxRate with the idempotency key `taxrate:<settings row id>`, as today.
- Existing subscriptions keep their rate until the operator presses **Apply current GST settings** on each organisation's billing page. That runs today's `apply-tax-rate` logic, with its existing idempotency key.

### An organisation's billing page

Reached from the organisation page (A5) or by organisation ID from the directory. It shows:

- the billing state and mode, using the banner's wording (`billing-banner.tsx`);
- the plan, the quantity, and the Price the client is on with its amount;
- whether the client's TaxRate is the current one;
- whether the setup fee is paid, and when.

**Mark setup fee paid** (Q8) sets `setup_fee_paid_at` with a ticket. It is refused if already set.

### Checkout (tenant)

`POST /v1/billing/checkout` changes in three ways:

- **Setup fee line item.** Added unless `billing_accounts.setup_fee_paid_at` is set. It is the Price behind lookup key `setup_fee`, quantity 1, with `tax_rates: [current TaxRate]` on the line itself, because `subscription_data.default_tax_rates` covers only the subscription's own items. To be confirmed in Stripe test mode.
- **Setting `setup_fee_paid_at`.** Only when the fee has actually been paid, and only from events that carry `client_reference_id` (the organisation ID), so it never depends on the account being linked to a subscription first:
  - `checkout.session.completed` with `payment_status` `paid`;
  - `checkout.session.async_payment_succeeded`, for a payment method that settles later (BECS direct debit).
  - In both, the handler reads the session's line items through a new adapter method `checkoutSessionLineItems(sessionId)` and sets the column only if a line's Price carries `metadata.ch_plan_key = setup_fee`.
  - The update is `where setup_fee_paid_at is null`, so a duplicate or replayed event changes nothing.
  - A `completed` event with `payment_status` `unpaid` sets nothing. If the later payment fails, nothing is set and the next sign-up charges the fee again.
  - The branches the completed handler already skips (`invoiced`, `missing`, `duplicate`) set nothing. Invoiced clients use **Mark setup fee paid** (Q8).
  - `invoice.paid` is not used for the fee.
- **One open session at a time, without locking the tenant out:**
  - The route claims the slot atomically before calling Stripe: `update billing_accounts set checkout_session_expires_at = <now + 35 minutes> where organisation_id = $1 and (checkout_session_expires_at is null or checkout_session_expires_at < now()) returning ...`. No row back means another request holds the slot.
  - **If a session is already open** (the tenant closed the tab, or pressed Back from Stripe), the route expires it with `checkout.sessions.expire`, then claims the slot and creates a new session. The key already has Checkout Sessions write (`apply-staging-au.md`, Stripe key rights), which covers expire. If Stripe refuses the expiry because the old session has just completed, the answer is `409` with body `{"error":"checkout_open"}` and the admin sees "Your sign-up has just finished. Reload the page."
  - **A concurrent claim** (two clicks within the same second) gets the same `409 checkout_open` body.
  - **If creating the session fails,** the route releases the slot (`checkout_session_id = null, checkout_session_expires_at = null` where the ID still matches its claim), so the tenant can try again at once.
  - Sessions are created with `expires_at` 35 minutes ahead (Stripe's minimum is 30 minutes; to be confirmed in test mode), and the stored expiry matches.
  - `checkout.session.completed` and `checkout.session.expired` both clear the record when the session ID matches.
  - Today's empty `409` for an existing subscription (`billing-routes.ts:210`) keeps its empty body, so the two answers are told apart by the body.

The tenant admin's General Settings is unchanged. It shows no amounts (stripe-billing spec R5); Stripe's Checkout page does.

### Empty, error and offline states

- **No history rows:** the plans table shows "Not set in the console. Tag current Prices."
- **Stripe unreachable:** Sync, tagging and Change price show the existing ops error banner. Views from the database still load.
- **A webhook for a Price with neither tag nor lookup key:** `unknown_price`, as today. The plan is unchanged, and `plan_lookup_key` is left as it was instead of being cleared.
- **An untagged Price whose lookup key has already moved** (possible on staging after manual Dashboard edits): "Tag current Prices" cannot see it, because it reads Prices by lookup key. Its subscriptions get `unknown_price` as above, with the plan unchanged. The runbook's tagging step lists active Prices per product and tags any such Price by hand before the first change.
- **`plan_lookup_key`** is always set from `plans.stripe_lookup_key` of the plan the Price resolves to, never from the Price. Its only reader is the status route (`billing-routes.ts:391`, `planByLookupKey`), which therefore reports the right plan for a subscription on a moved-key Price.

## Data

All in the `platform` schema (no `org_id`, no RLS, §6.3). Amounts are integer cents, AUD.

**New `platform.plan_prices`** (append-only; UPDATE, DELETE and TRUNCATE revoked from the platform role, as for `billing_settings`):

| Column                     | Type           | Class    | Notes                                           |
| -------------------------- | -------------- | -------- | ----------------------------------------------- |
| `id`                       | uuid           | internal |                                                 |
| `price_key`                | text           | internal | Check: `starter`, `growth`, `setup_fee`         |
| `amount_minor`             | integer        | internal | 1 to 10,000,000                                 |
| `currency`                 | text           | internal | Check: `AUD`                                    |
| `stripe_price_id`          | text           | internal |                                                 |
| `previous_stripe_price_id` | text, nullable | internal |                                                 |
| `reason`                   | text           | internal | Check: `tagged`, `created`, `changed`, `synced` |
| `operator_user_id`         | uuid           | internal | No FK (identity)                                |
| `created_at`               | timestamptz    | internal |                                                 |

`reason` is a fixed list, not free text, so no personal data can enter it. The ticket reference on the operator event is the record of why.

**Changed `platform.billing_accounts`** (nullable, all `internal`):

- `setup_fee_paid_at` timestamptz;
- `checkout_session_id` text;
- `checkout_session_expires_at` timestamptz;
- `stripe_price_id` text: the Price of the client's subscription as last applied, an ID, so the console can count subscriptions still on an older Price (added at plan approval, 2026-12-06).

**Changed `identity.operator_events`:**

- new actions `price_tag`, `price_create`, `price_change`, `price_sync`, `tax_settings_change`, `tax_rate_apply` and `setup_fee_mark_paid`;
- a ticket required for each;
- `target_organisation_id` set for the last two.

A5 adds the target column. If A5 has not merged, this chunk adds it, and whichever merges second rebases its check changes on the other's, per `docs/work-split.md`.

**Product IDs** for `starter`, `growth` and `setup_fee` are stored in a new `platform.stripe_products`, set by tagging or by **Create a price**. They are not found with `products.search`, which is eventually consistent.

| Column              | Type              | Class    | Notes                                   |
| ------------------- | ----------------- | -------- | --------------------------------------- |
| `price_key`         | text, primary key | internal | Check: `starter`, `growth`, `setup_fee` |
| `stripe_product_id` | text              | internal |                                         |
| `created_at`        | timestamptz       | internal |                                         |

Insert only; UPDATE and DELETE revoked from the platform role.

**Permissions:** `ops.billing.view` and `ops.billing.edit` are declared in `modules/core/billing/module.manifest.ts` and mapped to roles in `DEFAULT_OPS_PERMISSIONS` (`apps/api/src/ops-routes.ts:66`): view to `platform_admin` and `platform_support`, edit to `platform_admin`.

**Migration wave:** one expand migration: two new tables, three nullable columns and the identity check change. Nothing is dropped.

## Rules touched

- **Money:**
  - integer cents only;
  - a deterministic idempotency key on every Stripe write;
  - a per-key advisory lock with compare-and-swap on price changes;
  - Stripe calls only from the regional service;
  - webhooks unchanged, on the Sydney hostname.
- **Rule 1:** Stripe receives Price metadata (`ch_plan_key`), amounts and organisation IDs, as today. No person's data.
- **Rule 5:** IDs only in operator events and logs. There is no free text in the new tables.
- **Rule 8:** the key stays in Secrets Manager. Q3 widens its rights, not its exposure.
- **Security-relevant settings** (the plan pins each with a must-fail test):
  1. Only `platform_admin` can write; `platform_support` can only view.
  2. Every write runs the ops write order, with a fresh passkey and a ticket.
  3. Amounts are integers in range, and a fraction of a cent is refused.
  4. A price change takes the per-key lock without waiting, checks `expectedCurrentPriceId` and Stripe's current Price, and uses the deterministic idempotency key. Two concurrent changes give one success and one `409 price_busy` or `409 price_changed`. A replayed change returns the same Price. A change while Stripe is ahead of the history answers `409 stripe_ahead`.
  5. The webhook keeps the plan from the metadata tag after the lookup key moves, and the status route reports that plan. A Price with neither tag nor key leaves the plan and `plan_lookup_key` unchanged.
  6. The setup fee is added only when `setup_fee_paid_at` is null and carries its own tax rate. `setup_fee_paid_at` is set only by a paid session event naming the organisation, and only once. Two simultaneous Checkout requests create one session; a later request expires the open one first.
  7. `plan_prices` is append-only for the platform role.
  8. Price, product and TaxRate writes refuse to run when the environment is staging and the key is live, or the environment is production and the key is a test key (the existing seed guard, extended).
  9. The events the webhook handles are one exported constant, `STRIPE_WEBHOOK_EVENTS`. A test fails if the handler processes an event type missing from it, or if it names one the handler ignores. The runbook's endpoint step tells the project owner to set the endpoint's list from that constant and to compare the two in the Dashboard after each apply. The test does not read `docs/`, so docs-only pull requests stay docs-only (AGENTS.md §10).

## Contracts

All `POST`, JSON only, IDs in the body, `surface: "ops"`, `billing: "exempt"`, `no-store`:

| Route                                                                                                             | Permission         |
| ----------------------------------------------------------------------------------------------------------------- | ------------------ |
| `/v1/ops/billing/prices/list`                                                                                     | `ops.billing.view` |
| `/v1/ops/billing/prices/tag` (`{ticketReference, assertion}`)                                                     | `ops.billing.edit` |
| `/v1/ops/billing/prices/change` (`{priceKey, amountMinor, expectedCurrentPriceId, ticketReference, assertion}`)   | `ops.billing.edit` |
| `/v1/ops/billing/prices/create` (`{priceKey, amountMinor, ticketReference, assertion}`)                           | `ops.billing.edit` |
| `/v1/ops/billing/prices/sync`, `/prices/sync/record`                                                              | `ops.billing.edit` |
| `/v1/ops/billing/settings/get`, `/settings/change` (`{gstRateBps, pricesIncludeGst, ticketReference, assertion}`) | view / edit        |
| `/v1/ops/billing/organisations/get` (`{organisationId}`)                                                          | `ops.billing.view` |
| `/v1/ops/billing/organisations/apply-tax-rate`, `/setup-fee-paid`                                                 | `ops.billing.edit` |
| `/v1/ops/billing/options` (passkey options)                                                                       | `ops.billing.edit` |

**Tenant changes:**

- `POST /v1/billing/checkout` adds the answer `409` with body `{"error":"checkout_open"}`. Today's empty `409` is unchanged.
- It also adds `409` with body `{"error":"checkout_busy"}`, when another request holds the organisation's checkout slot (added at plan approval, 2026-12-06).
- The webhook consumes `checkout.session.expired` and `checkout.session.async_payment_succeeded` in addition to today's events. The runbook adds both to the endpoint's event list on staging and production.
- The Stripe adapter gains `checkoutSessionLineItems(sessionId)`, `expireCheckoutSession(sessionId)`, `listPricesByLookupKey(key)`, `updatePriceMetadata(priceId, metadata)` and `createProduct(...)`.

## Cost

No new AWS resource. Stripe fees are unchanged.

## Risks

| Risk                                                     | Mitigation                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing clients lose their plan when a lookup key moves | Metadata lookup first. Change price is disabled until Prices are tagged. A test moves the key and replays a webhook for an old subscription.                                                                                                        |
| Two Prices from one change                               | A deterministic idempotency key, a lock taken without waiting, compare-and-swap on the history, and a check that Stripe's current Price matches it (`stripe_ahead`).                                                                                |
| Stripe has a Price the history lacks                     | `recorded_in_stripe_only` tells the operator. Sync records it.                                                                                                                                                                                      |
| The setup fee is charged twice                           | `setup_fee_paid_at` set once from a paid session event, one open session claimed atomically (an older one is expired first), and "mark paid" for invoiced clients (Q8).                                                                             |
| A tenant is locked out of sign-up                        | No waiting on an open session: it is expired and replaced. A claim lasts as long as the session it may create (35 minutes). It is released at once only when no session can exist: a failure before Stripe is called, or a definite Stripe refusal. |
| An event the handler needs is not subscribed             | `STRIPE_WEBHOOK_EVENTS` is the single list; the runbook sets the endpoint from it.                                                                                                                                                                  |
| The setup fee is charged without GST                     | A tax rate on the line item, pinned by a test and confirmed in test mode.                                                                                                                                                                           |
| A typo in an amount                                      | The amount is repeated in words before the passkey step, with a maximum of AUD 100,000.                                                                                                                                                             |
| The wider key is misused                                 | It stays a restricted key in Secrets Manager, read only by the regional service. Stripe's logs record its use.                                                                                                                                      |
| The Customer Portal lets a client switch plans           | Plan switching is off in the Portal today (stripe-billing spec, Out-of-band). The runbook keeps it off.                                                                                                                                             |

## Laravel parity

None. Laravel has no SaaS billing: no Stripe, no plans, no setup fee and no discounts (`composer.json`). Its membership plans are parishioner memberships (row A12).

## Out-of-band

- **ADR 0030:** amends ADR 0014 B3 (GST exclusive), B7 (a local price history and metadata lookup), and records Q3's wider key.
- **Client terms**, checked by the project owner: prices exclude GST, and the setup fee is charged at sign-up even during a trial (Q7).
- **Stripe test-mode checks**, run by the project owner (or their assistant at their request) against Stripe test mode directly, before the plan is approved. **Staging stays parked** for these: they need only the test key and the Stripe API, not the regional service. Each is a yes or no:
  - a one-time line item with `tax_rates` in a subscription-mode Checkout with a trial is charged at once, with GST;
  - `transfer_lookup_key` moves the key and leaves the old Price's metadata intact;
  - a Price's `metadata` can be updated after creation;
  - Checkout accepts `expires_at` 35 minutes ahead, and refuses less than 30;
  - `checkout.sessions.expire` refuses a completed session with an error the route can tell apart.

  **Results (2026-12-06, the project owner's assistant, Stripe test mode, staging sandbox, probe objects tagged `ch_probe=a6a`):**
  - **Yes.** A subscription Checkout with a 14-day trial, an AUD 150 one-time line and a 10% exclusive tax rate on each line shows AUD 165 due now: the one-time line is AUD 150 plus AUD 15 GST, and the recurring line is 0 during the trial.
  - **Yes.** After `transfer_lookup_key`, the old Price has no lookup key and its metadata is unchanged.
  - **Yes.** Updating a Price's `metadata` after creation succeeds.
  - **Yes.** `expires_at` 36 minutes ahead is accepted. Under 30 minutes is refused: "must be at least 30 minutes from Checkout Session creation".
  - **Partly.** Expiring a session that is not open fails with `invalid_request_error` and **no error code**. Only the message names the status. So the route does not parse the error: after any expire failure it reads the session again and branches on its `status` (`complete`: the old session is kept and the claim released with `409 {"error":"checkout_open"}` until its webhook arrives; `expired`: carry on). A completed session was not tried, because completing one needs a card entered on Stripe's page; the read-again rule covers it.

- **Staging proof:** this chunk is covered by the next milestone staging proof after it merges (AGENTS.md §6), using the A1 harness's billing journey extended with a sign-up that carries the setup fee. The pull request body names that proof.
- **ADR number:** 0027 assumes A2 takes 0025 and A5 takes 0026. Whichever of the three merges later renumbers, as for migrations.
- **Before the first exclusive settings row:** confirm in the runbook that production has no live subscription.
- No new subprocessor.

## A6b (`ops-special-pricing`): owner questions to answer now

These shape the later spec. **The project owner left them open until A6b starts (2026-12-06).**

| #   | Question                                                                                               | Recommendation                                                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | Is a fixed amount off per community or per invoice? Stripe takes an amount-off coupon off the invoice. | **Per invoice**, stated as "AUD X off each month".                                                                                                                               |
| S2  | Is a custom monthly price per community (× the number of communities) or per organisation?             | **Per community**, like the list price.                                                                                                                                          |
| S3  | Is 100% off allowed, and for how long?                                                                 | **Allowed for at most 12 months.** Longer needs a project-owner ticket.                                                                                                          |
| S4  | Is the 30-day notice before moving a client a hard block or a warning?                                 | **A hard block.**                                                                                                                                                                |
| S5  | Does a coupon's "one month" start at sign-up (during a trial) or at the first paid invoice?            | **At the first paid invoice.** The coupon is applied when the trial ends.                                                                                                        |
| S6  | Is the setup fee refundable?                                                                           | **Refunds stay in the Stripe Dashboard**, at the owner's discretion, as today.                                                                                                   |
| S7  | Is the reason for special pricing free text?                                                           | **No.** A short fixed list (`partner`, `hardship`, `promotion`, `migration`, `other`) plus the ticket.                                                                           |
| S8  | Do discounts ever apply to the setup fee?                                                              | **No.** Coupons are limited to the plan Products (`applies_to`), so the setup fee is always charged in full.                                                                     |
| S9  | When clients are moved to a new price in bulk, which are skipped, and can a stopped run resume?        | **Skip** clients with a special price, on `invoiced`, or inside their 30-day notice. One idempotency key per organisation and target Price, so a rerun resumes where it stopped. |
| S10 | When does a special price agreed for a future date take effect, and can it be cancelled?               | **On a date the operator sets**, applied by a job on that day. It can be cancelled until then, with a ticket. Any `platform_admin` may set it; no second approver.               |
| S11 | How long can a coupon's name be, as the client sees it on invoices?                                    | **40 characters**, letters, numbers and spaces only, so no personal data fits.                                                                                                   |

## Amendments after approval

R1 (2026-12-09, second review H1 and M2): a checkout claim lives as long as the session it may create and is kept on an unknown Stripe outcome, so two fee-bearing sessions cannot both be payable. In that rare case an organisation waits up to 35 minutes to retry. The setup fee is also recorded from a paid session when the subscription link answers duplicate.

R2 (2026-12-09, independent check findings 3, 4, 6 and 7):

- Before Checkout takes over an expired slot that holds a real session, it reads that session from Stripe. A paid session answers `409 checkout_open`; a failed read answers `503` and claims nothing.
- Tag, Sync Record and Checkout refuse a Price whose interval does not fit its key: plan Prices are recurring, the setup-fee Price is one-time (`unsupported_price`, or `503` in Checkout).
- A change whose replayed Price does not hold the lookup key answers `stripe_ahead` and records nothing.
- A paid session whose `checkout.session.completed` event is never processed keeps the organisation on `checkout_open` past 35 minutes, until the event is resent from Stripe (runbook). Stripe retries it for up to three days.
- `POST /v1/ops/billing/prices/list` returns up to the last 10 history rows per key, newest first, and **Plans and prices** shows them under each row. The operator's user ID is in the answer but not on the screen.
