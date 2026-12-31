# Plan: Gifts by hand, donors as contacts, and the yearly statement

Spec: docs/specs/2026-12-31-gifts-by-hand.md
Status: approved (2026-12-31, Abdus Salam)
Slug: gifts-by-hand

Each task is one commit, test first. Existing code to follow: `modules/features/giving/infrastructure/ledger.ts`, `donations.ts` and `receipts.ts`; the adult trigger and contact picker of Volunteers (0072) and Membership; the printed page of the shop's orders if there is one.

## Tasks

### 1. The columns and the two functions

- Migration 0082, expand only: the `manual` provider and its check, `provider_account_id` null only for it, the five columns on `donations`, the receipt status `held`, a foreign key on organisation, community and person with an index, and a trigger that refuses a link to anyone but an adult of the same community who isn't hidden. The trigger runs when the link is set, not when a linked contact is hidden later.
- `app.self_delete_member` and `app.purge_deleted_persons`, with their newest text (0080), clear the link and the note before the person goes.
- Tests: each check from both sides; the trigger; both functions; another community; the grants.

### 2. Every reader knows a gift without a provider

- One test helper that makes a manual gift, and a case with it for every reader of `payments` and `donations`: ledger, donations, refunds, receipts, finance, the Dashboard's week, campaigns, the website's projection, donor history, purpose payments, the webhook and both routes of the app's history.
- `refundableCents` is 0, and refund and cancel refuse before any provider call. "No receipt" when there is none.
- The app's history leaves out a gift linked to another contact, in both routes.
- The method in the list, filter, view and export.

### 3. Adding a gift and its receipt

- `addManualGift` in the giving module: settings row made if missing, idempotent on the id the form sends, the limit of 300 a day under a lock, the likely duplicate (same name or contact, amount and day) answered before it writes unless confirmed, the receipt number in the same transaction, the sealed name, email and note, the audit row and the usage fact as a paid gift has.
- Receipt words for the method. No email and no print for a manual gift, and no print for any, without the legal name. `resend` sends a `held` receipt that has an email.
- Tests: a retry; two at once at the limit and for the receipt number; today at 09:00 counts in this week; a day at the edge of a month, a year and daylight saving; a hidden, foreign or child contact; no legal name; no call to the provider at all.

### 4. The link, the contact's gifts and the statement

- `linkGift` for one gift, or with the unlinked gifts of its address, and for all payments of a repeating gift; the next payment of a linked repeating gift takes its link in the paid hook; `readContactGiving`, `readStatement` and `sendStatement`. The financial year is computed in the zone Giving uses.
- Tests: two people at one address, on a statement, in the app and in the panel; a later one-off gift stays unlinked; a linked gift is never relinked by the box; an erased and a hidden contact; gifts received on 30 June and 1 July, by hand and online; a refund in a later year; a deleted, disputed and unpaid gift left out; the words with and without the tax sentence; the email holds one donor's gifts only.

### 5. Routes

- The six routes, contracts first, with the order of checks of the other giving routes. `people.view` for anything that names a contact, decided on the server and not only on the screen.
- Tests: each permission alone; the Finance role never gets a contact's name or id; a support session; a read-only community; strict bodies; the audit rows without personal data; a log line without any.

### 6. The Donations screens

- "Add gift", the method filter, the gift's page with contact, note, print and statement. The printed receipt and statement use the existing print styles.
- Tests, axe, and the browser check at 1280 and 390 pixels, with a print preview of both pages.

### 7. The Giving panel on a contact

- Closed at first, lazy, with the totals, the list and the statement. Tests, axe, and the browser check.

### 8. Documents

- `architecture.md` §12.1, §12.2.1, §12.4 and §14.3, ADR notes in 0020 and 0040, the roadmap (three rows done, a new row for all statements at once before July 2027), `docs/work-split.md`, and the Laravel migration notes: old gifts have no contact link.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                       | Change that must make a test fail           |
| --------------------------------------------- | ------------------------------------------- |
| No provider call for a manual gift            | Let refund reach the provider               |
| A manual row has no provider account          | Drop the check                              |
| One gift for one form key                     | Drop the conflict handling                  |
| Receipt numbers have no gap                   | Take the number outside the transaction     |
| Only an adult contact                         | Drop the trigger; drop the check in code    |
| Contact names need `people.view`              | Drop it from the view and the panel's route |
| The app hides another contact's gift          | Drop the person condition from the history  |
| No receipt without a legal name               | Let `held` be sent without one              |
| Erasing a contact clears the link and note    | Drop it from each function in turn          |
| A statement holds one donor's gifts           | Drop the donor from its query               |
| The financial year ends on 30 June            | Use the calendar year                       |
| Queries name the community                    | Drop it, on a connection past RLS           |
| A read-only community can't add, link or send | Mark each route as a read                   |
| The daily limit                               | Drop the count                              |

## Migration wave and rollback

One expand wave, 0082. The deployed service never writes a manual row and reads only what it knows; if the new code is rolled back after gifts were added by hand, the old code counts them rightly, but shows them as card gifts and offers Refund, which the server then refuses because there is no payment to refund. So a rollback is safe for money, and the wrong label is put right by going forward. If another lane takes 0082 first, this one takes the next number.
