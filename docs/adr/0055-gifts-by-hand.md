# ADR 0055: Gifts by hand in the payment ledger, and how a donor is linked

- Status: accepted (2026-12-31, Abdus Salam)
- Date: 2026-12-31
- Spec: docs/specs/2026-12-31-gifts-by-hand.md
- Plan: docs/plans/2026-12-31-gifts-by-hand.md
- Amends: architecture §12.2.1 (`donations.donor_person_id`), [ADR 0020](0020-contact-deletion-definer-purge.md) and [ADR 0040](0040-member-self-deletion.md) (what an erasure changes)

## Context

The ledger holds payments that came through GivingJar. Parishes also receive cash, cheques and bank transfers. Every total, list and export reads the ledger. The architecture planned a blind index for a donor's link to a contact, before any module linked people.

## Decision

1. **A gift added by hand is a payment with the provider `manual`,** and a donation like any other. It has no provider account and never leads to a call to GivingJar or Stripe. It is paid when it is made, and can't be refunded.
2. **It is dated on the day it was received.** Who added it, and when, are kept beside it.
3. **One series of receipt numbers** for all gifts, without gaps, also for receipts that are printed.
4. **A gift added by hand isn't edited.** It is deleted, which hides it and keeps the row, and added again.
5. **The link to a contact is the contact's id, in clear,** in `donations.person_id`. Staff choose it. Only the payments of one repeating gift share it without being asked. It is an adult of the same community. Erasing the contact clears it and the note, and keeps the gift for its 7 years. The gift, and every payment of the same repeating gift, is then marked `donor_erased`. A marked gift is no longer matched by its address: not in another member's giving history, not in "Also the other gifts from this email address", and not on a statement by address. Its own statement asks staff to link it to a contact first, because several erased donors can share an address. Before, the link kept it from them, and erasing would have shown it.
6. **A yearly statement repeats receipts.** It isn't stored, has no number and replaces nothing.

## Consequences

- One table answers every question about money, so no total needs two sources.
- Code that expects a provider account must allow for none.
- A reader of the database alone can tell which gifts belong to one contact, and not who that is.

## Alternatives considered

- **A table of its own for gifts by hand.** Rejected: each total, list, filter and export would join two sources.
- **A blind index for the link.** Rejected: it protects an id that says nothing by itself, and the erasing functions couldn't clear it.
- **Linking by email automatically.** Rejected: families share addresses, and a child's record can hold one.
