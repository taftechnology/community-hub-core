# Spec: Statements for all donors

Slug: statements-for-all-donors
Status: draft
Architecture refs: §12.1, §12.2.1, §15.4, §17, D17; ADR 0031, 0047, 0055

## Problem

After 30 June a parish sends its donors a statement of the year's gifts for their tax return. Staff can make one for a single donor (`docs/specs/2026-12-31-gifts-by-hand.md`). A parish with 200 donors would have to do that 200 times. This was left out on purpose (G5) and has to be ready before 1 July 2027.

## Scope

In:

- A list of a financial year's donors, with who can be emailed, who has to be printed and who has been sent one.
- Emailing every donor their statement in one go, in the background.
- Printing the statements of the donors without an email address.
- Trying a failed one again, and sending a new one to donors whose total has changed since.

Out:

- New words on the statement. It is the same statement as for one donor.
- A PDF, an attachment or a download of all statements.
- Sending on a schedule. Staff start it.
- Showing members their statement in the app or on the website.
- Membership payments and shop orders. They aren't gifts.

## Behaviour

### Opening it

Donations gets the button "Yearly statements", for staff with `giving.manage` and `people.view`. It opens its own screen. The year is the last one that has ended, and earlier years with gifts can be chosen. A year that hasn't ended isn't offered: its statement would be incomplete. One donor's statement can still be made for it, as now.

### Who is a donor

The rules are those of the single statement.

- Each adult contact with linked, paid gifts in the year is one donor.
- Each email address with paid gifts in the year that aren't linked to a contact is one donor.
- A gift with only a name or nothing, or from an erased donor, belongs to nobody. The screen says how many there are and opens the Donations list on them, so that staff can link them.
- A donor whose gifts were all refunded is left out.

If an address is also a contact's, that person would get two statements. The screen counts those addresses and says "Link these gifts to the contact first, or they get two statements". It doesn't stop the sending.

### The list

At the top, the numbers: to email, to print, sent, failed, and gifts that belong to nobody. Below, one row for each donor: name, number of gifts, total, and the state.

| State              | Meaning                                                          |
| ------------------ | ---------------------------------------------------------------- |
| To email           | Has an address and hasn't been sent this year's statement        |
| To print           | Has no address                                                   |
| Waiting            | In the run that is going now                                     |
| Sent, with the day | By a run or one at a time                                        |
| Changed since      | Sent, and the total is different now                             |
| Not sent           | The mail service refused it. "Try again" is offered              |
| May have been sent | The service stopped while sending it. Never sent again by itself |

A filter by state, 50 rows to a page. A row opens the donor's statement, as from a gift. Addresses aren't shown in the list.

### Sending

"Email 212 statements" asks first: "Each donor gets their own statement for 2026-27 by email. You can't take an email back." With a box, not ticked, when there are any: "Also send a new one to the 8 donors whose total has changed."

- The sending runs in the background. The screen shows how many have gone and can be closed.
- **Stop** holds back everything that hasn't gone.
- Each statement is made when it is sent, so a gift that was added, linked, refunded or deleted in the meantime counts as it is then. A donor with nothing left to state gets none.
- One run at a time for a community. Pressing twice starts one.
- A donor already sent this year's statement is skipped, also when it was sent one at a time.
- Statements wait for the daily email limit as broadcasts do (ADR 0047), so sign-in codes and receipts still go. A large parish's run can take more than a day, and the screen says it is waiting.
- A run that hasn't finished after 14 days stops, and says how many weren't sent.
- It isn't a newsletter. It goes to a donor who has unsubscribed from Broadcast Messages too, and asks for nothing.

### Printing

"Print 14 statements" opens one document with each donor on a new page, 50 donors at a time. Staff print it, or save it as a PDF, from the browser. Printing isn't counted as sent, because the paper may never leave the office.

### Empty, error and other states

"No gifts in this year." No legal name in Giving settings: the notice the single statement shows, and nothing can be sent. Read-only community: the list and printing work, sending doesn't, and a run already started waits. Suspended, or without Giving: the run waits as well. A failed load keeps the year and offers Retry. The service doesn't keep anything typed, because nothing is.

## Data

Two new tables in `app`, with `org_id`, `community_id`, RLS and FORCE RLS. Migration 0084, expand only.

`app.giving_statement_runs`: one press of the button.

| Column                     | Classification | Notes                            |
| -------------------------- | -------------- | -------------------------------- |
| `id`, `financial_year`     | `internal`     |                                  |
| `started_by`, `started_at` | `internal`     |                                  |
| `ended_at`, `end_reason`   | `internal`     | `finished`, `stopped`, `too_old` |
| `stopped_by`               | `internal`     |                                  |

`app.giving_statements`: one statement to one donor.

| Column                | Classification | Notes                                                                                  |
| --------------------- | -------------- | -------------------------------------------------------------------------------------- |
| `id`, `run_id`        | `internal`     | No run for one sent singly                                                             |
| `financial_year`      | `internal`     |                                                                                        |
| `person_id`           | `internal`     | The contact. The row goes when the contact is erased                                   |
| `donation_id`         | `internal`     | For an address without a contact: one of its gifts, through which the address is found |
| `status`, `status_at` | `internal`     | `waiting`, `sending`, `sent`, `failed`, `unsure`, `skipped`, `cancelled`               |
| `total_cents`         | `internal`     | What the sent statement came to, as payments keep amounts. For "Changed since"         |

Exactly one of `person_id` and `donation_id` is set. No name, address or text of a statement is stored. Nothing here is encrypted, and nothing needs to be. Statements sent singly before this chunk aren't in the table; the screen says "To email" for them. No parish uses it yet.

## Rules touched

- **Permissions.** No new key. Everything here needs `giving.manage` and `people.view`, because the list names contacts. The Finance role has no `people.view`, so it doesn't see the button (S1).
- **Entitlement.** `module.giving`.
- **Children.** A gift can only be linked to an adult, and only an adult contact's address is read.
- **Money.** Whole cents. Nothing is charged, refunded or changed.
- **Personal data.** Names are opened for the rows on the page. An address is opened only to send. Logs and audit rows hold ids.
- **Audit.** List opened, run started, run stopped, each statement sent, and each print with the donors' ids. The contact's activity gets the line it has today.
- **Retention.** The rows are kept as long as the gifts.
- **Residency.** The same mail service in Sydney as receipts.
- **Support sessions.** None of the new routes is on their list.

## Contracts

- `POST /v1/giving/statements/list`, `/start`, `/stop`, `/retry` and `/print`.
- `giving.statement.sent` keeps its audit name. New: `giving.statements.listed`, `.started`, `.stopped`, `.printed`.
- A database function, `app.due_statement_communities`, tells the service which communities have a run. It answers ids only.
- No new event, permission, setting, vendor or AWS service.

## Risks

- **A donor gets somebody else's statement.** One builder makes both the single and the yearly one, and it reads the address and the gifts in one transaction, for one donor. Tests send a whole parish with shared addresses and equal names, and compare each email with its donor.
- **A donor gets it twice.** A row is claimed and marked before the email leaves. If the service stops right then, the row becomes "May have been sent" and isn't tried again by itself.
- **The emails use up the day's limit,** and sign-in codes stop. They wait at half of it, as broadcasts do.
- **Many parishes on 1 July.** The sender takes a few from each community in turn.
- **Thousands of donors slow the screen or the start.** Donors are counted and queued in SQL. Measured with 5,000 donors and 60,000 gifts before the pull request.

## Laravel parity

None. Laravel has no yearly statement. Its tax settings page is a mock-up that saves nothing.

## Out-of-band

The accountant who checks the single statement's words also covers this one. Email costs about 10 US cents for 1,000 statements. No fixed cost. Before July, read the production email limit: a run of more than half of it takes more than a day.

## Decisions for the project owner

- **S1. Who may do it.** Recommended: staff who may manage gifts and see contacts, which today means owners, admins and custom roles. The Finance role couldn't, because the list names contacts. The other way is to let Finance see donors' names here.
- **S2. Donors who aren't linked to a contact get theirs at the gift's email address.** Recommended: online givers often aren't contacts, and they need it as much.
- **S3. Donors who unsubscribed from your messages still get it.** Recommended: it is a record of their own gifts, not a newsletter.
- **S4. Only a year that has ended.** Recommended: otherwise donors get an incomplete one.
- **S5. A changed total sends nothing by itself.** Staff see "Changed since" and choose. Recommended.
