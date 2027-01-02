# Spec: Gifts by hand, donors as contacts, and the yearly statement

Slug: gifts-by-hand
Status: approved (2026-12-31, Abdus Salam)
Architecture refs: §12.1, §12.2.1, §12.4, §14.3, ADR 0020, ADR 0040, ADR 0055 (proposed with this spec)

## Problem

Giving records online card gifts only. Most parishes also get cash, cheques and bank transfers, so their totals are wrong and those donors get no receipt from Community Hub. A gift isn't tied to a contact, so nobody can see what a parishioner has given, and a donor who asks for their gifts of the last financial year can't be given one paper.

## Scope

In:

- Adding a cash, cheque or bank transfer gift, with a numbered receipt by email or on paper.
- Linking a gift to an adult contact, and the contact's giving on their page.
- A yearly statement for one donor, printed or emailed.

Out:

- Sending every donor their statement at once. It gets its own row, to be ready before July 2027 (G5).
- Importing gifts from a file, bank feeds, counting sheets, pledges and envelope numbers as records.
- Splitting a gift added by hand between a campaign's parts. It goes to the campaign.
- Linking any gift to a contact by its email alone (G3).

## Behaviour

### Adding a gift

"Add gift" on the Donations page, for staff with `giving.manage`. It works before Stripe is connected.

| Field         | Rule                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| Campaign      | Required. Any campaign that isn't deleted, also an ended one                                  |
| Amount        | Required, $1 to $100,000                                                                      |
| Method        | Required: Cash, Cheque or Bank transfer                                                       |
| Date received | Required, today at first. Not in the future, and not more than 7 years ago                    |
| Donor         | "A contact", "Someone else" or "No name"                                                      |
| Contact       | For "A contact": found by name among adult contacts. Shown only to staff who may see contacts |
| Name, email   | For "Someone else": the name is required, the email isn't                                     |
| Anonymous     | As for online gifts: lists say "Anonymous". The receipt still has the name                    |
| Note          | Optional, up to 200 characters, for a cheque or envelope number                               |
| Email receipt | Ticked at first when there is an email                                                        |

- For a contact, their name and email are copied onto the gift, because the receipt needs them. Whoever may see gifts sees them there, as for any donor, and nothing else about the contact.
- "No name" is for the collection plate or a gift nobody signed. It gets no receipt, and the list says "No receipt".
- Help beside the donor: "If a child gave it, enter the parent or choose No name."
- After saving, the form is empty again except for the campaign, the method and the date, so a pile of envelopes goes quickly. A line says what was saved.
- Pressing Save twice, or trying again after a lost connection, records one gift.
- A community can add 300 gifts by hand in a day.

The gift counts everywhere an online gift does, on the day it was received: Donations, Finance, the campaign's total also on the website, the Dashboard's week and the export. It also shows in the giving history in the app of the member with the same email, as online gifts do, with one new rule for both: a gift that is linked to another contact isn't shown. The app's totals stay by calendar year. The Method filter offers all four methods.

### Receipts

- A gift with a name gets the next receipt number, in the same series as online gifts. The receipt also says how it was paid.
- With an email and the box ticked, it is emailed as today. If not, it shows "Not sent", and can be sent later when there is an email.
- "Print receipt" on every gift that has a receipt, online ones too: one clean page with the same words.
- For a gift added by hand, and for printing, a receipt needs the parish's legal name. Without one the gift is saved, and the screen says to fill it in under Giving settings before receipts can be sent or printed.

### Mistakes

A gift can't be edited, because its receipt may be with the donor. Staff delete it and add it again. The delete question names the receipt: "Receipt R12 was made for this gift. Tell the donor it is cancelled." Numbers aren't reused. "Refund" isn't offered for a gift added by hand: money that is given back is a deleted gift.

### Linking a gift to a contact

- A gift's page shows "Contact" to staff who may also see contacts. With `giving.manage` they get Link, Change and Remove.
- When the gift has an email, a box offers "Also the other gifts from this email address that aren't linked", with their number and the names on them. It is unticked at first, because couples and families share addresses. It never changes a gift that is linked already.
- The payments of one repeating gift share a link: linking one links them all, and the next ones follow. No other later gift is linked by itself.
- While a contact is deleted and can be restored, the link stays and the gift says "Deleted contact".
- Only an adult contact can be chosen. A child is never offered, and the server refuses one.
- Nothing is ever linked by a name, or by an email alone without a person choosing it first.

On a contact's page, staff who hold both `people.view` and `giving.view` get a "Giving" panel. It opens closed. "Show giving" lists the contact's linked gifts, newest first, with this financial year's total and last year's, and for staff with `giving.manage` the button "Yearly statement".

### Yearly statement

From the Giving panel, or from a gift. It covers one donor and one financial year, 1 July to 30 June. The years offered are those with gifts.

- **Which gifts.** For a linked gift, every gift linked to that contact. For one that isn't linked but has an email, every gift from that address that isn't linked to anybody; if they carry different names, each line says its name. For a gift with a name only, or one whose contact was erased, it says to link it to a contact first. The contact's statement needs `people.view` as well; the one by address doesn't, so a treasurer can make it.
- **What counts.** Paid gifts received in the year, each less what has been refunded of it by now, whenever that was. The statement says the day it was made. Not deleted, disputed or waiting for review.
- **What it says.** The parish's legal name and ABN, the donor's name, the year, then each gift: date, campaign, method, receipt number, amount, and any refund. The total. The same tax sentence as a receipt, under the same rule. Then: "This lists gifts you already have receipts for. Don't claim them twice."
- **Print or email.** Email shows the address first: the contact's, or the gift's. Each one sent is in the audit log and the contact's activity.

Empty: "No gifts in this year." Errors: a plain message, and what was typed stays.

## Data

`app.payments` (existing): `provider` may be `manual`. Then there is no provider account, session or payment intent, the status is `paid`, and nothing is refunded; a check says so. `created_at` and `settled_at` are the moment it was added for a gift received today, and noon of the day for an earlier one, in the zone Giving uses.

`app.donations` (existing), new columns:

| Column                     | Classification | Notes                                                                                                             |
| -------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `method`                   | `internal`     | `card` for all earlier gifts, `cash`, `cheque`, `bank`. Filtered on                                               |
| `person_id`                | `internal`     | The linked adult contact, or null. Clear, because the list by contact looks it up                                 |
| `note`                     | `confidential` | Encrypted. Never searched                                                                                         |
| `entered_by`, `entered_at` | `internal`     | Who added it and when. Null for online gifts                                                                      |
| `donor_erased`             | `internal`     | True once an erasure cleared the link. Set by the erasing functions, and by the next payments of a repeating gift |

`app.giving_receipts` (existing): a new status `held`, for a receipt that wasn't emailed.

§12.2.1 planned the donor's link as a blind index. A plain id is used instead, as Membership, Volunteers and the shop do: the id says nothing outside the database, and the names stay encrypted (ADR 0055).

## Rules touched

- **Permissions.** No new key. Adding, linking, sending and statements need `giving.manage`; reading needs `giving.view`. Everything about a contact also needs `people.view`. The Finance role holds no `people.view`, so it types names and sees no contacts.
- **Entitlement.** `module.giving`.
- **Children.** The link is to an adult only, checked by the server and by a trigger, as for Volunteers. The help text says not to enter a child as the donor.
- **Money.** Whole cents. No call goes to GivingJar or Stripe for a gift added by hand, and Community Hub takes no fee on one.
- **Retention.** Gifts are kept 7 years, as now. Erasing a contact, or a person closing their account, removes the link and the note, and keeps the gift with its name and email. A gift that loses its link this way isn't shown to, linked with or listed for anybody else who shares the address (added after the security review, 2027-01-01).
- **Audit.** Added, linked, unlinked, statement opened, statement sent, receipt printed: ids only.
- **Residency.** Email goes through the same mail service as receipts.
- **Read-only community.** Nothing can be added, linked or sent. Reading and printing work.
- **Support sessions.** No new route is on their list.

## Contracts

- `POST /v1/giving/donations/add`, `/donations/link` (also changes and removes), `/donations/receipt-print`, `/giving/contact`, `/giving/statement/read` and `/giving/statement/send`.
- The donation list, view and export answer the method. The view also answers the contact, for staff who may see contacts, and the note.
- `Delete`, `resend` and the refund routes know gifts added by hand.
- Migration 0082. `app.self_delete_member` and `app.purge_deleted_persons` clear the link and the note.

## Risks

- **A wrong link shows one person's giving to staff as another's, or on a statement.** Nothing links itself, the names are shown before several gifts are linked and the address before a statement goes, and a link can be removed.
- **A gift counted twice,** once online and once by hand. The form's own key stops a double press. The same donor, amount and day asks "This looks like a gift you already have. Add it anyway?"
- **A receipt for money that never came.** Only staff with `giving.manage`, by name in the audit log.
- **Old code meets a gift without a provider account.** Every reader of `payments` is listed in the plan and tested with one.

## Laravel parity

| Laravel                                                      | Here                                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| A route to add a gift, with no screen                        | Changed: a screen, with method, date and note                                   |
| It finds or makes a contact by email and phone               | Changed: staff choose the contact, and none is made (G3)                        |
| It can log a gift on another contact when both have no email | Dropped: a fault                                                                |
| Type Recurring and General for a gift added by hand          | Changed: each gift is one gift. No parish can enter them today                  |
| Status Pending or Failed for a gift added by hand            | Dropped: a gift is added when it is received                                    |
| A text file as the receipt, for any status                   | Changed: a printed page, for a paid gift with a number                          |
| Tax Receipts tab under Finance                               | Kept as Finance's receipts today. Laravel's yearly settings there are a mock-up |
| Gifts in a contact's activity                                | Kept, as the Giving panel, for staff who may see gifts                          |

## Out-of-band

Before production, the accountant who checks the receipts also checks the statement's words. The tax office asks that a receipt for a deductible gift names the organisation, gives its ABN and says it is for a gift. It has no form for a yearly statement by the receiver, so this one repeats receipts and doesn't replace them. No new vendor, AWS service or monthly cost.

## Decisions for the project owner

All six were approved as recommended on 2026-12-31.

- **G1. Record cash, cheque and bank transfer gifts,** with numbered receipts in the same series. Recommended.
- **G2. No editing.** Delete and add again. Recommended: a receipt that was given out never changes silently.
- **G3. Staff choose the contact.** Nothing is linked by email or name alone, and no contact is made from a gift. Only the payments of one repeating gift follow each other. Recommended: families share addresses, and a child's record must never get a gift.
- **G4. A gift from a child is entered under a parent or with no name.** Recommended.
- **G5. Statements one donor at a time now,** and all donors at once as a separate piece before July 2027. Recommended: nobody needs the yearly run before then.
- **G6. A contact's giving is shown to staff who may see both gifts and contacts,** which today means owners, admins and custom roles. Recommended.
