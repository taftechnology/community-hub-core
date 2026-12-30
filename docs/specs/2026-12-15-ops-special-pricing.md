# Spec: Special pricing and price moves in the ops console

Slug: ops-special-pricing
Status: approved (2026-12-15, Abdus Salam); amended 2026-12-15 after the Task 3 Stripe probe (explicit phase end dates)
Architecture refs: §10.2 (pricing), §14 (payments), §11.4 (operators); ADR 0014, ADR 0030; `docs/specs/2026-12-06-ops-plan-prices.md` (A6a, its S1 to S11); owner decisions 2026-12-06 (price changes and special pricing) and 2026-12-15 (S1 to S11 as recommended, and E1 to E3 below)
Work split: lane A, row A6b. Sensitive: money. The owner's assistant runs the second review when the PR opens.

## Owner decisions this spec builds on

- **2026-12-06.** A `platform_admin` can change list prices at any time. New sign-ups pay the new price. Clients already subscribed keep their price until an operator moves them, one by one or all at once, with notice. A `platform_admin` can also give one client special pricing:
  - a percentage off, a fixed amount off, or a custom monthly price;
  - for one month, a set number of months, or forever;
  - plus a waived or reduced setup fee.

  Each needs a reason, shows on the client's billing page in the console, and is audited.

- **2026-12-15.** S1 to S11 are accepted as recommended:

| #   | Decision                                                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | A fixed amount off is per invoice, shown as "AUD X off each month".                                                                                         |
| S2  | A custom monthly price is per community, like the list price.                                                                                               |
| S3  | 100% off is allowed for at most 12 months. Longer needs a project-owner ticket, outside the product.                                                        |
| S4  | The 30-day notice before a client's price goes up is a hard block.                                                                                          |
| S5  | A discount's months start at the first paid invoice, not during a trial.                                                                                    |
| S6  | Setup-fee refunds stay in the Stripe Dashboard.                                                                                                             |
| S7  | The reason is a fixed list: `partner`, `hardship`, `promotion`, `migration`, `other`. A ticket is always required too.                                      |
| S8  | Discounts never apply to the setup fee. Coupons are limited to the plan Products. Waiving or reducing the setup fee is a separate setting.                  |
| S9  | A bulk move skips clients with special pricing, on `invoiced`, or with a move already open. One move per organisation and target Price, so a rerun resumes. |
| S10 | A special price can start on a date the operator sets, and can be cancelled until then with a ticket. Any `platform_admin` may set it; no second approver.  |
| S11 | The name on the client's invoices is at most 40 characters: letters, numbers and spaces.                                                                    |

Three more were decided by the project owner on 2026-12-15, after the independent check:

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | **The notice at set-up counts for a time-limited special price's end.** When special pricing is set, the client is emailed what it is and the date it ends, and the admin billing panel shows that date from day one. No second notice is sent when it ends, so S4's 30 days don't apply to a planned end, even when it is less than 30 days away (a one-month special price, as the owner accepted). |
| E2  | **Stripe schedules future changes** (ADR 0036), in place of the A6a spec's "applied by a job" for S10. No scheduler is added in AWS.                                                                                                                                                                                                                                                                  |
| E3  | **S3 caps exactly 100% off only.** A custom price above zero, or an amount off below one community's list price, may run for any duration, however deep the discount.                                                                                                                                                                                                                                 |

Two positions follow from these and need no new decision:

- **Ending a special price early** is not in S1 to S11. It is a price rise the client didn't agree up front, so S4 applies: 30 days' notice, then a billing date.
- **A GST rate change** isn't a price change. It follows the law and A6a's **Apply current GST settings**, with no notice from Community Hub.

## Problem

- After A6a, a list price change reaches new sign-ups only. **There is no way to move an existing client to a new price**, and no way to tell them first.
- **There is no special pricing.** A partner, a parish in hardship, or a parish moving from the Laravel app can't be given a discount, a custom price or a waived setup fee except by hand in the Stripe Dashboard, with no reason and no audit.
- **Nothing can happen on a future date.** The regional service has no scheduler (architecture §6, "when the first job needs them").

## Scope

In:

- **Special pricing per organisation:**
  - percentage off, fixed amount off per invoice, or custom monthly price per community;
  - for one month, N months, or forever. "N months" means N full billing periods; a custom price that starts on a date mid-period also covers the rest of that first period (corrected on 2026-12-30: a percentage or an amount off starts with the next paid bill, ADR 0036, amendment);
  - starting at the next paid invoice or on a date;
  - with a reason, a ticket and an invoice label;
  - cancel before it starts;
  - end it early, with the 30-day notice, because ending it raises the price.
- **Setup fee override per organisation:** waived or reduced, until the fee is paid.
- **Price moves:**
  - move one organisation to the plan's current Price;
  - move all organisations on a plan, in a resumable run;
  - both with an emailed notice and a start no sooner than 30 days after it;
  - cancel a move before it starts.
- **Read-only lines on the admin's billing panel:** the client's special pricing and any price change to come.
- **Scheduling through Stripe subscription schedules** (ADR 0036), so the regional service needs no scheduler.

Out:

- Any change to list prices, the setup fee amount or GST. A6a does that.
- Refunds (S6), credit notes and invoiced clients' prices. Invoiced clients are billed outside Stripe Billing.
- Promotion codes that clients type in.
- Moving clients between plans (Starter to Growth). That stays the client's own choice in the Billing portal.
- A scheduler or job runner in AWS.

## Behaviour

### Who can do what

- **Writes:** `ops.billing.edit` (`platform_admin`) for every write. Each write takes a ticket reference and a fresh passkey assertion, like A6a's writes (`ops-billing-routes.ts` `write()`).
- **Views:** `ops.billing.view` (`platform_admin`, `platform_support`) for every read.

Amounts are integer minor units in AUD, excluding GST. The console repeats every amount in words, as A6a does.

### One change at a time

An organisation has at most one **open price change**:

- one special price that is `waiting`, `scheduled`, `active` or `ending`; or
- one price move that is `queued`, `noticing`, `noticed` or `scheduled`.

An `active` special price with a set end counts as open until it ends.

To start another change, the operator cancels the open one first, or waits for it to start (moves) or end (special pricing). This keeps each Stripe subscription schedule to at most two phases, the current one and the next, plus a third only for a custom price with a set number of months (see Stripe below). A setup fee override is separate and doesn't count.

### Special pricing (organisation billing panel)

The organisation's **Billing** panel gains a **Special pricing** section.

- **No special pricing:** it reads "None" and offers **Give special pricing**, if the operator holds `ops.billing.edit` and no change is open.
- **Give special pricing** dialog:
  - **Kind**, one of:
    - **Percentage off:** 1 to 100.
    - **Amount off each month:** AUD, more than 0 and less than one community's current list price on the client's plan.
    - **Custom price per community:** AUD, more than 0 and less than that list price.
  - **For:** one month, a number of months (2 to 36), or forever.
  - **Starts:** at the next paid invoice (S5), or on a date (S10). A date must be tomorrow or later and no more than 365 days ahead.
  - **Reason:** one of the S7 list.
  - **Name on invoices:** up to 40 letters, numbers and spaces (S11). It is prefilled from the kind, for example "Partner discount".
  - **Ticket.**
  - **Summary:** the amounts repeated in words, then the passkey.
- **Refused combinations:**
  - 100% off forever or for more than 12 months (S3). Per E3, this is the only depth cap: a custom price above zero or an amount off below the list price may run forever;
  - any special pricing on an `invoiced` organisation;
  - any special pricing while another change is open.
- **Before a subscription exists:** special pricing can be set for an organisation with no subscription yet, for example a migrating parish. It waits and is applied when Checkout creates the subscription (see Checkout below).
- **Notice at set-up (E1).** Setting special pricing emails the organisation's `billing.manage` holders: the kind, the value, the invoice label, the start, and the end date or "no end date". For a time-limited special price this email is the notice for the later return to the list price, so it must succeed: with no recipient the set is refused with `no_billing_contact`, and an SES failure answers `mail_unavailable`. A forever special price sends the same email; with no recipient or an SES failure the set still goes ahead and the panel shows "Client not emailed". The email is sent after the row is recorded and before anything is written to Stripe.
- **When set:** the section shows the kind, value, duration, start, reason, invoice label, who set it and when, and the state (`waiting for subscription`, `scheduled`, `active`, `ending`, `ended`, `cancelled` or `failed`).
- **Cancel:** with a ticket, until it starts. The same live read as for a move: `409 already_started` once Stripe has applied it.
- **End special pricing:** for an active special price. Ending it raises the client's price, so it works like a price move:
  - a notice is emailed;
  - the special price ends at the first billing date at least 30 days after the notice;
  - it shows `ending` with that date until then.

### Setup fee override

The Billing panel's setup fee line gains **Change setup fee for this client** while the fee is unpaid and the client has no subscription. The operator chooses one of:

- **Waive:** AUD 0.
- **Reduce to:** more than 0 and less than the current list fee.
- **Back to the list fee:** clears the override.

Each takes a reason (S7 list) and a ticket.

- **Checkout** reads the override at every Checkout while `setup_fee_paid_at` is null. It adds no fee line when the fee is waived. When the fee is reduced, it uses a one-time Price for that organisation on the setup-fee Product, carrying the same metadata ADR 0030 requires on every platform Price (`ch_plan_key = setup_fee`, plus the organisation and override ids). A waiver is never recorded as "paid", so the waiver keeps working until an operator clears it.
- **Discounts** never touch the fee (S8).

### Price moves

**Who is out of date.**

- **Plans and prices** page: each plan row already shows how many subscriptions are on an older Price (A6a). It gains **Move clients to the current price**.
- **Organisation Billing panel:** when the client's Price isn't the plan's current one, it shows "On an older price: AUD X per community. Current price: AUD Y." with **Move to current price**.

**Moving one client.** The dialog shows:

- the old and new price per community, the quantity and the new monthly total excluding GST, in figures and words;
- the notice date (today) and the start date: the first billing date at least 30 days after today;
- a ticket field, then the passkey.

It is refused when:

- the client has special pricing or another open change;
- it is `invoiced`;
- it has no active or trialing subscription;
- it is already on the current Price.

A move to a lower price also sends a notice and waits for the next billing date. It still follows the 30-day rule, to keep one rule.

**Moving all clients on a plan.**

1. **Preview.** `price-moves/preview` lists the counts: to move, and skipped for each reason (special pricing, invoiced, open change, no subscription, already current). It shows no organisation names, only counts. Each skipped organisation's own panel says why.
2. **Start.** The operator confirms with a ticket and the passkey. `price-moves/run` with `start` creates the run and, in the same transaction, a `queued` move for every organisation the preview counted as "to move". **The run's membership is frozen then.** It never takes in an organisation that becomes out of date later.
3. **Continue.** The console calls `price-moves/run` with `continue` and the run id. Each call processes up to 25 of that run's `queued` moves. The console calls again until the run reports `done`, showing progress. A continue call only advances moves frozen at start, so it needs the same operator and a live ops session, but no new passkey. Each organisation gets the same notice and start-date rule as a single move.
4. **Stopped runs.** A run stopped by a closed tab, an error or a deploy is resumed with **Resume run**. Resume needs a fresh passkey and a ticket, and works on the frozen membership only. One move per organisation and target Price means an organisation is never noticed twice (S9).
5. **Result.** When done, the run shows the counts moved, skipped and failed. A failed organisation shows the reason on its panel and can be moved one by one.

**Order inside one move.**

1. **Claim the send.** One conditional update moves the move from `queued` (or a stale `noticing`) to `noticing`, and sets `send_claimed_at`. A `noticing` claim is stale after 10 minutes. Only the caller whose update returned the row sends. Two runs or two tabs can't both send.
2. Send the notice email.
3. Record `notice_sent_at` and `notice_recipients`, and set the state to `noticed`.
4. Write the Stripe schedule. Its first phase lasts a whole number of billing periods, chosen so it ends on the first billing date at least 30 days after `notice_sent_at` (see Stripe).
5. Record `starts_on` from the phase end date that Stripe returns, and `scheduled`.

**A send that may or may not have happened** (SES timed out) is treated as not sent. The claim goes stale and a retry sends again, so in that rare case a client may get the notice twice. Sending none would break S4, so a duplicate is the lesser fault. The runbook says so.

- **No email recipient, or the send fails:** the move stays `noticing` with the reason and no schedule is written. A retry sends again.
- **The Stripe write fails after the email:** the move stays `noticed`, and a retry writes the schedule from the recorded `notice_sent_at`, so it sends no second email.

**Cancel a move** (single, or every open move of a run), with a ticket, until it starts. The cancel first reads the schedule from Stripe. If its current phase is already the new price, it answers `409 already_started` and changes nothing. The read narrows the race but can't close it. If Stripe moves to the new phase between the read and the write, Stripe refuses to edit a phase that has already started, and the cancel answers `already_started` too.

- The Stripe schedule's next phase is removed, or the schedule is released.
- A short "price change cancelled" email is sent.
- The move shows `cancelled`.

**When the start date comes,** Stripe applies the new Price. The webhook (`customer.subscription.updated`) records the new Price as today and marks the move `applied`.

### The notice email

The notice goes to every user in the organisation who holds `billing.manage`, sent by SES from the regional service, one email each.

It contains:

- the plan name;
- the current and new price per community, excluding GST, and "GST is added";
- the number of communities, and the new monthly total excluding GST;
- the start date;
- "Questions? Reply to this email or contact support."

It contains no other personal data and no link that carries an id. The same mail port sends:

- "price change cancelled";
- "special pricing ending" (the old and new monthly totals and the date).

The move or special price records the send time and the number of recipients, never the addresses.

**A notice counts as sent only when every recipient's send succeeded.** If any send fails, the notice is treated as not sent: the claim goes stale and a retry sends to everyone again. Recipients who already got it may get a second copy, which the spec accepts over anyone missing a price rise.

**Once a move's notice is sent, the move never becomes `failed`.** A later Stripe or S9 problem leaves it `noticed` with a `failure_code`, retried by the next run or the single-move action, until it is scheduled or cancelled. Cancelling it sends "price change cancelled". A new run never re-queues it, so the client is never noticed twice (S9).

**A stale start date.** If a retry happens so late that the recorded start date has passed or is less than a day away, the start becomes the next billing date after that, still at least 30 days after the notice. No new notice is needed, because the client was told the price would change no sooner than the date in the email.

If the organisation has no one holding `billing.manage`, the move is refused with `no_billing_contact`, and nothing is sent or scheduled.

### Checkout (tenant)

When an organisation with special pricing `waiting for subscription` starts Checkout:

- **Percentage or amount off:** the coupon goes on the session as a discount.
  - **During a trial:** the coupon is not put on the session. After `checkout.session.completed`, the webhook attaches a schedule whose second phase adds the coupon at `trial_end` (S5).
- **Custom price, forever:** the session uses the client's custom Price in place of the list Price.
- **Custom price for a set number of months:** the session uses the custom Price. After the subscription is created, the webhook attaches a schedule that returns to the plan's current list Price after those months.
- **Setup fee override:** applied as above.

`CreateCheckoutSessionInput` gains three optional fields: `discountCouponId`, `recurringPriceId` (the custom Price) and `setupFeePriceId` (the override Price, or `null` when waived).

A special price with a future date (S10) is not applied at Checkout. The webhook attaches the schedule after the subscription is created.

### The admin's billing panel (tenant)

`/v1/billing/status` gains two optional fields:

- `specialPricing`: invoice label, kind, value, ends on or "ongoing";
- `priceChange`: new price per community, start date.

The admin's Billing panel shows them read-only:

- "Special pricing: Partner discount, 20% off until 30 June 2027."
- "Your price changes on 1 March 2027 to AUD 220 per community per month, plus GST."

These fields hold no personal data and are shown only to holders of `billing.view`. The end date of a time-limited special price shows from the day it is set (E1).

While Community Hub has a schedule on the subscription, the Billing portal offers no plan switch for that organisation. Stripe's portal does this itself for any subscription with a schedule attached; the Task 3 sandbox probe confirmed it with the same portal configuration, so Community Hub adds no second configuration. The panel then says "Plan changes are paused until your price change on <date>."

### Empty, error and offline states

- **Stripe unreachable:** the write answers `503 stripe_unavailable`, and the console says "Stripe didn't answer. Nothing was changed. Try again." A move whose email was sent is left `noticed` and is retried as described above.
- **Stripe ahead of us** (a schedule already on the subscription that we didn't write): `409 stripe_schedule_foreign`. The panel says "This subscription has a schedule set outside Community Hub. Remove it in the Stripe Dashboard first." Community Hub never edits a schedule it didn't create; its metadata holds our marker.
- **A discount set outside Community Hub** (a coupon without `ch_managed`): `409 stripe_discount_foreign`. Community Hub never replaces it.
- **SES unreachable:** `503 mail_unavailable` for a single move. In a run, the organisation counts as failed with that reason.
- **Offline console:** the usual banner. No write is queued.

## Data

All new tables are in the `platform` schema, owned by `core/billing`, with no `org_id` (AGENTS §1 rule 2: platform tables are region-scoped). None holds personal data.

**Classification (§12.1):**

- Every column below is `internal`: ids, Stripe ids, amounts, states, dates, counts, reasons, operator user ids and ticket references.
- The one exception is `special_prices.invoice_label`, which is `public` to the client because Stripe prints it on their invoice.
- Nothing is encrypted, so nothing that SQL filters is encrypted.

**`platform.special_prices`**

| Column                                                      | Type                                                                                  | Notes                                             |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `id`                                                        | uuid pk                                                                               |                                                   |
| `organisation_id`                                           | uuid, fk `platform.organisations`                                                     |                                                   |
| `kind`                                                      | text check `percent_off`, `amount_off`, `custom_price`                                |                                                   |
| `percent_off`                                               | int null, 1–100                                                                       | set for `percent_off` only                        |
| `amount_minor`                                              | int null, > 0                                                                         | the amount off, or the custom price per community |
| `plan_key`                                                  | text check `starter`, `growth`                                                        | the plan it was set against                       |
| `duration`                                                  | text check `once`, `months`, `forever`                                                |                                                   |
| `duration_months`                                           | int null, 2–36                                                                        | set for `months` only                             |
| `starts`                                                    | text check `next_invoice`, `on_date`                                                  |                                                   |
| `starts_on`                                                 | date null                                                                             | set for `on_date` only                            |
| `reason`                                                    | text check the S7 list                                                                |                                                   |
| `invoice_label`                                             | varchar(40), check `^[A-Za-z0-9 ]{1,40}$`                                             | `public` to the client: it is on their invoice    |
| `state`                                                     | text check `waiting`, `scheduled`, `active`, `ending`, `ended`, `cancelled`, `failed` |                                                   |
| `failure_code`                                              | text null                                                                             |                                                   |
| `ends_on`                                                   | date null                                                                             | set when ending or ended                          |
| `set_notice_sent_at`, `set_notice_recipients`               | timestamptz null, int null                                                            | the E1 notice                                     |
| `end_notice_sent_at`, `end_notice_recipients`               | timestamptz null, int null                                                            | ending early                                      |
| `stripe_coupon_id`, `stripe_price_id`, `stripe_schedule_id` | text null                                                                             |                                                   |
| `created_by`, `created_at`                                  | uuid (operator user), timestamptz                                                     |                                                   |
| `cancelled_by`, `cancelled_at`                              | uuid null, timestamptz null                                                           |                                                   |

Checks:

- `percent_off` is set only for `percent_off`, and `amount_minor` only for the two other kinds.
- `duration_months` is set only for `months`, and `starts_on` only for `on_date`.
- **S3:** `kind = 'percent_off' and percent_off = 100` requires `duration in ('once','months')` and `coalesce(duration_months,1) <= 12`.

**`platform.price_moves`**

| Column                                                     | Type                                                                                      | Notes                              |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------- |
| `id`                                                       | uuid pk                                                                                   |                                    |
| `organisation_id`                                          | uuid fk                                                                                   |                                    |
| `run_id`                                                   | uuid null, fk `platform.price_move_runs`                                                  |                                    |
| `plan_key`                                                 | text                                                                                      |                                    |
| `from_stripe_price_id`, `to_stripe_price_id`               | text                                                                                      |                                    |
| `from_amount_minor`, `to_amount_minor`, `quantity`         | int                                                                                       | as shown in the notice             |
| `state`                                                    | text check `queued`, `noticing`, `noticed`, `scheduled`, `applied`, `cancelled`, `failed` |                                    |
| `send_claimed_at`                                          | timestamptz null                                                                          | the send claim                     |
| `failure_code`                                             | text null                                                                                 |                                    |
| `notice_sent_at`, `notice_recipients`                      | timestamptz null, int null                                                                |                                    |
| `starts_on`                                                | date null                                                                                 | the phase end date Stripe returned |
| `stripe_schedule_id`                                       | text null                                                                                 |                                    |
| `created_by`, `created_at`, `cancelled_by`, `cancelled_at` |                                                                                           |                                    |

- Unique (`organisation_id`, `to_stripe_price_id`): S9, a rerun never notices twice.
- Check: `starts_on >= (notice_sent_at at time zone 'Australia/Sydney')::date + 30` when both are set (S4).

**`platform.price_move_runs`**

- `id`, `plan_key`, `to_stripe_price_id`, `ticket_reference` (internal, operator-entered, the same check as `operator_events.ticket_reference`), `created_by` (who started the run, never changed), `driven_by` (who may continue it now: the starter, then whoever resumed it last), `created_at`, `finished_at`.
- Counts are derived from `price_moves`; none are stored.

**One open change.** A partial unique index on each table, `(organisation_id) where state in (...open states)`, keeps one open per table. The "one open change across both tables" rule is enforced in the transaction that creates either: it locks the `billing_accounts` row with `select … for update`, then checks the other table. A test pins it.

**`platform.billing_accounts`** gains:

- `setup_fee_override_minor`: int null, check >= 0;
- `setup_fee_override_reason`: text null, S7 list;
- `stripe_schedule_id`: text null, the schedule Community Hub created and that is still attached.

**`identity.operator_events`** (the identity schema, edited by this billing chunk as A6a did) gains these actions, each with a required ticket and the target organisation:

- `special_price_set`, `special_price_cancel`, `special_price_end`;
- `setup_fee_override`;
- `price_move`, `price_move_cancel`, `price_move_run`.

`price_move_run` targets no single organisation, so its check entry has no target. The run's moves each write their own `price_move` event.

Migration: `0046_special_pricing` (expand only). The replaced `operator_events` check constraints are added `NOT VALID` and then `VALIDATE`d, so the live table isn't locked for a full scan.

## Rules touched

- **Money.**
  - Integer minor units only, in AUD.
  - The setup fee is never discounted (S8): each coupon's `applies_to.products` is the two plan Products.
  - The 30-day notice is a hard block (S4), checked in the domain function and in the table check.
  - 100% off is capped at 12 months (S3), checked in the domain and in the table check.
- **Idempotency keys.** Every Stripe write carries one:
  - `coupon:${specialPriceId}`
  - `customprice:${specialPriceId}`
  - `schedule:${organisationId}:${changeId}:${step}`
  - `release:${scheduleId}:${changeId}`
- **One open change per organisation** (see Data).
- **Permissions.** `ops.billing.edit` plus a fresh passkey and a ticket on every write, and `ops.billing.view` on reads. Tenant: `billing.view` for the two new status fields.
- **Residency.**
  - Stripe calls come from the regional service; no new webhook host.
  - Notice emails go through SES in `ap-southeast-2`.
  - Recipients' addresses are read in the regional service only, for the send, and never stored or logged.
- **No personal data** in coupons, Prices, schedules or their metadata. Metadata holds organisation and change ids only, as today's Prices do.
- **No foreign schedule edits.** Community Hub edits or releases only a schedule whose metadata carries `ch_managed=1` and matches `billing_accounts.stripe_schedule_id`.

## Contracts

All are `POST`, under `/v1/ops/billing/`, with JSON bodies and no personal data in paths (zod in `packages/contracts/src/ops-billing.ts`).

| Route                                | Permission | Purpose                                                                                             |
| ------------------------------------ | ---------- | --------------------------------------------------------------------------------------------------- |
| `organisations/special-price/set`    | edit       | Give special pricing                                                                                |
| `organisations/special-price/cancel` | edit       | Cancel before it starts                                                                             |
| `organisations/special-price/end`    | edit       | End early, with notice                                                                              |
| `organisations/setup-fee/override`   | edit       | Waive, reduce or clear                                                                              |
| `organisations/price-move/start`     | edit       | Move one organisation                                                                               |
| `organisations/price-move/cancel`    | edit       | Cancel one move                                                                                     |
| `price-moves/preview`                | edit       | Counts for a plan, no passkey (like `prices/sync`)                                                  |
| `price-moves/run`                    | edit       | `start` (passkey, freezes membership), `continue` (same operator, live session), `resume` (passkey) |
| `price-moves/cancel-run`             | edit       | Cancel every open move in a run                                                                     |
| `price-moves/runs/list`              | view       | Recent runs with counts                                                                             |

- `organisations/get` (A6a) gains `specialPricing`, `setupFeeOverride`, `priceMove` and `onCurrentPrice`.
- `/v1/billing/status` (tenant) gains the optional `specialPricing` and `priceChange` fields.
- **Stripe port** (`modules/core/billing/domain/port.ts`) gains:
  - `createCoupon`, `createCustomPrice`;
  - `createScheduleFromSubscription`, `updateSchedulePhases`, `releaseSchedule`;
  - `setSubscriptionDiscount`.
- `retrieveSubscription` also reads the discounts and `schedule`.
- `setSubscriptionDiscount` refuses with `stripe_discount_foreign` when the subscription already has a discount whose coupon lacks `ch_managed`.
- `setPauseCollection` is unchanged. Pause collection isn't a phase attribute, so a phase transition doesn't undo it. The sandbox probe in plan Task 3 confirms this.
- The reconcile route (`/v1/ops/organisations/billing/reconcile`) reads `stripe_schedule_id` from Stripe. It clears the id when the schedule is released, completed or cancelled, and shows any drift.
- `updateQuantity` and `updateDefaultTaxRate` go through `updateSchedulePhases` when a Community Hub schedule is attached, so a later phase can't restore an old quantity or tax rate.
- **Mail port:** `BillingNoticeMail` in `core/billing`, with an SES adapter in `apps/api/src/mail/`.
- **Events:** none published. **Manifest:** no new tenant permission or entitlement key.

## Stripe

ADR 0036 records this. Community Hub schedules nothing itself. Stripe applies each future change on its date through a subscription schedule created from the subscription (`from_subscription`).

| Change                              | How it is written                                                                                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Percent or amount off, starts now   | A coupon (`duration` once, repeating with `duration_in_months`, or forever; `applies_to` the plan Products; `name` the invoice label), set on the subscription. No schedule.     |
| Percent or amount off, during trial | A schedule: phase 1 with `end_date = trial_end` and `trial_end = trial_end`; phase 2 with `discounts: [{coupon}]` and `end_date` the next billing date; `end_behavior: release`. |
| Any special price on a date         | A schedule: phase 1 to the date, phase 2 with the coupon or custom Price.                                                                                                        |
| Custom price, N months              | Phase with the custom Price for N months, then a phase with the plan's current list Price, then release.                                                                         |
| Price move                          | Phase 1 to the start date (a billing date), phase 2 with the target Price, `proration_behavior: none`, then release.                                                             |
| End special pricing                 | Phase 1 to the end date (a billing date), phase 2 with the discount removed or the list Price, then release.                                                                     |

- **Billing dates.** A start or end date for a move or ending is always a billing period boundary, so no proration is created.
  - **Every phase boundary is an explicit `end_date`**, never a `duration`. The Task 3 sandbox probe (2026-12-15) showed that a phase's `duration` counts from the phase's own start day. A phase starting on a clamped day (a 31st anchor renewed on 28 February) then ends on the 28th of later months, which isn't a billing date. Renewals themselves keep the anchor day: anchors on the 29th, 30th and 31st fall to the month's last day and return to the anchor day.
  - The domain function computes billing dates from the subscription's `billing_cycle_anchor`: its day of month and its time of day, clamped to the month's last day. It never uses the current period end's own day. It picks the first billing date at least 30 days after `notice_sent_at`.
  - The same function gives the end of every later phase: N months for a custom price, and the one-period last phase before release.
  - Stripe's returned `end_date` is recorded as `starts_on`, and the S4 table check holds it.
- **The last phase** of every schedule lasts one billing period (an explicit `end_date` at the next billing date) and has `end_behavior: release`. Stripe releases the schedule when that phase ends. The subscription keeps the last phase's settings, and the webhook or reconcile clears `stripe_schedule_id`.
- **`ch_managed`** can't be set when a schedule is created `from_subscription`. It is set by the schedule update that writes the phases, and a schedule without it is treated as foreign.
- **Replays.** Before writing a schedule, the code reads `billing_accounts.stripe_schedule_id` and the change's state in the same transaction. A replayed webhook or retried request finds the schedule already recorded and writes nothing. Idempotency keys only last 24 hours, and Stripe retries webhooks for longer.
- **An on-date custom price** starts on the operator's date. The client is then billed pro rata for the rest of that period, with `proration_behavior: create_prorations`, as Stripe does for any mid-period price change. A lower price makes that a credit. A percentage or an amount off starts with the first paid bill on or after the date (corrected on 2026-12-30: ADR 0036, amendment).
- **Custom Prices** are created on the plan Product, monthly, with `tax_behavior: exclusive` and no lookup key. Their metadata holds the tags ADR 0030 requires on every platform Price (`ch_plan_key` set to the plan, `starter` or `growth`), plus the organisation and special price ids. That way `apply.ts` resolves the plan, and a custom-price subscription never answers `unknown_price`.

## Cost

No new AWS resource. SES email is already in the stack, and sends cost a negligible amount. Stripe Billing fees are a percentage of what is charged, so discounts lower them.

## Risks

- **Quantity or tax changes while a schedule is attached.** A later phase would restore the old quantity or rate. Mitigation: those writers go through the schedule (see Contracts), with an integration test for each.
- **A notice sent but the schedule not written.** Mitigation: the `noticed` state, a retry using the recorded date, and the run's failed count.
- **A schedule made outside Community Hub.** Mitigation: the `ch_managed` marker and the `stripe_schedule_foreign` refusal.
- **Deep discounts.** 100% forever is refused (S3, domain and table). An amount off is bounded below one community's list price. By E3, a near-free custom price or amount off may run forever. That is the owner's call, and the reason is recorded on every special price.
- **Emails sent twice.** Mitigations:
  - the unique move per organisation and target Price;
  - the conditional send claim;
  - frozen run membership.

  An ambiguous SES timeout can still send a second copy. That is accepted, because sending none would break S4.

- **Production SES isn't set up** (staging only today). Until it is, price moves, ending special pricing and time-limited special pricing all fail closed in production with `mail_unavailable`. Forever special pricing and the setup fee override still work.
- **Production Stripe key** lacks Coupons write and Subscription schedules write. Out-of-band below.

## Laravel parity

None. I searched the Laravel app's `app/`, `routes/`, `resources/views` and `database/migrations` for coupons, discounts, special or custom pricing, setup fees, Cashier and subscription price changes. It has no platform pricing, coupons, special prices, setup fee or subscription price changes. Its PayHub "changeable price" and membership plans are a parish's own charges to its members, not Community Hub's billing. ("Parishes moving from the Laravel app" in Problem means parishes migrating, not a Laravel feature.)

## Out-of-band

- **Project owner, before production use:**
  - add **Coupons write** and **Subscription schedules write** to the production restricted Stripe key;
  - production SES (already pending for invitations).
- **Client terms:** should say prices can change with 30 days' notice by email. Project owner.
- No new subprocessor. ADR 0036 records E2, which the project owner decided on 2026-12-15. No architecture decision changes, except that §10.2 and §14 gain a pointer to ADR 0036.
