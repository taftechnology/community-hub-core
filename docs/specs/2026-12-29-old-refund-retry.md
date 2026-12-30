# Spec: Retrying an old refund never refunds twice

Slug: old-refund-retry
Status: approved (2026-12-29, Abdus Salam)
Architecture refs: §14.3, §14.5
Roadmap row: none (a fix found by the security review of `commerce`)

## Problem

When staff refund a payment, core writes a waiting refund, asks GivingJar, and notes the answer. If the answer is lost, the refund stays waiting and staff press Refund again. The second request carries the same key, so Stripe doesn't make the refund twice.

Stripe and GivingJar only promise to remember a key for 24 hours. After that, a repeat is a new request. Normally Stripe's own message (`charge.refunded`) has closed the waiting refund long before. But if the refund went through, that message never arrived, and staff retry a day later, a part refund is made a second time. The parish loses the money, and the screen has told staff "It won't be made twice".

This is the same code for gifts, membership payments and shop orders. It has never happened: no parish takes real payments on core yet.

## Scope

In: the retry of a waiting refund, in `modules/features/giving/infrastructure/refunds.ts`, for all three kinds of payment.

Out: closing waiting refunds without staff; following a refund that Stripe accepts and later fails (see Risks); any change to GivingJar.

## Behaviour

- **A waiting refund less than 23 hours old** is retried as today, with the same key.
- **An older one** is checked first. Core asks GivingJar how much of the payment has been refunded.
  - If Stripe's total is at least what core already knew plus this refund, the refund went through. Core marks it done and sends nothing. Staff see the same "Refunded" message as for any refund.
  - Otherwise it didn't go through. Core sends it, with the same key.
  - If GivingJar can't answer, or its answer isn't about a payment that succeeded, nothing is sent and the refund stays waiting. Staff see today's message: the provider did not answer, try the same refund again. The log line for that answer carries the provider's error code, never its words or an id.
- The screens and their words don't change.

"What core already knew" is the larger of Stripe's last reported total and the refunds core has marked done. A waiting refund is never part of it, because the message that would report it also closes it.

Stripe's total counts a refund as soon as it is made, even while Stripe holds it as pending, and drops it if it fails later. Both were seen in Stripe's test mode on 29 December 2026, and so was that a payment still reads as succeeded after a part or a whole refund.

23 hours, counted from when the refund was first asked for, leaves an hour before the earliest moment a key can be forgotten.

## Data

No new table or column, and no migration. A refund closed by the check keeps `checked:` and its own id in place of Stripe's refund id, which core isn't told. When the check closes a refund, the payment's refunded total becomes Stripe's, if that is higher than what core had.

## Rules touched

Money only. The permission, the fresh second factor, the audit entry and what the shop and membership do after a refund stay as they are, and run for a refund closed by the check too.

## Contracts

None change. Core already has `getPayment` (GivingJar's `GET /v1/payments/{id}`), which it uses for monthly gifts. The request carries ids only.

## Risks

- **Two staff retry at once.** Both may find that it didn't go through and both send it. They send the same key within seconds, so Stripe makes one refund.
- **Someone also refunded at least this amount in Stripe's own dashboard, and that message was lost too.** Core takes it for the waiting refund and sends nothing. The total on the screen is Stripe's, so it is right, and staff can still refund the rest.
- **Stripe accepts the refund, core marks it done, and it fails at Stripe later.** The check counts a refund that Stripe still holds as pending, as a normal refund does today. Core then shows money as returned that wasn't. **Accepted**, for the same later chunk as the next one.
- **An earlier refund on the same payment failed at Stripe after core counted it.** Core handles no message about failed refunds, so it still counts the money as returned. Stripe's total is then lower than core expects. If a second refund on that payment goes through, its answer is lost, and staff retry a day later, the check misses it and it is made twice. The payment's own amount is still the most that can ever go back. **Accepted**: it takes three rare things on one payment, and this gap is there today without the first of them. Following failed refunds is a chunk of its own, because the screens would also have to show the money as not returned.

## Laravel parity

None. The old site has no refunds of this kind.

## Out-of-band

Sensitive: payments. It gets the second review. No ADR. Architecture §14.5 gains one line. No staging apply; the next milestone proof covers it.
