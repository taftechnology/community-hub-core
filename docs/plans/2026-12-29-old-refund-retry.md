# Plan: Retrying an old refund never refunds twice

Spec: docs/specs/2026-12-29-old-refund-retry.md
Status: approved (2026-12-29, Abdus Salam)

No migration. Every task starts with its failing test.

## Tasks

### 1. Check an old waiting refund before sending it again

- `modules/features/giving/infrastructure/refunds.ts`: `RefundProvider` gains `getPayment`; `runRefund` checks a waiting refund that is 23 hours old or more, outside any transaction, and closes it through the same last step as an answered refund.
- The provider types that name their methods gain `getPayment`: `DonationProvider` in `modules/features/giving/infrastructure/donations.ts`, and the `Pick`s in `apps/api/src/shop-routes.ts` and `apps/api/src/memberships-routes.ts`. `apps/api/src/index.ts` already passes the whole provider.
- Tests in `apps/api/src/giving-donation-routes.integration.test.ts`, with one case each in the shop's and the membership's route tests: just under 23 hours, no check and the same key; at 23 hours and covered, nothing sent, the row done, the audit entry written; Stripe's total higher than core's sum, and the payment takes Stripe's; not covered, sent with the same key; covered by a total that already held an earlier refund; the check fails, or answers for a payment that didn't succeed, nothing sent and the row still waiting; a whole refund and a part refund; a held shop order whose waiting refund is closed by the check becomes cancelled.
- The fake GivingJar in these tests must answer the payment lookup, and forget a key after 24 hours of the test's clock, so the first test shows the second refund being made before the fix.
- Rule: no refund is sent for an old waiting row without an answer from the check.

### 2. Documents

- `architecture.md` §14.5, one line. `docs/roadmap.md`: the follow-up note, and the snapshot is unchanged because this is not a roadmap row.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                         | Change that must make a test fail           |
| ----------------------------------------------- | ------------------------------------------- |
| An old waiting refund is checked first          | Drop the check                              |
| The limit is 23 hours                           | Make it 25                                  |
| Covered means what core knew plus this refund   | Compare with this refund alone              |
| A failed check sends nothing                    | Carry on to the refund when the check fails |
| The total becomes Stripe's when it is higher    | Use core's own sum                          |
| The retry keeps its key                         | Give the retry a new refund id              |
| A refund closed by the check is audited as made | Skip the last step's hook                   |

## Rollback

Put the version before back. No data changes shape: a refund closed by the check is an ordinary done refund.

## Checks

The giving, commerce, membership and API suites, `pnpm gate`'s static checks, one independent check and a separate second review. No staging apply.
