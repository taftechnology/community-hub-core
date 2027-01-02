# ADR 0054: One timer deletes what has passed its time

- Status: accepted (2026-12-31, Abdus Salam)
- Date: 2026-12-31
- Spec: docs/specs/2026-12-31-automatic-deletion.md
- Plan: docs/plans/2026-12-31-automatic-deletion.md
- Amends: [ADR 0014](0014-platform-billing-state.md) (point 7: this job doesn't stop at a read-only community), [ADR 0020](0020-contact-deletion-definer-purge.md) and [ADR 0021](0021-family-deletion-household-key-purge.md) (what starts a purge), and [ADR 0026](0026-community-memberships-and-session-record.md) (how long a sign-in code's row stays)
- Amended by: [ADR 0056](0056-deleted-lists.md) (six more kinds: notices, bulletins, events, records, volunteers and forms, 720 hours after staff delete them)
- Related: [ADR 0031](0031-support-requests.md), [ADR 0035](0035-child-form-submissions.md), [ADR 0042](0042-certificate-requests.md), [ADR 0047](0047-announcement-email-and-newsletter-consent.md), architecture §12.4

## Context

Each feature set its own period and left the deleting to a job that didn't exist. Contacts and families are erased when staff open a list, because there was no timer in the service then. There are eight now.

## Decision

1. **One timer in the regional service,** once an hour, for every decided period. Not EventBridge: the service's own timers are how all other background work runs, and a second scheduler is a second thing to watch.
2. **It finds communities through a definer function that returns ids,** then works in one community's scope at a time, in small batches.
3. **It doesn't ask whether the community is suspended, read-only or entitled.** The period is a promise to the person in the record. ADR 0014's "never deleted for non-payment" still holds: nothing goes sooner because a client stopped paying.
4. **The list routes stop erasing.** One place decides, and a read of a list only reads. The Deleted lists show what can still be restored, so a contact or family leaves them after 720 hours. One that the purge has to skip, such as a contact who has a sign-in, is then in no list, and goes in the first pass after the reason ends.
5. **Each batch of a community's records writes an audit row with ids,** in the transaction that deletes. Codes, addresses, message recipients and stored files belong to no record by then, and only their number is logged.
6. **A switch, on by default,** stops the timer. An expired invitation's address is still erased at the next invitation action, as before.
7. **No period, no deletion.** Audit, sessions, usage counts and volunteers' checks stay until somebody has decided.

## Consequences

- A mistake here deletes in every community. The periods are written once, and each has a test on both sides.
- An export is the only way to keep an enquiry longer than 24 months.
- A legal hold can't be placed on one record yet.

## Alternatives considered

- **EventBridge starting a task.** Rejected for now: a new schedule, role and task definition for work of a few seconds.
- **Keep erasing from the lists.** Rejected: a parish that doesn't open them never erases.
- **Partition tables by month and drop them.** Rejected: the rows are few, and files and keys have to go with them.
