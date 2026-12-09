# ADR 0030: Plan prices, the setup fee and GST in the ops console

- Status: accepted (2026-12-06, Abdus Salam)
- Date: 2026-12-09
- Spec: docs/specs/2026-12-06-ops-plan-prices.md
- Plan: docs/plans/2026-12-06-ops-plan-prices.md
- Amends: [ADR 0014](0014-platform-billing-state.md) B3 and B7; architecture §10.2, §14

## Context

ADR 0014 B7 says code and the database refer to Stripe lookup keys and never hold amounts. B3 keeps a GST-inclusive flag. Since then the project owner decided:

- two plans at AUD 200 and AUD 500 a month;
- an AUD 1,500 one-off setup fee;
- prices that exclude GST, with tax on top (owner decisions 2026-11-04, 6 and 13);
- prices that operators edit in the ops console;
- prices that can change at any time while existing clients keep theirs (2026-12-06).

Three things stood in the way.

- **Lookup only.** The webhook found a client's plan only from the Price's lookup key. Moving the key to a new Price removes it from the old one, so every existing client's next webhook would have answered `unknown_price` and cleared the plan's lookup key.
- **No setup fee.** Nothing charged the setup fee.
- **Wrong GST setting.** The seeded GST settings row was inclusive.

The project owner decided Q1 to Q9 as recommended on 2026-12-06. This ADR records:

- Q1 to Q3, which change written decisions;
- Q5 to Q9, which fix how the setup fee and old Prices behave.

## Decision

1. **Stripe is the source of what is charged; the database keeps a history (Q1).**
   - Each price change creates a new Stripe Price and moves the plan's lookup key to it (`transfer_lookup_key`).
   - `platform.plan_prices` records every price the console set: key, integer cents, AUD, the Price, the previous Price, a fixed reason and the operator. It is append-only: the platform role has no UPDATE, DELETE or TRUNCATE.
   - The console shows and audits prices from that history.
   - **Sync** compares the history with Stripe and records what Stripe holds. This covers a Price made in the Dashboard, or a save that reached Stripe and then failed in the database.
   - This amends B7: the database now holds amounts as history, and Stripe still decides the charge.
2. **The plan is found from the Price's tag first (Q1).**
   - Every Price the platform uses carries `metadata.ch_plan_key` (`starter`, `growth` or `setup_fee`).
   - `applySubscription` resolves the plan from that tag, then from the lookup key.
   - `plan_lookup_key` is written from the plan row, not from the Price. An unresolved Price leaves it unchanged.
   - A client on an older Price therefore keeps their plan after the key moves.
   - **Change price** stays disabled until **Tag current Prices** has run.
3. **GST is exclusive (Q2, amends B3).**
   - After merge, the operator appends an exclusive settings row from the console, which creates a new exclusive Stripe TaxRate.
   - Each existing subscription moves to it with **Apply current GST settings** on the organisation's billing page.
   - The settings rows stay append-only, so going back to inclusive is a new row.
4. **The production key gains Prices write and Products write (Q3).**
   - The key stays restricted, and every call still comes from the regional service.
   - The project owner changes the key.
   - A6b will add Coupons write.
5. **The setup fee is charged once per organisation (Q5, Q6, Q7, Q8).**
   - **At sign-up:** Checkout adds the fee as a one-time line with its own tax rate, unless `billing_accounts.setup_fee_paid_at` is set. It is charged even during the Starter trial, because Stripe does not apply a trial to one-time items.
   - **Recorded once:** the webhook sets `setup_fee_paid_at` once, from a paid session whose lines include the Price tagged `setup_fee`. A replay keeps the first time.
   - **Not charged again:** adding communities or re-subscribing does not charge it again.
   - **Invoiced clients:** for an organisation whose fee was invoiced by hand, the operator marks the fee paid, with a ticket, before switching it to self-serve.
6. **One open Checkout Session per organisation.**
   - The organisation claims a slot on `billing_accounts` atomically, on the database clock.
   - A session left open by an earlier request is expired before a new one is made.
   - A claim lasts as long as the session it may create (35 minutes), so a timeout, a lost connection or a crash cannot free the slot while a payable session may exist.
   - The claim is released at once only when no session can exist: a failure before Stripe is called, or a definite Stripe refusal. After a create whose outcome is unknown, the claim is kept. After a session is made but not stored, it is released only if the session was expired and the claim is still ours.
   - A session created after its claim was taken over is expired.
   - Before an expired slot is taken over, the session it held is read from Stripe. If that session was paid (its webhook is late), Checkout answers `checkout_open`; if Stripe cannot be read, it answers `503`.
   - A plan Price must be recurring and the setup-fee Price one-time. Tag, Sync and Checkout refuse a Price whose interval does not fit its key, so the fee can never be charged monthly.
   - So the fee cannot be paid twice through two sessions.
7. **Superseded Prices stay active (Q9).** A Price is never deleted or archived in Stripe. A6b moves clients off old Prices.
8. **Every console action is an operator event.**
   - The actions are `price_tag`, `price_create`, `price_change`, `price_sync`, `tax_settings_change`, `tax_rate_apply` and `setup_fee_mark_paid`.
   - Each needs a ticket and the operator's fresh passkey, and is written before the change.
   - Only `platform_admin` holds `ops.billing.edit`. `platform_support` holds `ops.billing.view`.

## Consequences

- **Self-serve sign-up charges the setup fee from day one.** The console replaces the `billing-admin` one-off for prices and GST. The one-off stays for a new environment and its seed.
- **Price changes are safe for existing clients**, as long as the Prices were tagged first.
- **Rollback rule:**
  - After the first **Change price**, do not roll back to a build without the tag lookup. That build finds the plan only by lookup key, so a webhook for a client on an older Price would clear the plan's lookup key.
  - If a rollback is unavoidable, move each lookup key back to the Price most clients are on, in the Stripe Dashboard, before the old build takes traffic (`docs/runbooks/apply-staging-au.md`).
- **The webhook endpoint listens to eight event types**: `STRIPE_WEBHOOK_EVENTS`, adding `checkout.session.expired` and `checkout.session.async_payment_succeeded`. After each apply, the owner compares the Dashboard's list with the constant.
- **Owner steps before the first sign-up with a setup fee:**
  - subscribe the endpoint to the two new events;
  - widen the production key;
  - tag the current Prices;
  - append the exclusive GST row.
- **A rare 35-minute wait.** When Stripe's answer to a create is lost, or a made session cannot be expired, the organisation cannot start another sign-up until that session would have expired (up to 35 minutes). The alternative was a second payable session carrying the setup fee.
- **The fee is recorded from any paid session.** A paid session with a setup fee line records the fee even when the subscription link answers duplicate, because the fee was charged.
- **Long transaction.** A price change holds a platform transaction across at most two Stripe calls, under a per-key lock that never waits. The platform role must have no statement or idle-in-transaction timeout shorter than a minute. None is set today.

## Alternatives

- **Keep B7: read amounts from Stripe each time and store nothing.** Rejected. There would be no record of who set a price or why, and the console could not show history when Stripe is slow.
- **Keep GST inclusive and change owner decision 13.** Rejected by the owner.
- **Keep the production key narrow, and have operators make each Price by hand in the Dashboard and record it with Sync.** Rejected. It is slower and more error-prone, and Sync still covers that path when needed.
- **Charge the setup fee when the trial ends, with a one-off invoice item.** Rejected. It adds a second charging path for no gain the owner wanted.
- **Archive superseded Prices.** Deferred to A6b, which moves clients off them.
