# Spec: Membership

Slug: membership
Status: approved (2026-12-27, Abdus Salam)
Architecture refs: §6.3, §9, §11.3, §12.1, §12.4, §14.3, D16; ADR 0017, 0020, 0034, 0040, 0046, 0047; AGENTS.md §1 rules 1 to 5
Row: `Membership` (A12, first part)

## Problem

A community that has paid members keeps plans, members, numbers and renewals. Core has no such screen. The old site has one, with these faults (read at `d4ddcf41`):

- **It never took a payment.** The public form says "Purchase" and "Amount to Pay", then saves a Pending member. Staff collect the money themselves and press Activate.
- **No renewal reminder was ever sent.** The daily job looks for the billing words `annual` and `monthly`, and the site stores `full` and `prorated`.
- **There is no way to renew.** Changing the start date moves the renewal date and leaves the end date.
- A part-year member pays for the months left and stays for those months and 12 more: joining in October on a plan that starts in July charges 9 months and runs for 21. The project owner ends the free 12 months (M2).
- The reminder and welcome emails ignore the text that staff edited. "Test" emails every active member. The public link on each plan opens nothing. Subscribers always shows 0.

## Scope

In:

- A Membership screen with four tabs: Members, Plans, Emails and Email templates.
- Plans, members, their numbers, activating, renewing and ending.
- Welcome, renewal and expired emails to members, with text that staff can edit.
- "Active members" as an audience of Broadcast Messages.
- Lines on the contact's activity.
- A new permission, `membership.manage`, and the existing plan key `module.membership`.

- Joining and paying online (M1). The project owner brought it into this chunk on 2026-12-27. See "Joining and paying online". The form on the website itself comes with C5.

Also out: tickets, the shop, membership in the app, and bringing over the old site's members (the migration chunk).

## Behaviour

### Plans

| Field                 | Rule                                                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Name                  | Required, up to 120 characters, unique among the community's plans. No email address, no web address, and no 7 digits with only spaces or signs between them: GivingJar refuses those, and core uses the same rule |
| Type                  | Monthly or Annual                                                                                                                                                                                                  |
| Price                 | A$0 to A$100,000, in whole cents                                                                                                                                                                                   |
| Year starts in        | A month. Annual with part-year price only                                                                                                                                                                          |
| Part-year price       | Annual only. Off: every member pays the full price and gets 12 months. On: see "Price and end date"                                                                                                                |
| Description, features | Optional. Up to 2,000 characters, and up to 20 lines of 120                                                                                                                                                        |
| Status                | Draft or Published. Only a published plan can be given to a member                                                                                                                                                 |

A card for each plan shows its price, type, features, status and how many active members it has. A community holds at most 50 plans.

Changing a plan's name or price changes nothing for members who already have it: each term keeps the name, type and amount it was made with. Deleting a plan asks first. Its members keep their terms, and the plan can't be chosen again.

### Price and end date

The server works out both. The form shows them before saving, and staff can't type another amount.

- **Monthly:** the full price. It ends the day before the same day next month. From 31 January it ends on 27 February (28 in a leap year).
- **Annual:** the full price. It ends the day before the same day next year.
- **Annual, part-year price:** for a new member (M2). The months left run from the start month, counted whole, to the month the year next starts, 1 to 12. The price is one twelfth for each month left, and the term ends the day before the year next starts. On a plan of A$120 that starts in July, joining on 15 October costs A$90 and joining in June costs A$10, and both end on 30 June. Joining in July costs A$120 and ends on 30 June of the next year. Half a cent rounds up.
- **A renewal** is always the full price for 12 months, or one month on a Monthly plan.

The renewal date is the day after the end.

### Adding a member

Staff choose a contact, as when adding someone to a group, or add a new contact first. Then: plan, start date (today at first), notes (optional, up to 2,000 characters), and Active or Pending. "Send the welcome email" is ticked at first and only offered for Active. The start date can be in the past, for people who are members already, and up to a year ahead. A term that has already ended shows as Expired and sends nothing.

Only an adult contact that isn't deleted can be a member. A contact may hold several memberships, but not two of one plan that are Pending, Active or Expired: "This person already has this membership. Renew it instead." Renewing, activating and editing follow the same rule.

Each membership gets the next number, `MEM000001`, and each term the next invoice number, `INV000001`. Numbers belong to the community and are never used again.

### Status

| Status   | Meaning                                                                                 |
| -------- | --------------------------------------------------------------------------------------- |
| Pending  | Waiting for staff, for example until the money arrives. **Activate** makes it Active    |
| Active   | The last term has not ended. Its last day counts. A repeating payment gives 3 days more |
| Expired  | Was Active, and the last term has ended. It follows the date, and nobody sets it        |
| Inactive | Staff ended it with **Make inactive**. **Activate** brings it back                      |

Today is the community's own day, in its time zone. A membership whose last term has ended can't be activated: it is renewed instead. A membership whose term starts later is Active, with its dates shown.

### Renewing

**Renew** adds a term with its own invoice number and keeps the membership number (M3). Staff choose a published plan (the same one at first, if it still is) and see the start date, price and end date. The start date is the day after the last term ends, or today when that has passed, and can't be inside an earlier term. Renewing makes the membership Active. A membership with a term that hasn't started yet can't be renewed again.

Edit changes the notes, and the plan and start date of the last term. Changing either works out the price and end date again and shows them first. The new start can't be inside an earlier term either, and no email that has gone for the term goes again. The name, email and phone are the contact's.

Delete asks first, and removes the membership, its terms and its emails from the log for good. The contact stays, and so does the record of a payment made online.

### The Members tab

- Cards: Total members with how many joined this month, Active members with their share, Published plans, and Monthly plan fees, which adds up what active members on Monthly plans pay. Help on the last: "What the plans add up to, not money received."
- Search by name, membership number or a whole email address. Filter by status. 50 on a page, newest first.
- Name, Membership number, Email, Plan, Duration, Renewal date, Status, Invoice, and a menu. A labelled list on a phone.
- One member's page shows the details, the notes and every term with its dates, amount and invoice number.

### The emails to members

| Email   | When it goes                                                                                                                                                 |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Welcome | When a membership is added as Active or activated, if staff leave the box ticked, and when somebody joins online. Not sent if it couldn't go within 48 hours |
| Renewal | 30 days before the end, or 5 days for a term of 60 days or less. Not once the term has ended                                                                 |
| Expired | The day after the end, or the 4th day for a repeating payment. Not later than 7 days after the end                                                           |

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

"Joined membership", "Renewed membership", "Membership expired" and "Membership status changed", with the plan's name. Only Renew and a repeating payment write the second. Activate and Make inactive write the last, with the new status. The third is written when the membership becomes Expired, whether or not an email goes, for a term that ended in the last 7 days. A term that had already ended when staff added it gets no such line. As on the old site, everyone who can see the contact's activity sees them. They show no amount.

### When the contact goes

Deleting a contact hides their memberships and stops their emails. Restoring brings both back. Erasing the contact, after 720 hours or when a parishioner closes their account, erases the memberships, terms and log lines (M6).

### Errors and access

As in Records: no permission, no plan key, read-only community, offline, and two people editing at once.

## Joining and paying online

Status of this section: approved (2026-12-27, Abdus Salam).

Core gets the public routes, the payment and everything after it. The form on the website comes with C5 and only calls them.

### The form's rules

- It asks for a published plan, full name, email, phone, notes (optional), and a tick for "I am 18 or over". An Annual plan also asks for a start date, from today to a year ahead. A Monthly plan starts today.
- It shows the price, the last day, and for a Monthly plan "A$10.00 now, then every month until you cancel". The server works these out again and ignores any amount from the browser.
- It is protected by Turnstile, a limit for each caller, and the parish's own list of websites. Unlike a gift, a request that names no website is refused, because the app has no such form.

### Paying

- The person pays on Stripe's page, through GivingJar. Core never sees the card. GivingJar and Stripe get the plan's name, the amount and a reference, and nothing else about the person from core.
- **When Stripe confirms the payment, the person is a member at once** (O1). Core finds their contact or makes one, as other forms do, then adds an Active membership, its term and "Joined membership", and sends the receipt and the welcome email. The page they come back to shows the plan, amount and whether it is paid, and no membership number.
- **A Monthly plan repeats by itself** (O2). Each payment adds a month's term, a receipt and "Renewed membership". Its terms are counted from the first start day, as Stripe counts them: from 31 January they start on 31 January, 28 February and 31 March, and each ends the day before the next, so there is no gap. A repeating member gets no renewal email. Stripe takes the money some hours into the new month, so a repeating membership stays Active for 3 days after a term ends. If it is still unpaid then, it is Expired and the expired email goes, and a later payment makes it Active again.
- **An Annual plan is paid once.** The renewal email goes 30 days before the end, and the person can use the form again.
- **Someone who already has the plan.** Active or Expired, on a plan with no part-year price: the payment renews it, from the day after the last term. Everyone else goes to "Needs attention" below. A membership has one repeating payment at most: when a second is started for it, core cancels the second at once and lists its payment for staff to refund. The form never says that somebody is a member.
- A plan's new price applies to new payments. A repeating member keeps the old price until the repeat is cancelled, also when the plan is deleted.
- **Once somebody has paid, the payment is honoured** with the plan, dates and price they saw, even if the plan was changed or deleted, the community became read-only, or a switch went off in between. Stripe's confirmed payment is the one thing that writes a membership in a read-only community, as it writes a gift.

### Without online payment

Where the parish's payments aren't ready, its plan lacks `module.giving`, the price is under A$1, or the parish pays a fixed fee and the plan is Monthly, the form saves a **Pending** member and says that the parish will be in touch, as the old site's form did (O3). Staff collect the money and press Activate. An answer never says why payment isn't offered.

### Needs attention

A list above the members, shown when it isn't empty. It holds what core can't finish safely: a person who can't be matched to one contact, a payer who already has the plan and can't simply renew, an amount that differs from the price, a second repeating payment, and a payment that arrives for a membership that is gone. The reason shown never says that a contact is deleted or a child's. A paid request is never left out of this list or the members. An event about a membership payment that core can't place yet is answered with an error, so that Stripe sends it again, and is logged by its id. Staff see the name, email, phone, plan, amount and dates, and **choose the contact** to finish it, **refund** it, or remove it if nothing was paid.

### On the member's page

- Each term shows how it was paid: "Online" with the date, any refund or dispute, and whether the receipt went. **Send receipt again** is there for a failed one.
- **Refund**, whole or part, needs `giving.refund` as well and a fresh second factor. It doesn't end the membership, and the screen says so.
- **Cancel repeating payments** needs a fresh second factor. It stops them at once, on every path, and the member keeps the month they paid for. Make inactive and Delete cancel first, and change nothing if that fails.
- Payments also stop when the contact is deleted or erased. Core asks again every 15 minutes until it is confirmed. A payment that slips through before then adds no term and is listed for a refund. Restoring a contact doesn't start them again.

### The receipt

A plain email with the invoice number, the date, plan, dates, amount, the parish's legal name and ABN, and "This is a membership fee, not a donation." A receipt for a repeating payment says how to stop: reply to this email.

The Plans tab has a switch, "Our prices include GST", off at first. On, the receipt is headed "Tax invoice" and shows the GST, one eleventh of the price (O5). Turning it on needs an ABN.

### What is kept

- A request that was never paid loses its name, email, phone and notes 7 days after it was made. What is left names nobody: the plan, dates, amount and the payment's reference. It stays so that a payment confirmed later than that is still listed under "Needs attention", where staff find the payer in Stripe, and a repeating one can be stopped. A Pending member saved without online payment stays until staff activate or delete it, as on the old site. So does such a request that waits in "Needs attention": clearing it by itself would lose somebody who asked to join.
- The phone and notes are erased when a request is finished, refunded or removed.
- A payment's record is kept for 7 years, as a gift's is, with the payer's name and email, also after the membership is deleted or the contact erased (O4). It is then linked to nobody. The account-closed email says so: "Donation and membership payment records are kept for 7 years for tax and audit purposes." (project owner, 2026-12-28).

### Data

`app.membership_payments`, one row for each online request and each repeating payment:

| Column                                                                                                                                                | Classification                   | Notes                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `org_id`, `community_id`, `id`, `state`, `attention_reason`, `created_at`, `receipt_status`, `receipt_attempts`, `receipt_next_at`, `receipt_sent_at` | `internal`                       | `state`: `waiting`, `done` or `attention`                                                                          |
| `payment_id`, `membership_id`, `term_id`, `subscription_id`, `plan_id`                                                                                | `internal`                       | Membership and term become null when they are erased                                                               |
| `plan_name`, `plan_type`, `starts_on`, `ends_on`, `amount_cents`, `gst_included`, `invoice_number`                                                    | `internal`                       | As they were when it was paid                                                                                      |
| `name`, `phone`, `notes`                                                                                                                              | `confidential` (encrypted)       | Under the community key. Phone and notes are cleared once used, and all of them with the email after 7 days unpaid |
| `email`                                                                                                                                               | `confidential-blind` (encrypted) | Its blind index is worked out when the request is matched, and isn't stored                                        |

`app.membership_subscriptions`, all `internal`: the scope, `id`, `membership_id` (null when erased), `plan_id`, `provider_account_id`, `provider_subscription_id`, `amount_cents`, `status`, `next_payment_at`, `cancel_requested_at`, `cancelled_at`.

`app.payments.purpose` gains `membership`. `app.membership_settings` gains `prices_include_gst`. Migration 0076, expand only.

### Rules touched

- **Money.** Giving's ledger stays the one place that records a payment. It checks the amount, the account and replays as for a gift, and hands a `membership` payment to this module inside the same transaction, before it looks for a donation. It gets no gift receipt and takes no gift receipt number. No membership payment appears in donations, campaign totals or Giving's finance page.
- **Residency** ([ADR 0033](../adr/0033-givingjar-holds-no-personal-data.md)). The person types their details on the parish's website, which sends them to core in Sydney. Unlike a gift, core takes no name or email from Stripe for a membership.
- **Children.** The 18 tick is required, and it is the only check of a stranger's age, as nothing else is known. A child's contact is never matched, and staff aren't told that one exists.
- **Entitlements.** `module.membership`, and `module.giving` for paying. **Permissions** as above. No support session.
- **Switch.** `membership_payments_enabled`, one for the whole service, false by default. Off, the form works as without online payment. For each parish, payments also need `module.giving` and a ready account, as gifts do.

### Contracts

- `GET /v1/public/memberships/plans` (published plans and their prices, by an allow-list), `POST /v1/public/memberships/join`, `GET /v1/public/memberships/join/{session_id}` (plan, amount and state).
- `POST /v1/memberships/attention/list`, `/attention/resolve`, `/attention/remove`, `/payments/refund`, `/payments/resend-receipt`, `/payments/cancel-repeat` and `/settings/save`.
- **GivingJar** gets one new field on a checkout, `kind`: `donation` (when absent) or `membership`. Today every checkout shows a "Donate" button and a product called "Donation". It has its own spec and pull request in its repository, and the project owner deploys it before the switch goes on. GivingJar refuses fields it doesn't know, so core sends `kind` for a membership only and a gift's request stays exactly as it is.

### Risks

- **Paid, but no membership.** One transaction holds the payment and the membership. If the service fails, Stripe sends the event again, for up to 3 days. A case that would fail each time is written to "Needs attention" instead.
- **Charging someone who left.** Every way out cancels the repeating payment, and core repeats the request until it is confirmed.
- **A stranger types someone else's email.** They pay for that person's membership and learn nothing. An existing contact's details never change.
- **The part-year price used again.** A member who lets it lapse could join again at the part-year price. A payer who already has such a plan goes to "Needs attention", so staff see it.
- **A form filled in by robots.** Turnstile, the limit, and erasing after 7 days.

### Decisions for the project owner

All approved on 2026-12-27, O6 as "the same as the parish's gifts".

- **O1.** A person who pays is a member at once, without staff approval. Recommended.
- **O2.** Monthly plans charge the card every month until cancelled. Annual plans are paid once, with a reminder. Recommended.
- **O3.** Without online payment the form saves a Pending member, as the old site did. Recommended.
- **O4.** Payment records stay for 7 years with the payer's name and email, as gifts do. Recommended.
- **O5.** A GST switch for each parish, off at first. An accountant confirms the receipt's wording before production. Recommended.
- **O6.** Community Hub's own fee on a membership payment is the one set for the parish's gifts. A fixed fee can't be used with payments that repeat. Recommended.
- **O7.** The part-year length online is M2's.

## Data

`app.membership_plans`

| Column                                                                                                      | Classification | Notes                                                |
| ----------------------------------------------------------------------------------------------------------- | -------------- | ---------------------------------------------------- |
| `org_id`, `community_id`, `id`, `version`, `status`, `created_by`, `created_at`, `updated_at`, `deleted_at` | `internal`     | A deleted plan's row stays while a term points at it |
| `name`, `type`, `price_cents`, `term_start_month`, `part_year_price`, `description`, `features`             | `public`       | Public once the plan is published                    |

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
- **Money.** Amounts are whole cents, worked out on the server. A payment that staff collect themselves isn't recorded in the payment ledger. For online payment see its own section.
- **Children.** Members are adults. A child's contact is never matched, listed or named.
- **Support sessions.** No Membership route is on their list.
- **Audit**, ids only: every change to a plan, membership, term or text, every log removal, every test email.
- **Residency, logs.** Sydney only. No name, address, number or amount in a log or a web address.
- **Retention.** Kept until staff delete it or the contact is erased.

## Contracts

- `POST /v1/memberships/list`, `/read`, `/quote`, `/create`, `/update`, `/renew`, `/status`, `/delete`, `/plans/list`, `/plans/create`, `/plans/update`, `/plans/delete`, `/emails/list`, `/emails/remove`, `/templates/list`, `/templates/save` and `/templates/test`. Ids in the body, `no-store`, writes blocked while a community is read-only. `/quote` answers the price and dates, and saves nothing.
- `POST /v1/broadcasts/create` and `/audience-count` accept the audience `members`.
- `POST /v1/people/activity` gains the four kinds.
- Terraform: `membership_emails_enabled`, false by default, on in staging.
- No event, collection, island or block. The public routes are in "Joining and paying online".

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

| Laravel                                                                 | Core                                                                                                 |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Four tabs                                                               | Kept                                                                                                 |
| Total Members and Active Plans cards                                    | Kept. The "+ new plans this month" line is dropped                                                   |
| Monthly Revenue card                                                    | Changed: "Monthly plan fees", active members only. The old one counted expired ones                  |
| Renewal Rate card                                                       | Changed: it was the share of active members, and now says so                                         |
| Search by name and email, though the box also promised phone and number | Kept for name and whole email. Membership number added. Phone dropped: it never worked               |
| Status filter, list columns, "Pending Activation"                       | Kept                                                                                                 |
| Add a member: contact, plan, start date                                 | Kept. Added: notes, Pending, and the welcome tick                                                    |
| Start month chosen next to the start date                               | Changed: taken from the start date, so the two can't disagree                                        |
| Part-year price                                                         | Kept. Changed: the term ends when the paid months end (M2). A renewal is 12 months at the full price |
| A month added to 31 January ended on 2 March                            | Changed: 27 February, so a monthly term never runs over a month                                      |
| Membership and invoice numbers                                          | Kept. Changed: counted for each community                                                            |
| Edit name, email and phone on the membership                            | Changed: they are the contact's                                                                      |
| Edit billing on the membership                                          | Dropped: it changed no price                                                                         |
| Status Active, Inactive, Pending; Activate; Expired set by the job      | Kept. Changed: Expired follows the date, also for a member with no email                             |
| Cancelled                                                               | Dropped: no screen offered it. Inactive does this                                                    |
| No way to renew                                                         | Added (M3)                                                                                           |
| Plans: fields, draft, publish, edit, delete                             | Kept. Changed: "Subscribers" is a real count                                                         |
| Four example features on a new plan                                     | Dropped: a parish could publish a promise it didn't mean                                             |
| Public link on a plan, public purchase page, its enquiry                | In this chunk, in its own section (M1). The link opened nothing                                      |
| Welcome email on Active                                                 | Kept, with a tick, once for a term. Changed: uses the edited text                                    |
| Daily renewal reminder                                                  | Kept, and now it works: once a term, not every day                                                   |
| Daily expired reminder                                                  | Kept, once                                                                                           |
| Editable text and its fill-ins                                          | Kept. Added: a real on and off switch                                                                |
| "Test" that emails all active members                                   | Changed: to yourself only (M5)                                                                       |
| Bulk email to members, contacts or all                                  | Changed: Broadcast Messages, with "Active members" added (M5)                                        |
| Sent log, 10 on a page, bulk delete                                     | Kept. Changed: no copy of the address or text                                                        |
| Open Rate, No Response, Opened                                          | Dropped (project owner, 2026-12-06)                                                                  |
| `{{renewal_date}}` was the end date in the daily jobs                   | Changed: the day after the end, as the list shows                                                    |
| Making an inactive member active logged "Renewed membership"            | Changed: "Membership status changed". Only a renewal says renewed                                    |
| Contact activity lines                                                  | Kept. They follow the contact, not whoever has the same email                                        |
| `Membership Management` permission, `membership` module                 | `membership.manage`, `module.membership`                                                             |

## Out-of-band

- No ADR: no decision at architecture level changes. ADR 0047's one unsubscribe rule covers email to a list, and these go to one person about their own membership. The project owner decides that in M4, and architecture's Spam Act row records it. Architecture §12.4 gains the memberships in the two lists of what is erased.
- No new vendor, AWS service or billed resource.
- Sensitive: it adds personal data and tables, changes the two contact-deletion functions and sends email. It gets the second review.
- **Legal question, before parishes use it in production, not blocking the build:** whether these three emails need more under the Spam Act 2003 than the closing line and the per-member switch, for a parish and for a club that is not a charity. Architecture's Spam Act row gains these emails.
- GST and the wording of a membership receipt are open questions of the online payment section.
- Staging: the next milestone proof, which applies the variable.

## Decisions for the project owner

- **M1.** Decided 2026-12-27: joining and paying online is built now, in this chunk, not later with the website's form.
- **M2.** Decided 2026-12-27, for staff and online alike: a part-year membership ends when the paid months end. The project owner first kept the old site's 12 extra months, and changed it when online joining came in.
- **M3.** Approved: a Renew button.
- **M4.** Welcome, renewal and expired emails also go to people who unsubscribed from parish news, since they are about their own membership. Each says how to stop them, and staff can switch them off for one member. Approved, with the legal question above.
- **M5.** "Test" goes only to the staff member who presses it, and emailing all members moves to Broadcast Messages, which has unsubscribe. Approved.
- **M6.** Approved: when a contact is erased, so are their memberships. What stays of a payment made online is decided with that section.
