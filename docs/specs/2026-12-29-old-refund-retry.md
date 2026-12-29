# Spec: Retrying an old refund never refunds twice

Slug: old-refund-retry
Status: draft
Architecture refs: §14.3, §14.5
Roadmap row: none (a fix found by the security review of `commerce`)

## Problem

When staff refund a payment, core writes a waiting refund, asks GivingJar, and notes the answer. If the answer is lost, the refund stays waiting and staff press Refund again. The second request carries the same key, so Stripe doesn't make the refund twice.

Stripe and GivingJar only promise to remember a key for 24 hours. After that, a repeat is a new request. Normally Stripe's own message (`charge.refunded`) has closed the waiting refund long before. But if the refund went through, that message never arrived, and staff retry a day later, a part refund is made a second time. The parish loses the money, and the screen has told staff "It won't be made twice".

This is the same code for gifts, membership payments and shop orders. It has never happened: no parish takes real payments on core yet.

## Scope

In: the retry of a waiting refund, in `modules/features/giving/infrastructure/refunds.ts`, for all three kinds of payment.

Out: closing waiting refunds without staff; a refund that Stripe accepts and later fails; any change to GivingJar.

## Behaviour

- **A waiting refund less than 23 hours old** is retried as today, with the same key.
- **An older one** is checked first. Core asks GivingJar how much of the payment has been refunded.
  - If Stripe's total is at least what core already knew plus this refund, the refund went through. Core marks it done and sends nothing. Staff see the same "Refunded" message as for any refund.
  - Otherwise it didn't go through. Core sends it, with the same key.
  - If GivingJar can't answer, nothing is sent and the refund stays waiting. Staff see today's message: the provider did not answer, try the same refund again.
- The screens and their words don't change.

"What core already knew" is the larger of Stripe's last reported total and the refunds core has marked done. A waiting refund is never part of it, because the message that would report it also closes it.

23 hours, counted from when the refund was first asked for, leaves an hour before the earliest moment a key can be forgotten.

## Data

No new table or column, and no migration. A refund closed by the check keeps `checked:` and its own id in place of Stripe's refund id, which core isn't told. The payment's refunded total rises to Stripe's.

## Rules touched

Money only. The permission, the fresh second factor, the audit entry and what the shop and membership do after a refund stay as they are, and run for a refund closed by the check too.

## Contracts

None change. Core already has `getPayment` (GivingJar's `GET /v1/payments/{id}`), which it uses for monthly gifts. The request carries ids only.

## Risks

- **Two staff retry at once.** Both may find that it didn't go through and both send it. They send the same key within seconds, so Stripe makes one refund.
- **Someone refunded the same amount in Stripe's own dashboard, and that message was lost too.** Core takes it for the waiting refund and sends nothing. The total on the screen is Stripe's, so it is right, and staff can still refund the rest.
- **An earlier refund failed at Stripe after core counted it.** Stripe's total is then lower than core knew, and the check could miss a refund that went through. Both a failed card refund and two lost messages are needed. Accepted.

## Laravel parity

None. The old site has no refunds of this kind.

## Out-of-band

Sensitive: payments. It gets the second review. No ADR. Architecture §14.5 gains one line. No staging apply; the next milestone proof covers it.
