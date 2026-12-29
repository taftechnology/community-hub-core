# Plan: Membership

Spec: docs/specs/2026-12-27-membership.md
Status: approved (2026-12-27, Abdus Salam)
Slug: membership

Each task is one commit, test first. Existing code to follow: Volunteers for the module, routes, timer and screen (`modules/features/volunteers`, `apps/api/src/volunteers-routes.ts`, `volunteer-reminder-timer.ts`, `apps/admin/src/volunteer*.tsx`); All Contacts for paging and search (`modules/core/people/infrastructure/list-persons.ts`); Groups for choosing a contact; Broadcast Messages for the pace, the daily limit and the RSVP audience; 0072 and 0073 for the migrations.

## Tasks

### 1. Tables, permission and activity kinds

- New module `modules/features/membership`: schema, manifest (feature `module.membership`, permission `membership.manage`, data classes).
- `membership.manage` in the three permission lists, held by the three admin roles; `module.membership` in the capabilities answer.
- `core/people`: activity kinds `membership_added`, `membership_renewed`, `membership_expired` and `membership_status_changed`, with `detail` `{ membershipId, planName, status? }`, in the database check, `db/schema.ts`, `activity.ts` and `packages/contracts/src/people.ts`.
- Migration 0074, generated and then finished by hand: five tables; composite foreign keys with the community between them; the key to `app.persons` on `(org_id, id)`, `ON DELETE RESTRICT`; unique membership and invoice numbers, unique plan names among plans not deleted, unique `(term_id, kind)` and `(membership_id, starts_on)`; checks for type, status, kind, price, `ends_on >= starts_on`, and "a year start and a part-year price only on an Annual plan"; `UPDATE` by column; the trigger `memberships_visible_adult`, as `volunteers_visible_adult` in 0072, because the key to `app.persons` does not name the community; `custom_role_permissions_permission`, `person_activity_kind` and the two broadcast audience checks dropped and added again with the new values, `members` with no ids, as 0072 does it (the activity check `NOT VALID`, then validated); `app.due_membership_communities`, as `app.due_volunteer_communities`, with its own definer read policy on each table it reads. The function is wider than the emails: an active membership whose last term ends from 9 days ago to 32 days ahead by UTC, or an email that waits. The service decides by the community's own day and hour.
- Tests: RLS and FORCE RLS; cross-community keys refused; a contact of another community in the same organisation, a child and a deleted contact refused by the database; each check, and that each widened check matches its TypeScript list; which roles hold the permission.

### 2. When the contact goes

- Migration 0075 redefines `app.purge_deleted_persons` and `app.self_delete_member` from their text in 0073, with the same signatures. Emails, terms and memberships are deleted, in that order, before the delete from `app.persons`. In self-deletion this covers the adults who go with the caller.
- Tests: both paths, with several memberships and terms, and a sweep that holds a member and a non-member; another community's member is untouched; the existing tests of both functions pass unchanged.

### 3. Plans, prices and memberships in the module

- `domain/`: plan and membership field rules, `joinTerm(plan, startsOn)` and `renewalTerm(plan, startsOn)` (dates and cents), `statusOf(membership, lastTerm, today)`, allowed status changes, the fill-ins. No framework code.
- `infrastructure/`: plans (list with active counts, create, update, delete, the limit of 50 under a lock); memberships (list, cards, read, create, update, renew, status, delete); the community's `membership_settings` row is locked first by create, renew, activate and edit, so numbers and the "one membership of a plan" rule hold under two requests at once; notes sealed under the community key. Create, renew, activate and make inactive write the activity line in the same transaction.
- Tests: both term functions for 29, 30 and 31 January, 29 February, 31 December, each month against each year start, half a cent, A$0; the last day is Active and the next is Expired, in two time zones; a changed plan leaves old terms alone; each refused status change; a second membership of one plan by create, renew, activate and edit; two creates at once get two numbers, and two of one plan make one membership; an edit whose start is inside an earlier term; activating after the term has ended; a past and a future start, and one more than a year ahead; a renewal onto another plan; a term already ended when added writes no Expired line; which activity line each action writes; a renewal inside a term, a second future renewal, a draft or deleted plan; an edit of the notes only leaves the amount alone; search by name, number and email; a hidden contact is not listed, counted or found; notes unreadable in the table; audit rows with ids only.

### 4. Routes

- Contracts in `packages/contracts/src/memberships.ts` and `apps/api/src/memberships-routes.ts`: twelve of the seventeen routes (members and plans), entitlement first, then permission. The five for the email log and templates come with task 5. `create` also checks `people.view`, and answers one 409 for a contact that is a child, deleted or of another community.
- Every list that names routes: the snapshot, the billing table and count, the second-factor gate and the write routes of the billing guard.
- Tests: each route without the entitlement, the permission, in a read-only community and from another community; no support session; an amount in the body is refused; a start more than a year ahead is refused; `/update` sets the member's own email switch; `no-store`.

### 5. The emails to members

- `modules/features/membership`: queueing a welcome in the same transaction as create and activate; finding the due renewal and expired emails; claim, finish, fail and skip; noting an expiry with its activity line, also for a member who gets no email.
- `apps/api/src/membership-email-timer.ts` and `mail/ses-membership.ts`: 15 minutes and 5 tries as for Volunteers; the 8:00 rule for renewal and expired only, never for the community as a whole; the keys asked are `module.membership` alone; while the brake holds, an email waits and no try is counted; the pace (`BULK_MAIL_PER_SECOND`) and the shared `SendBrake` of Broadcast Messages; `readMailableAddress` just before each send; the community's name, reply address and postal address as in Broadcast Messages; the closing line from the spec in both forms, with and without a general email, on test emails too.
- The five routes `/emails/list`, `/emails/remove`, `/templates/list`, `/templates/save` and `/templates/test`, with the same rules, lists and tests as task 4, and "Send the welcome email" on `/create` and `/status`.
- An expiry is noted and its email queued in one transaction, from 8:00. `expired_noted_at` means "dealt with", and a term already ended when added has it from the start, so it gets neither the line nor the email.
- `/templates/test` sends through the same mailer to the caller's own address, and answers 503 while emails are off or the brake holds.
- `MEMBERSHIP_EMAILS_ENABLED` and `membership_emails_enabled` in `infra/`, with the asserts run in a scratch probe first.
- Tests: each window on its edge days (31, 30 and 0 days left, 6 and 5 for a short term, 1, 7 and 8 days after); one row a term and kind over two passes and two timers; renewed, Pending, Inactive, hidden, inactive contact, no address; a template switched off; the closing line in both forms; the edited text is used, and a fill-in is never read twice; a welcome queued at 21:00 goes at once; a welcome older than 48 hours; the member's own switch; a pass at 21:00 UTC, when Sydney is already on the next day; an address inside a mail service's error is neither stored nor logged; the read-only, suspended and missing-plan communities, and one that comes back; the brake holds; one community's failure doesn't stop the others; no name, address or number in a log.

### 6. "Active members" in Broadcast Messages

- `activeMemberIds(tx, { personId? })` in the membership module's `public/`; the audience `members` in the communications domain, `resolveAudience`, the contracts, the routes and the history. The sender asks the plan for `module.membership` too, and checks each person again before their email. The new member port, which the shared type then requires, is wired in `apps/api/src/audience-members.ts`, `broadcast-sender.ts`, `push-sender.ts` and `index.ts`. Messages only: an announcement, by email or push, can't have this audience, as with `event_rsvps`.
- Tests: Active only, by today's date; a person with two memberships gets one email; an unsubscribed member gets none; a membership that ends between scheduling and sending; without `module.membership`; an announcement and a push with `members` refused by the contract and the database; the existing audiences unchanged.

### 7. The Membership screen: members and plans

- `apps/admin/src/membership*.tsx`: the tabs, the list, add, edit with "Send membership emails", renew, one member, plans and the plan form. Navigation, role labels, capabilities and activity lines.
- Tests as Volunteers task 7: each state, focus, labels, the confirm steps, and the quote refreshed when the plan or date changes.

### 8. The Membership screen: emails, templates and "Email members"

- The log, the templates with the switch and the test, and the compose page's "Active members" audience.
- Then the browser check of the whole screen at 1440, 768 and 390 pixels, light and dark.

### 9. Tables for joining and paying online

Tasks 9 to 13 are the spec's section "Joining and paying online", approved on 2026-12-27.

- Migration 0076: `membership_payments`, `membership_subscriptions`, `membership_settings.prices_include_gst`, and `payments_purpose` widened to `membership`. The keys to memberships and terms are `ON DELETE SET NULL` on that column only, so the functions of 0075 need no change.
- `app.due_membership_communities` also answers a community with a repeat to cancel, a receipt to send or an unpaid request older than 7 days.
- Two triggers on the database's side of "Every way out stops the repeating payment": a repeat that loses its membership, and one whose member's contact is hidden, are marked for cancelling. Restoring the contact doesn't clear the mark.
- Tests: RLS and FORCE RLS; cross-community keys; both erasure paths leave the payment and its record, linked to nobody, and the repeat marked for cancelling.

### 10. The ledger takes a second purpose

- `modules/features/giving`: a pending payment can be opened for `membership`; the ledger reads `purpose` with the payment and branches before every donation lookup and before the paid hook: session, paid, later-payment, failed-invoice and subscription events of a membership go to a port, in the same transaction. The port also answers for a subscription id the ledger doesn't know. An amount that differs goes to the port as well as to `review`. A gift's path doesn't change. `packages/payments`: `kind` on a checkout, in the request only for a membership.
- Tests: every existing giving, webhook and receipt test passes unchanged; a membership payment is in no donation list, campaign total, export or finance figure; a wrong amount, a replay, another community's reference; events in either order; a refund and a dispute; a paid membership adds no `giving_receipts` row and leaves the gift receipt number alone; a gift's request to GivingJar has no `kind`.

### 11. Joining

- `modules/features/membership`: opening a request, finishing a paid one, renewing by payment, "Needs attention", repeats, erasing what was never paid. `apps/api/src/memberships-public-routes.ts` and `membership-join.ts`, sharing `resolveContactIn`, Turnstile, the origin rule and the limiter with giving and forms. `resolveContactIn` gains the source `membership`.
- Linking a repeat to a membership, by a payment or by staff, locks the contact's row first and marks the repeat for cancelling if the contact is hidden: the trigger of task 9 only sees the moment of hiding.
- Tests: each step in order, and what each refusal writes (nothing); an amount in the body; the public list by an allow-list, with a draft plan and a member as must-fail fixtures; the matching cases (new, known, deleted, a child's, two people, already a member in each status, part-year); a finish that fails leaves the payment unrecorded, and the retry completes it; two deliveries at once make one membership; two sessions for one person both paid, once and repeating; a plan changed, unpublished and deleted, a read-only community and each switch off between opening and paying; an amount that differs; repeat terms from 29, 30 and 31 January over a year; the 3 days after a term, with the payment and without; a payment for a membership that is gone; a missing and a foreign website; an event that can't be placed is answered with an error, and a gift's is answered as before; without payments, a Pending member; answers that don't tell a member from a stranger; no name, email or phone in a log or in a call to GivingJar.

### 12. Refund, cancel, receipts and cleaning up

- The staff routes of the spec's Contracts, with the fresh second factor on refund and cancel. The timer of task 5 also sends waiting receipts, repeats a cancel until GivingJar confirms it, and erases unpaid requests after 7 days.
- **Finishing a request by hand.** Staff choose a visible adult contact. With no membership of the plan, it becomes an Active one with the dates paid for. With one that is Active, Expired or Inactive, the term is added: on its own dates when they start after the last term, or following the last term when it is a full one. A Pending membership, a term that hasn't started and a part-year term that would overlap are refused, and staff delete the Pending one or refund. The repeat is then linked, or marked for cancelling when the membership has one already, and its later payments that were waiting are placed in order.
- **A request that is refunded whole, or removed, stops its repeat too**, so nobody is charged on after the money went back. A refund in Stripe's dashboard leaves the request listed, and staff can then remove it. Its payment's record stays.
- **Cancelling** asks GivingJar first and writes after. Make inactive and Delete check that they are allowed, cancel, and then change the membership. The repeated cancel runs in a timer of its own, whatever the package, the switches, read-only or suspension say, so a slow provider doesn't hold up emails.
- **Erasing keeps a stub.** Deleting the whole request would make a paid event that comes after day 7 fail for ever: the money would be listed nowhere and a repeat never stopped. So the row is replaced, in one transaction, by one with the same id and no name, email, phone or notes (0076 lets both name and email be null, together). The app role still can't update a name or email. Paid later, it goes to "Needs attention" and its repeat is recorded. Finished by staff, it gets no receipt, because it has no address.
- `membership_payments_enabled` in `infra/`, probed first.
- Tests: refund without `giving.refund`, without a fresh factor, whole, part and too much; cancel by staff, by Make inactive, by Delete, by a deleted contact and by both erasure paths; GivingJar failing and then answering; the receipt with and without GST, ABN and repeat; day 7 and day 8 of an unpaid request, and a paid one that stays.

### 13. The screens for online payment

- "Needs attention", how a term was paid, refund, cancel, receipt again, and the GST switch. Then the browser check again.

### 14. Documents

- `architecture.md` (§9; the Spam Act row; §11.3; §12.1; §12.4: the two lists of what is erased), the staging runbook's rollback note, `docs/roadmap.md` (this row done) and `docs/work-split.md` (A12, and C5's wait for it).

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                                              | Change that must make a test fail         |
| -------------------------------------------------------------------- | ----------------------------------------- |
| Routes need `membership.manage`                                      | Drop the permission check                 |
| Routes need `module.membership`                                      | Drop the entitlement check                |
| Adding a member needs `people.view`                                  | Drop that check                           |
| No route is open to a support session                                | Add one to the list                       |
| Staff write nothing in a read-only community                         | Mark one write route as a read            |
| Every answer is `no-store`                                           | Drop the header                           |
| The server works out the amount                                      | Accept an amount from the body            |
| A start date is at most a year ahead                                 | Drop the upper limit                      |
| Each email says how to stop them                                     | Leave out the closing line                |
| Only a visible adult of the community is a member                    | Drop the trigger                          |
| Notes are encrypted                                                  | Store them clear                          |
| One email for each term and kind                                     | Drop the unique key                       |
| An email goes only to the contact's present address                  | Read the address when queueing            |
| The daily limit keeps room for sign-in codes                         | Skip the brake                            |
| The member's own switch stops all three emails                       | Skip it when finding due emails           |
| No answer of the mail service is stored                              | Write the error's text to `reason`        |
| Emails are off unless switched on                                    | Default the variable to true              |
| A test goes to the caller only                                       | Take the address from the body            |
| A message to members respects unsubscribe                            | Skip the block list for `members`         |
| Erasing a contact erases their memberships                           | Drop the block from each function         |
| Only Stripe's confirmed payment makes a member                       | Finish the request on the return page     |
| A membership payment never counts as a gift                          | Drop the purpose from one query or branch |
| Refund needs `giving.refund` and a fresh factor                      | Drop each check                           |
| Cancelling needs a fresh factor                                      | Drop it                                   |
| Every way out stops the repeating payment                            | Skip the cancel for one of them           |
| GivingJar gets nothing about the person                              | Send the name in the description          |
| The public list shows published plans only                           | Drop the status from the query            |
| The form's answer is the same for a member                           | Answer 409 for an existing member         |
| Joining needs the 18 tick, Turnstile, a listed website and the limit | Drop each check                           |
| Public routes need `module.membership`, paying also `module.giving`  | Drop each check                           |
| One repeating payment for a membership                               | Drop the unique key                       |
| "Needs attention" never says why a contact can't be matched          | Add the reason to the answer              |
| A payer's details are encrypted                                      | Store one clear                           |
| Online payment is off unless switched on                             | Default the variable to true              |
| Organisation and community are in every query                        | Drop the community from one `where`       |

## Migration wave

Expand only. 0074 adds tables and widens checks. 0075 replaces two functions; they still do all they did, and the deployed service can call them. 0076 adds two tables and a column, and widens one check.

## Rollback

First, with this version still running: the project owner applies `membership_payments_enabled = false`. Then cancel every repeating payment, and wait 3 days for payments already started, because the older service ignores what Stripe sends for them. Then deploy the version before. The tables stay unused and no email goes out. The two functions keep working. Before that, take `membership.manage` off custom roles, and delete or stop any scheduled message to members, which the older sender doesn't know.

## Checks

`pnpm gate`, the membership, people, communications, access, contracts, db, API and admin suites, `terraform test`, the browser check, one independent check and a separate second review. No staging apply.
