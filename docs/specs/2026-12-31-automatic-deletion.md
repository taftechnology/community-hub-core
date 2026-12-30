# Spec: Automatic deletion

Slug: automatic-deletion
Status: draft
Architecture refs: §6.3, §12.3, §12.4; ADR 0020, ADR 0021, ADR 0030, ADR 0031, ADR 0035, ADR 0042, ADR 0047; new ADR 0054; AGENTS.md §1 rules 2, 4 and 5
Row: `Enquiries retention job`, widened to every period that is already decided

## Problem

We promise that personal data goes after a set time, and mostly nothing makes it go.

- A deleted contact, family or life event is to be erased after 30 days. The erasing runs only when somebody opens a contact or family list. A parish that doesn't open one keeps the data, and the screen for a child says "erased after 30 days".
- Enquiries, support requests and certificate requests are to go after 24 months. No code does it.
- The address on an expired invitation goes only when somebody works with an invitation.
- Old newsletter sign-ups and broadcast recipients are cleared by the broadcast sender, so not at all while broadcast email is switched off, as it is in production.
- Old sign-in codes and email changes are never deleted.

## Scope

In: one timer in the regional service that deletes, in every community, what has passed the period in the table below.

Out, because nobody has decided the period:

- The audit log, sessions and sign-in events, and usage counts.
- Volunteers' check records: a lawyer has to say (ADR 0051).

Out for other reasons:

- Gifts, membership payments and shop orders after 7 years. The first one made here reaches that age in 2033.
- Legal holds and privacy-request tracking (§12.4). No one has asked for a hold; the switch below stops everything if one is needed first.
- Data brought over from the old site. The migration chunk decides which old enquiries to bring: anything older than 24 months would be deleted on the first night.

## Behaviour

| Data                                                       | Deleted                                                     | Decided                 |
| ---------------------------------------------------------- | ----------------------------------------------------------- | ----------------------- |
| Hidden contacts, families and life events                  | 720 hours after they were deleted, with life events' photos | ADR 0020, ADR 0021      |
| Enquiries, with a child's key and attachments              | 24 months after they arrived, read or not                   | Forms and Enquiries, Q6 |
| Support requests, with their messages                      | 24 months after they were closed. An open one stays         | ADR 0031, O3            |
| Certificate requests, with their key and PDF               | 24 months after they were completed, rejected or cancelled  | R1 below                |
| Invitations                                                | The address when it expires; what is left 30 days later     | User invitations        |
| Broadcast recipients, newsletter and push rows             | As today: 1 year, 7 days or 30 days                         | ADR 0047, ADR 0048      |
| Files of deleted records, and uploads that were never used | At the next pass. Unused uploads after 24 hours             | ADR 0025                |
| Sign-in codes and email changes                            | 30 days after they expired                                  | R4 below                |

- The timer runs once an hour. A record goes within about an hour of its time, or later if the service was down. It is caught up at the next pass.
- It works in every community, also one that is suspended, read-only or without the module in its plan (R2).
- What the purge of contacts and families skips today, it still skips: a contact with a sign-in or a live invitation, a child's only guardian, and a family with a child. Such a record alone doesn't keep a community on the timer's list.
- Staff see it coming (R3):
  - Enquiries: "Enquiries are deleted 24 months after they arrive. Export them if you need to keep them longer."
  - Certifications, requests: "Requests are deleted 24 months after they are closed."
  - Help & Support: "Requests are deleted 24 months after they are closed."
- Opening a contact or family list no longer erases anything. The timer is the one place that does.

## Data

No new table or column. Migration 0081 adds two functions and one grant:

- `app.due_retention_communities(p_limit, p_after)`: organisation and community ids that hold something past its time. Ids only.
- `app.purge_closed_support_requests(p_limit)`: the `app` role has no `DELETE` on these two tables, and keeps none.

- `DELETE` on `identity.email_changes` for the identity role, which it was refused until a period existed (ADR 0030).

Both functions are `SECURITY DEFINER` with a fixed `search_path`, like the ones beside them. Enquiries and certificate requests are deleted by the `app` role under RLS, as when staff delete one.

## Rules touched

- **Tenancy.** The timer finds communities by id, then works inside one community's scope at a time.
- **Children.** A child's enquiry goes with its key. Its attachment is an object under the bucket's key, so it is deleted at once, and its old version goes after 30 days (AGENTS §1 rule 4).
- **Audit.** One row for each batch in each community, with the kind and the ids, by the system.
- **Logs.** Counts and error classes only.
- **Entitlements and permissions.** None apply: no person starts it.
- **Switch.** `RETENTION_JOB_ENABLED`, on in staging and production. Turning it off stops all of it.

## Contracts

No route, event, permission, or website collection, island or block. One Terraform variable, `retention_job_enabled`, true by default. No new AWS service and no billed resource.

## Risks

- **Deleting something too early.** It can't be undone except from a backup, and production keeps those for 7 days. Every period has a test on both sides of its edge, a test that an open or reopened record stays, and one that another community's records stay.
- **Deleting a lot at once.** At most 50 of a kind in one transaction, and 500 of a kind in one community in a pass. The rest waits for the next pass.
- **Files left behind.** A file is marked discarded in the same transaction as its record. A community with a discarded or abandoned file counts as due by itself, so a failed deletion is tried again at the next pass. That includes the attachments on the enquiries of an erased contact, which the contact list's sweep collects today.
- **A backlog on the first night.** Records past their time may already be waiting. The runbook reads the counts before the switch goes on where there are real people.
- **Two copies of the service.** Rows are locked and skipped, so both can run. A record is deleted and audited once.
- **A slow pass.** It holds one database connection, one community at a time, and stops between batches when the service stops.

## Laravel parity

The old site deletes nothing of this by itself.

| Laravel                                                    | Core                                                |
| ---------------------------------------------------------- | --------------------------------------------------- |
| Enquiries and certificate requests stay until staff delete | Changed: 24 months (decided earlier; R1)            |
| A deleted contact or family is gone at once                | Changed earlier: 30 days to restore, then erased    |
| No words about how long anything is kept                   | Changed: one line on each of the three screens (R3) |

## Out-of-band

ADR 0054. §12.4 says that schedules are EventBridge; every timer built so far runs in the service, so the text is corrected. No legal sign-off for the periods in the table: they were decided earlier. The periods left out need a lawyer or the project owner before the first real parish, with the other open questions.

Treated as sensitive: children's data, authentication rows, and deletion that can't be undone. It gets the second review.

Staging: the milestone proof after the one that is ready now.

## Decisions for the project owner

- **R1. Certificate requests go 24 months after they are closed.** The Certifications spec left this for you to confirm. Recommended: the same as support requests. The certificate itself is with the person who asked.
- **R2. A suspended or read-only community's data goes too.** Recommended: the people in it were promised a time, and a parish that stopped paying shouldn't keep their data longer. Today a read-only community's deleted contacts wait, and ADR 0014 asks every background job to stop there. It also says that data is never deleted for non-payment. This keeps that promise: nothing goes sooner because a parish stopped paying. If you'd rather keep the rule as it is, the timer skips read-only communities until they pay again.
- **R3. Staff are told on the three screens.** Recommended: nobody should be surprised by a missing enquiry.
- **R4. Sign-in codes and email changes go after 30 days.** Recommended: they are of no use after an hour, and 30 days leaves time to look into a problem.
