# Spec: Membership

Slug: membership
Status: draft
Architecture refs: §6.3, §9, §11.3, §12.1, §12.4, §14.3, D16; ADR 0017, 0020, 0034, 0040, 0046, 0047; AGENTS.md §1 rules 1 to 5
Row: `Membership` (A12, first part)

## Problem

A community that has paid members keeps plans, members, numbers and renewals. Core has no such screen. The old site has one, with these faults (read at `d4ddcf41`):

- **It never took a payment.** The public form says "Purchase" and "Amount to Pay", then saves a Pending member. Staff collect the money themselves and press Activate.
- **No renewal reminder was ever sent.** The daily job looks for the billing words `annual` and `monthly`, and the site stores `full` and `prorated`.
- **There is no way to renew.** Changing the start date moves the renewal date and leaves the end date.
- **Someone who pays for part of a year gets more than a year.** Joining in October on a plan that starts in July charges 9 months and runs for 21.
- The reminder and welcome emails ignore the text that staff edited. "Test" emails every active member. The public link on each plan opens nothing. Subscribers always shows 0.

## Scope

In:

- A Membership screen with four tabs: Members, Plans, Emails and Email templates.
- Plans, members, their numbers, activating, renewing and ending.
- Welcome, renewal and expired emails to members, with text that staff can edit.
- "Active members" as an audience of Broadcast Messages.
- Lines on the contact's activity.
- A new permission, `membership.manage`, and the existing plan key `module.membership`.

Out, in a second chunk, `Join and pay online` (M1): the public join form, payment through GivingJar, monthly payments that repeat by themselves, the receipt, a public list of plans, and the link on each plan. It ships with the website's form (C5). Until then staff add members and collect the money, as today.

Also out: tickets, the shop, membership in the app, and bringing over the old site's members (the migration chunk).

## Behaviour

### Plans

| Field                 | Rule                                                                                                              |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Name                  | Required, up to 120 characters, unique among the community's plans. No email address, web address or phone number |
| Type                  | Monthly or Annual                                                                                                 |
| Price                 | A$0 to A$100,000, in whole cents                                                                                  |
| Year starts in        | A month. Annual with part-year price only                                                                         |
| Part-year price       | Annual only. Off: every member pays the full price and gets 12 months. On: see "Price and end date"               |
| Description, features | Optional. Up to 2,000 characters, and up to 20 lines of 120                                                       |
| Status                | Draft or Published. Only a published plan can be given to a member                                                |

A card for each plan shows its price, type, features, status and how many active members it has. A community holds at most 50 plans.

Changing a plan's name or price changes nothing for members who already have it: each term keeps the name, type and amount it was made with. Deleting a plan asks first. Its members keep their terms, and the plan can't be chosen again.

### Price and end date

The server works out both. The form shows them before saving, and staff can't type another amount.

- **Monthly:** the full price. It ends the day before the same day next month. From 31 January it ends on 27 February (28 in a leap year).
- **Annual:** the full price. It ends the day before the same day next year.
- **Annual, part-year price:** it ends the day before the year next starts, and costs one twelfth of the price for each month, the first month counted whole. Joining on 15 October on a plan of A$120 that starts in July costs A$90 and ends on 30 June (M2). Joining in July costs A$120. Half a cent rounds up.

The renewal date is the day after the end.

### Adding a member

Staff choose a contact, as when adding someone to a group, or add a new contact first. Then: plan, start date (today at first), notes (optional, up to 2,000 characters), and Active or Pending. "Send the welcome email" is ticked at first and only offered for Active. The start date can be in the past, for people who are members already, and up to a year ahead. A term that has already ended shows as Expired and sends nothing.

Only an adult contact that isn't deleted can be a member. A contact may hold several memberships, but not two of one plan that are Pending, Active or Expired: "This person already has this membership. Renew it instead." Renewing, activating and editing follow the same rule.

Each membership gets the next number, `MEM000001`, and each term the next invoice number, `INV000001`. Numbers belong to the community and are never used again.

### Status

| Status   | Meaning                                                                              |
| -------- | ------------------------------------------------------------------------------------ |
| Pending  | Waiting for staff, for example until the money arrives. **Activate** makes it Active |
| Active   | The last term has not ended. Its last day counts                                     |
| Expired  | Was Active, and the last term has ended. It follows the date, and nobody sets it     |
| Inactive | Staff ended it with **Make inactive**. **Activate** brings it back                   |

Today is the community's own day, in its time zone. A membership whose last term has ended can't be activated: it is renewed instead. A membership whose term starts later is Active, with its dates shown.

### Renewing

**Renew** adds a term with its own invoice number and keeps the membership number (M3). Staff choose a published plan (the same one at first, if it still is) and see the start date, price and end date. The start date is the day after the last term ends, or today when that has passed, and can't be inside an earlier term. Renewing makes the membership Active. A membership with a term that hasn't started yet can't be renewed again.

Edit changes the notes, and the plan and start date of the last term. Changing either works out the price and end date again and shows them first. The new start can't be inside an earlier term either, and no email that has gone for the term goes again. The name, email and phone are the contact's.

Delete asks first, and removes the membership, its terms and its emails from the log for good. The contact stays.

### The Members tab

- Cards: Total members with how many joined this month, Active members with their share, Published plans, and Monthly plan fees, which adds up what active members on Monthly plans pay. Help on the last: "What the plans add up to, not money received."
- Search by name, membership number or a whole email address. Filter by status. 50 on a page, newest first.
- Name, Membership number, Email, Plan, Duration, Renewal date, Status, Invoice, and a menu. A labelled list on a phone.
- One member's page shows the details, the notes and every term with its dates, amount and invoice number.

### The emails to members

| Email   | When it goes                                                                                                                 |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Welcome | When a membership is added as Active or activated, if staff leave the box ticked. Not sent if it couldn't go within 48 hours |
| Renewal | 30 days before the end, or 5 days for a term of 60 days or less. Not once the term has ended                                 |
| Expired | The day after the end. Not later than 7 days after it                                                                        |

- Days left are the end date less today, by the community's day, so the last day has 0. Welcome goes within minutes, at any hour. Renewal and Expired go from 8:00 in the community's time zone. Each of the three goes once for a term, and Renew sends no welcome. A membership that has been renewed gets neither for the old term, and one that is Pending or Inactive gets none.
- They go to the contact's own address, from the community's name, with replies to its general email. A contact with no address, or that is inactive or deleted, gets none.
- They are about the person's own membership, so they still go to someone who unsubscribed from the community's news (M4). Each ends with: "To stop emails about your membership, reply to this email." Without a general email saved, it says to contact the community. Staff then untick "Send membership emails" on that member. They can also switch each of the three emails off for everyone.
- A failed email is tried 5 times at most, 15 minutes apart. If the service stops at the moment of sending, an email may, rarely, arrive twice.
- They go at the same pace as Broadcast Messages and count towards the same daily limit, so sign-in codes keep their share.
- A community that is read-only or suspended, or whose plan lacks `module.membership`, sends none. The plan's `communications.email` isn't needed, as for the reminders of Records and Volunteers. When it is back, emails still inside their time go.

### Email templates tab

The three texts, starting with the old site's words. Staff edit the subject (up to 150 characters) and the text (up to 10,000), and switch each one on or off. The fill-ins are the old ones: `{{member_name}}`, `{{membership_number}}`, `{{start_date}}`, `{{renewal_date}}` and `{{expiration_date}}`. Any other `{{…}}` is refused, by name. They stand for the contact's full name, the membership number, the last term's start, the day after its end, and its last day. Dates read "30 June 2027". The help says not to write private details.

**Send me a test** sends the saved text, with made-up details, to the signed-in staff member only (M5).

### Emails tab

A log of the emails to members: recipient, which email, status (Waiting, Sent, Failed, or Not sent) and, for Not sent, one of four fixed reasons (no email address, contact inactive or deleted, switched off, too late) and the date, 50 on a page, with how many were sent. Staff can remove chosen lines. The log keeps no address and no text: the name and email shown are the contact's.

### Emailing all members

**Email members** opens Broadcast Messages with "Active members" as the audience, as an event's page does for its RSVPs. Everything there stays: the count, scheduling, unsubscribe and history. It needs `broadcasts.send` and the plan's `communications.email`. Without them the button isn't shown.

### The contact's activity

"Joined membership", "Renewed membership", "Membership expired" and "Membership status changed", with the plan's name. Only Renew writes the second. Activate and Make inactive write the last, with the new status. The third is written the day after the end, whether or not an email goes, for a term that ended in the last 7 days. A term that had already ended when staff added it gets no such line. As on the old site, everyone who can see the contact's activity sees them. They show no amount.

### When the contact goes

Deleting a contact hides their memberships and stops their emails. Restoring brings both back. Erasing the contact, after 720 hours or when a parishioner closes their account, erases the memberships, terms and log lines (M6).

### Errors and access

As in Records: no permission, no plan key, read-only community, offline, and two people editing at once.

## Data

`app.membership_plans`

| Column                                                                                                      | Classification | Notes                                                |
| ----------------------------------------------------------------------------------------------------------- | -------------- | ---------------------------------------------------- |
| `org_id`, `community_id`, `id`, `version`, `status`, `created_by`, `created_at`, `updated_at`, `deleted_at` | `internal`     | A deleted plan's row stays while a term points at it |
| `name`, `type`, `price_cents`, `term_start_month`, `part_year_price`, `description`, `features`             | `public`       | Shown nowhere public until the second chunk          |

`app.memberships`

| Column                                                                                        | Classification           | Notes                                        |
| --------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------- |
| `org_id`, `community_id`, `id`, `version`, `number`, `created_by`, `created_at`, `updated_at` | `internal`               | `number` is unique in a community            |
| `person_id`                                                                                   | `internal`               | A visible adult contact, checked at insert   |
| `status`                                                                                      | `internal`               | `pending`, `active` or `inactive`            |
| `emails_enabled`                                                                              | `internal`               | The member's own switch for the three emails |
| `notes`                                                                                       | `restricted` (encrypted) | Under the community key                      |

`app.membership_terms`, all `internal`: the scope, `id`, `membership_id`, `plan_id`, the plan's `plan_name`, `plan_type` as they were, `starts_on`, `ends_on`, `amount_cents`, `invoice_number` (unique in a community), `expired_noted_at` (when the activity line was written), `created_by`, `created_at`.

`app.membership_emails`, all `internal`: the scope, `id`, `membership_id`, `term_id`, `kind`, `status`, `reason`, `attempts`, `next_attempt_at`, `attempted_at`, `created_at`, `hidden_at`. `reason` holds one of the four codes. An answer from the mail service is never stored. Unique on term and kind, which is why a removed line is hidden and not deleted.

`app.membership_settings`, one row a community, all `internal`: `next_number`, `next_invoice_number`, and for each of the three emails `enabled`, `subject` and `body`, null for the original words. The text is the same for every member, and is `internal` as Giving's receipt wording is.

SQL never filters, sorts or counts an encrypted column. Contact names are clear, and an email is found by its blind index, as in All Contacts.

Migrations, expand only. 0074 adds the five tables with RLS and `FORCE ROW LEVEL SECURITY`, widens the permission, activity and broadcast audience checks, and adds a trigger that refuses a contact that is a child, deleted or of another community, and a definer function that returns organisation and community ids only. 0075 replaces the two contact-deletion functions, whose newest text is in 0073.

## Rules touched

- **Entitlement** `module.membership`, then `membership.manage`, held by the three admin roles. A custom role may hold it. Adding a member also needs `people.view`, to choose the contact.
- **Money.** Amounts are whole cents, worked out on the server. No payment is taken and the payment ledger isn't touched.
- **Children.** Members are adults. A child is never matched, listed or named.
- **Support sessions.** No Membership route is on their list.
- **Audit**, ids only: every change to a plan, membership, term or text, every log removal, every test email.
- **Residency, logs.** Sydney only. No name, address, number or amount in a log or a web address.
- **Retention.** Kept until staff delete it or the contact is erased.

## Contracts

- `POST /v1/memberships/list`, `/read`, `/quote`, `/create`, `/update`, `/renew`, `/status`, `/delete`, `/plans/list`, `/plans/create`, `/plans/update`, `/plans/delete`, `/emails/list`, `/emails/remove`, `/templates/list`, `/templates/save` and `/templates/test`. Ids in the body, `no-store`, writes blocked while a community is read-only. `/quote` answers the price and dates, and saves nothing.
- `POST /v1/broadcasts/create` and `/audience-count` accept the audience `members`.
- `POST /v1/people/activity` gains the four kinds.
- Terraform: `membership_emails_enabled`, false by default, on in staging.
- No public route, event, collection, island or block.

## Risks

- **Many emails on one day.** All part-year members end on the same day. The pace and the daily limit of Broadcast Messages hold, and an email waits for the next day inside its time.
- **A renewal email counted as advertising.** "Please renew" may be a commercial message under the Spam Act. Every email says how to stop them, staff can stop them for one member, and a lawyer is asked before production.
- **An email to the wrong person.** The address is read from the contact just before sending, inside the community's scope.
- **A second email for one term.** The database allows one row for each term and kind.
- **A number given twice.** The counters are locked while a number is taken, and each number is unique.
- **A price that staff or a browser changed.** The server ignores amounts from the browser.
- **"Monthly plan fees" read as income.** The help says it isn't.
- **Another community's member.** Organisation and community in every query, and composite keys.

## Laravel parity

| Laravel                                                                 | Core                                                                                   |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Four tabs                                                               | Kept                                                                                   |
| Total Members and Active Plans cards                                    | Kept. The "+ new plans this month" line is dropped                                     |
| Monthly Revenue card                                                    | Changed: "Monthly plan fees", active members only. The old one counted expired ones    |
| Renewal Rate card                                                       | Changed: it was the share of active members, and now says so                           |
| Search by name and email, though the box also promised phone and number | Kept for name and whole email. Membership number added. Phone dropped: it never worked |
| Status filter, list columns, "Pending Activation"                       | Kept                                                                                   |
| Add a member: contact, plan, start date                                 | Kept. Added: notes, Pending, and the welcome tick                                      |
| Start month chosen next to the start date                               | Changed: taken from the start date, so the two can't disagree                          |
| Part-year price                                                         | Kept. Changed: the term ends when the paid months end (M2)                             |
| A month added to 31 January ended on 2 March                            | Changed: 27 February, so a monthly term never runs over a month                        |
| Membership and invoice numbers                                          | Kept. Changed: counted for each community                                              |
| Edit name, email and phone on the membership                            | Changed: they are the contact's                                                        |
| Edit billing on the membership                                          | Dropped: it changed no price                                                           |
| Status Active, Inactive, Pending; Activate; Expired set by the job      | Kept. Changed: Expired follows the date, also for a member with no email               |
| Cancelled                                                               | Dropped: no screen offered it. Inactive does this                                      |
| No way to renew                                                         | Added (M3)                                                                             |
| Plans: fields, draft, publish, edit, delete                             | Kept. Changed: "Subscribers" is a real count                                           |
| Four example features on a new plan                                     | Dropped: a parish could publish a promise it didn't mean                               |
| Public link on a plan, public purchase page, its enquiry                | Second chunk (M1). The link opened nothing                                             |
| Welcome email on Active                                                 | Kept, with a tick, once for a term. Changed: uses the edited text                      |
| Daily renewal reminder                                                  | Kept, and now it works: once a term, not every day                                     |
| Daily expired reminder                                                  | Kept, once                                                                             |
| Editable text and its fill-ins                                          | Kept. Added: a real on and off switch                                                  |
| "Test" that emails all active members                                   | Changed: to yourself only (M5)                                                         |
| Bulk email to members, contacts or all                                  | Changed: Broadcast Messages, with "Active members" added (M5)                          |
| Sent log, 10 on a page, bulk delete                                     | Kept. Changed: no copy of the address or text                                          |
| Open Rate, No Response, Opened                                          | Dropped (project owner, 2026-12-06)                                                    |
| `{{renewal_date}}` was the end date in the daily jobs                   | Changed: the day after the end, as the list shows                                      |
| Making an inactive member active logged "Renewed membership"            | Changed: "Membership status changed". Only Renew says renewed                          |
| Contact activity lines                                                  | Kept. They follow the contact, not whoever has the same email                          |
| `Membership Management` permission, `membership` module                 | `membership.manage`, `module.membership`                                               |

## Out-of-band

- No ADR: no decision at architecture level changes. ADR 0047's one unsubscribe rule covers email to a list, and these go to one person about their own membership. The project owner decides that in M4, and architecture's Spam Act row records it. Architecture §12.4 gains the memberships in the two lists of what is erased.
- No new vendor, AWS service or billed resource.
- Sensitive: it adds personal data and tables, changes the two contact-deletion functions and sends email. It gets the second review.
- **Legal question, before parishes use it in production, not blocking the build:** whether these three emails need more under the Spam Act 2003 than the closing line and the per-member switch, for a parish and for a club that is not a charity. Architecture's Spam Act row gains these emails.
- The second chunk must ask about GST and the wording of a membership receipt.
- Staging: the next milestone proof, which applies the variable.

## Decisions for the project owner

- **M1.** Two chunks: plans, members and emails now; joining and paying online together with the website's form. Recommended: nothing can call the public form before the website exists, and the old site never took these payments, so nobody loses anything.
- **M2.** A part-year member pays for the months left and is a member until the plan's year starts again. The old site charged for those months and gave 12 more free. Recommended.
- **M3.** A Renew button. Staff renew each member, monthly ones too, until payments repeat by themselves in the second chunk. Recommended.
- **M4.** Welcome, renewal and expired emails also go to people who unsubscribed from parish news, since they are about their own membership. Each says how to stop them, and staff can switch them off for one member. Recommended, with the legal question above.
- **M5.** "Test" goes only to the staff member who presses it, and emailing all members moves to Broadcast Messages, which has unsubscribe. Recommended.
- **M6.** When a contact is erased, so are their memberships. Recommended: core holds no payment for them. The second chunk decides what stays for payments made online.
