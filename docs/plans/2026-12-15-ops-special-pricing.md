# Plan: Special pricing and price moves in the ops console

Spec: docs/specs/2026-12-15-ops-special-pricing.md
Status: approved (2026-12-15, Abdus Salam)
ADR: docs/adr/0035-special-pricing-through-stripe-schedules.md

Sensitive (money). Each task is one commit, test first. Migration wave: **expand only** (`0045_special_pricing`). Tests use the existing fake Stripe port and fake mail ports. The integration tests use the shared `community-hub-db-test` project.

## Task 1: ADR and documents

Files:

- `docs/adr/0035-special-pricing-through-stripe-schedules.md`
- `architecture.md`: a pointer in §10.2 and §14
- `docs/ops-console.md` §3: "Still to build" becomes "Built (A6b)", and the S1 to S11 decisions are recorded
- `docs/runbooks/apply-staging-au.md`, section **Special pricing and price moves**:
  - the production key rights;
  - "never add a Dashboard schedule to a client with an open change";
  - how to resume a run.

Test: prettier and the docs-only CI path. Rule: no decision outside the spec.

## Task 2: Domain rules and migration

Files:

- `modules/core/billing/domain/special-pricing.ts`, with these pure functions:
  - `validateSpecialPrice` (kinds, bounds, S3, S7, S11, date window, invoiced refused);
  - `firstBillingDateAfter(currentPeriodEnd, from, days)` (S4);
  - `openChange` (one at a time).
- `modules/core/billing/db/schema.ts`: `special_prices`, `price_moves`, `price_move_runs`, and the new `billing_accounts` columns.
- `modules/core/identity/db/schema.ts`: the operator event actions in all three check lists.
- `packages/db/drizzle/0045_special_pricing.sql`, with its snapshot and journal.
- `packages/db` schema-rls expectations, if the checker needs them.

Tests:

- **Unit tests for every rule:**
  - 100% for 13 months is refused, and 100% for 12 months is allowed;
  - amount off equal to the list price is refused;
  - a label with `@` is refused;
  - the start date is a billing date and at least 30 days after the notice, including across a month with 28 days and a period end that falls on the 31st.
- **Integration tests:**
  - the table checks refuse an S3 breach and a `starts_on` earlier than the notice plus 30 days;
  - the unique index refuses a second open special price and a second move to the same Price.

Must-fail runs: weaken each of these, see its test fail, then restore it.

- the S3 domain check;
- the S3 table check;
- `firstBillingDateAfter`'s 30;
- the S4 table check;
- the label regex;
- the S7 reason list (accept any text);
- the open-state lists (drop `waiting` or `ending`).

Also, `firstBillingDateAfter` is tested against Stripe's clamped-month rule. Anchors on the 29th, 30th and 31st, across February and a leap year, must match the renewal dates the Task 3 sandbox probe recorded. The anchor day and time come from `billing_cycle_anchor` and are required; there is no default from the period end. (Amended in Task 3 after the probe: see the spec's Billing dates.)

Rule: platform tables have no `org_id` (§1 rule 2).

## Task 3: Stripe port and adapter

Files:

- `modules/core/billing/domain/port.ts`
- `apps/api/src/billing/stripe-adapter.ts` and its fake
- `modules/core/billing/infrastructure/apply.ts` (the `updateQuantity` caller)
- `modules/core/billing/infrastructure/tax-settings.ts`

Port changes:

- Add `createCoupon` (`applies_to` the plan Products, `name`, `duration`, `currency` AUD for an amount).
- Add `createCustomPrice`, `createScheduleFromSubscription`, `updateSchedulePhases`, `releaseSchedule` and `setSubscriptionDiscount`.
- `retrieveSubscription` also returns the discounts and the schedule id.
- `updateQuantity` and `updateDefaultTaxRate` update the schedule's phases when `billing_accounts.stripe_schedule_id` is set and the schedule carries `ch_managed`.

Each new call takes an idempotency key in the spec's form.

Tests:

- adapter unit tests on the Stripe request shapes, with a recorded fake HTTP client;
- `applies_to` always lists exactly the two plan Products;
- the quantity sync with a schedule attached updates both phases;
- a foreign schedule refuses with `stripe_schedule_foreign`.

Must-fail runs:

- drop `applies_to` (S8);
- call `subscriptions.update` instead of the schedule when one is attached;
- ignore `ch_managed` on a schedule;
- ignore a foreign discount in `setSubscriptionDiscount`.

**Sandbox probe** (before the commit, in the Community Hub Staging Stripe sandbox, test mode, outside the repo, objects tagged `probe=a6b` and removed after). Use a test clock and record the results in the task report:

1. A trialing subscription with a schedule built `from_subscription`. Phase 1 ends at `trial_end`, and phase 2 adds `discounts` and lasts one month with `end_behavior: release`. Check that the coupon's first discounted invoice is the first paid one (S5), and that the schedule releases after phase 2.
2. Change the quantity on a schedule-attached subscription through the schedule. Check that the next phase keeps the new quantity. Also show what a direct `subscriptions.update` does to the next phase.
3. Phases with explicit `end_date`s from `firstBillingDateAfter`, with anchors on the 29th, 30th and 31st. Include a subscription anchored on the 31st whose current period started on a clamped day. Advance the test clock across each boundary, and check that the price changes on the renewal invoice with no proration lines. (The first run used `duration`, which counts from a clamped start day; the spec now uses explicit dates.)
4. `pause_collection` set before a phase transition survives it.
5. A Billing portal session for a schedule-attached subscription offers no plan switch.

If any result differs from the spec, stop and report. Don't design around it.

## Task 4: Billing notice mail

Files:

- `modules/core/billing/domain/notice-mail.ts`, the port: `sendSpecialPricingSet` (E1), `sendPriceMoveNotice`, `sendPriceMoveCancelled` and `sendSpecialPricingEnding`;
- `apps/api/src/mail/ses-billing-notice-mail.ts`;
- the recipient lookup: holders of `billing.manage` in the organisation, read through the access module's public port. Each read is scoped to that organisation (`set_config` per transaction, as the access module does).

Tests:

- the adapter's text has each amount in AUD with "GST is added", and no id or link;
- one email per recipient, and the result returns a count only;
- no address in the logger output (a spy on the logger);
- no recipients answers `no_billing_contact`.

Must-fail run: log the recipient address, and see the logger test fail.

## Task 5: Special pricing and setup fee override routes

Files:

- `apps/api/src/ops-special-pricing-routes.ts`, with `set`, `cancel`, `end` and `setup-fee/override`, using A6a's `write()`;
- `modules/core/billing/infrastructure/special-pricing.ts`;
- `packages/contracts/src/ops-billing.ts`;
- the route snapshot and count;
- `ops-billing-routes.ts` `organisations/get`, which gains the new fields.

Behaviour:

- **Set-up email (E1):** set records the row, then sends the set-up email, then writes to Stripe. A time-limited special price is refused if the email can't be sent.
- **Waiting state:** no subscription means `waiting`, and nothing is written to Stripe.
- **Start at the next paid invoice, no trial:** the coupon is set on the subscription.
- **Trial or on a date:** a schedule is written.
- **End:** notice, then a schedule at the first billing date at least 30 days later.
- **Cancel:** the schedule is read live first (`already_started`), then the phase is removed or the schedule released.
- **Locking:** one open change, enforced with the `billing_accounts` row lock.

Integration tests:

- each kind × each start;
- the S3 refusal;
- invoiced refused;
- the open-change refusal across both tables;
- the operator event with its ticket;
- passkey and ticket required;
- a `platform_support` caller is refused.

Must-fail runs:

- drop the row lock;
- drop the passkey check;
- drop the invoiced refusal;
- skip the live read before cancel;
- let a time-limited special price go ahead without its set-up email.

## Task 6: Checkout and webhook

Files:

- `modules/core/billing/domain/port.ts`: `CreateCheckoutSessionInput` gains `discountCouponId`, `recurringPriceId` and `setupFeePriceId`.
- The Billing portal session uses a portal configuration without plan switching while `stripe_schedule_id` is set.
- The reconcile route clears a released `stripe_schedule_id` and reports drift.
- `apps/api/src/billing-routes.ts` (Checkout):
  - a waiting coupon goes on the session unless there is a trial;
  - a custom Price replaces the list Price;
  - the setup fee override replaces or omits the fee line. It is read at every Checkout while the fee is unpaid. A reduced fee uses an org Price tagged `ch_plan_key = setup_fee`, so the existing fee-line recording still matches it.
- `apps/api/src/billing-webhook.ts`: after `checkout.session.completed` or `customer.subscription.created`, attach the schedule for a trial coupon, a dated special price or a custom price over N months.
- `modules/core/billing/infrastructure/apply.ts`, on `customer.subscription.updated`:
  - move special prices `scheduled` → `active` → `ended`;
  - move price moves `scheduled` → `applied`;
  - clear `stripe_schedule_id` once the schedule is released.
- `/v1/billing/status`: add `specialPricing` and `priceChange`.

Integration tests:

- Checkout with a trial puts no coupon on the session, and the schedule is attached after completion;
- a waived fee adds no fee line, and a reduced fee uses the override amount;
- a replayed webhook makes no second schedule, using the DB check and not only the idempotency key;
- a custom-price subscription resolves its plan (no `unknown_price`);
- the state transitions from a sequence of subscription payloads;
- the status fields are visible to `billing.view` only.

Must-fail runs:

- put the coupon on a trialing session (S5);
- drop the DB replay check, keeping only the idempotency key;
- use the default portal configuration while a schedule is attached.

## Task 7: Price moves

Files:

- `apps/api/src/ops-price-move-routes.ts`:
  - `organisations/price-move/start` and `organisations/price-move/cancel`;
  - `price-moves/preview`, `price-moves/run`, `price-moves/cancel-run` and `price-moves/runs/list`.
- `modules/core/billing/infrastructure/price-moves.ts`:
  - each move runs: `queued` → conditional claim to `noticing` → send → `noticed` → schedule → `scheduled` with Stripe's `starts_on`;
  - `start` freezes membership as `queued` moves in one transaction, then each call processes 25 and skips by the S9 reasons;
  - `continue` needs the same operator and a live session, and only advances frozen moves;
  - `resume` needs a fresh passkey;
  - stale claims (more than 10 minutes old) are retaken.

Integration tests:

- **Single move:** the happy path; refused for special pricing, invoiced, already current and an open change.
- **Mail fails:** the move stays `noticing` with no schedule.
- **Stripe fails after the mail:** the move stays `noticed`, and a retry keeps the same `starts_on` and sends no second email.
- **Run:** a run over 60 synthetic organisations, with 10 skipped across all reasons, completes over three calls. A rerun creates nothing new.
- **Frozen membership:** an organisation that becomes out of date after `start` is not in the run.
- **Concurrent claims:** two `continue` calls in parallel send each notice once.
- **Ambiguous send:** after a mail timeout, the claim goes stale and the retry sends again. This is the accepted duplicate.
- **Cancel:** sends the cancelled email.
- **Operator events:** each move writes its own event.

Must-fail runs:

- drop the unique (organisation, target Price) index use, so a rerun notifies twice;
- compute `starts_on` from now instead of `notice_sent_at`;
- drop the conditional claim;
- let `continue` add organisations;
- let `resume` skip the passkey.

## Task 8: Ops console screens

Files, in `apps/ops/src`:

- `organisation-billing.tsx`: the Special pricing section, the setup fee override, and **Move to current price**;
- `special-pricing-dialog.tsx` and `price-move-dialog.tsx`, which reuse `BillingDialog` (the amounts in words, ticket, passkey);
- `plans-and-prices.tsx`: **Move clients to the current price** with a preview, a progress bar and **Resume run**.

Tests:

- component tests for each dialog's validation (S3, S11, the date window);
- the amounts in words;
- run progress and resume;
- axe on each new dialog;
- the edit controls are hidden without `ops.billing.edit`.

Visual check: screenshots at 1280×900 and 375×812, light and dark, of the special pricing dialog, the panel in each state, the move dialog and run progress. Use a scratch mock API with synthetic data.

## Task 9: Admin billing panel

Files:

- `apps/admin/src/general-settings.tsx` (the Billing panel), which shows the two read-only lines;
- `apps/admin/src/billing-status.tsx` types.

Tests:

- each line renders from the status fields;
- nothing renders when the fields are absent;
- the dates are formatted in en-AU;
- axe.

Visual check: the panel with both lines, at desktop and phone widths.

## Task 10: Roadmap and work split

Files:

- `docs/roadmap.md`: A6b done, and the snapshot.
- `docs/work-split.md`: A6b done, with the 2026-12-15 decisions.

## Rollback

- Revert the PR. The expand-only migration leaves unused tables and columns, which are harmless.
- Any schedules or coupons already created in Stripe stay valid, and can be released or removed in the Stripe Dashboard. The runbook lists the `ch_managed` search.
- No production data is touched until the project owner grants the key rights.

## Security-relevant settings and the test that pins each

| Setting                                  | Test                                                      | Source change that must make it fail |
| ---------------------------------------- | --------------------------------------------------------- | ------------------------------------ |
| S3 100% ≤ 12 months                      | `special-pricing.test.ts` "100% for 13 months is refused" | remove the S3 branch                 |
| S4 30-day notice                         | `special-pricing.test.ts` start-date cases                | change 30 to 0                       |
| S8 coupons only on plan Products         | adapter "applies_to lists the plan Products"              | drop `applies_to`                    |
| S11 label                                | the domain and table label tests                          | loosen the regex                     |
| One open change                          | the route integration test "second change refused"        | drop the row lock                    |
| Passkey and ticket on writes             | the route integration tests                               | skip `verifyAssertionAndRecheck`     |
| No recipient address in logs             | the mail logger spy                                       | log the address                      |
| No foreign schedule edits                | adapter "foreign schedule refused"                        | ignore `ch_managed`                  |
| Idempotent runs                          | the run rerun test                                        | drop the unique index use            |
| One send per move                        | the concurrent-claim test                                 | drop the conditional claim           |
| Frozen run membership                    | the frozen-membership test                                | let `continue` add organisations     |
| Passkey on resume                        | the resume route test                                     | skip the passkey on resume           |
| S7 reason list                           | the domain and table reason tests                         | accept any text                      |
| Invoiced refused                         | the route test "invoiced refused"                         | drop the refusal                     |
| No cancel after start                    | the cancel route test "already started"                   | skip the live read                   |
| No foreign discount replaced             | adapter "foreign discount refused"                        | ignore it                            |
| E1 set-up notice for time-limited prices | the set route test "time-limited needs email"             | go ahead without the email           |
| No second schedule on replay             | the webhook replay test (DB check)                        | check only the idempotency key       |
| No portal plan switch while scheduled    | the portal session test                                   | use the default portal configuration |
