# ADR 0036: Special pricing and price moves through Stripe subscription schedules

- Status: accepted (2026-12-15, Abdus Salam, project owner)
- Date: 2026-12-15
- Spec: docs/specs/2026-12-15-ops-special-pricing.md
- Plan: docs/plans/2026-12-15-ops-special-pricing.md
- Amends: architecture §10.2 and §14 (a pointer); builds on [ADR 0030](0030-plan-prices-and-setup-fee.md)

## Context

The project owner decided this ADR's approach (E2) on 2026-12-15, in place of the A6a spec's "applied by a job" for S10. Earlier, the project owner decided on 2026-12-06 that existing clients keep their price until an operator moves them, with notice, and that one client can get special pricing. On 2026-12-15 the owner accepted S1 to S11. Three of those decisions need something to happen on a future date:

- **S4:** a price move starts no sooner than 30 days after its notice.
- **S5:** a discount starts at the first paid invoice, after any trial.
- **S10:** a special price can start on a date the operator sets.

The regional service has no scheduler. Architecture §6 says SQS and EventBridge arrive "when the first job needs them", and ADR 0014 rejected a scheduled job for the grace period.

## Decision

1. **Stripe schedules future billing changes.** Community Hub writes each one as a Stripe subscription schedule phase, created from the subscription, and Stripe applies it on its date. No EventBridge rule, queue or worker is added.
2. **One open change per organisation**, as a special price or a price move. A schedule then holds at most the current phase, the next one and, for a custom price over a set number of months, one return phase. Its last phase lasts one billing period with `end_behavior: release`, so Stripe releases it when that phase ends. The webhook or the reconcile route then clears the stored id.
3. **Only Community Hub's own schedules are edited or released.** It knows them by a `ch_managed` metadata marker, or by the schedule id stored on the billing account (which is recorded the moment Stripe creates the schedule, before the marker is written). A schedule set in the Stripe Dashboard blocks changes until it is removed there.
4. **Quantity and tax rate changes** go through the schedule while one is attached, so a later phase can't restore an old value.
5. **Discounts are Stripe coupons**, one per special price, limited to the plan Products. They never apply to the setup fee. A custom price is a Stripe Price for that client on the plan Product.
6. **Notices are email** through SES from the regional service, to the organisation's `billing.manage` holders. The 30 days count from a successful send. A move or early ending is refused if no notice can be sent. For a time-limited special price, the email sent when it is set is the notice for its end (E1).
7. **Moves start on a billing date**, with no proration. On-date special prices start on the operator's date, with Stripe's usual proration. (Amended below on 2026-12-30: a percentage or an amount off starts with a bill.)

## Consequences

- No new AWS resource or cost. A future need for a regional scheduler is unaffected and will still be decided when it arrives.
- Each change's timing is whatever Stripe applies, and the webhook records it (`customer.subscription.updated`). If Stripe fails to apply a phase, the subscription keeps its old price, which costs the client nothing. The reconcile route shows the drift.
- The production restricted key needs Coupons write and Subscription schedules write.
- Operators must not add schedules in the Stripe Dashboard to clients who have a Community Hub change open. The runbook says so.

## Amendment, 2026-12-30: a discount starts with a bill

A percentage or an amount off that starts on a date inside a billing period starts with the first paid bill on or after that date. Nothing is given back for the days before that bill (project owner). Stripe's test sandbox showed that it credits no part period for a coupon, because the plan's price doesn't change. A custom price is a price change, so Stripe credits the part period as before. Both then run for their full number of months.

The alternative was a credit of our own for the part period: new payment code for a few days' discount.

## Alternatives

- **An EventBridge Scheduler rule and a job in the regional service.** This would add a new AWS service and something to operate. Stripe would still need a change at a billing boundary to avoid proration, which a schedule does natively.
- **Applying changes when the client next signs in.** A client who never signs in would never move, and a webhook-free path would drift.
- **Amount-off coupons for custom prices.** A custom price per community would need a new coupon on every quantity change.
