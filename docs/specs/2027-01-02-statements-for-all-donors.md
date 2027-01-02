# Spec: Statements for all donors

Slug: statements-for-all-donors
Status: approved (2027-01-02, Abdus Salam)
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

- A different statement. It is the one for a single donor, with two sentences put right for a list of gifts (S6).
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
- A donor whose gifts come to nothing, because all were refunded, is left out. A refunded gift among others is listed with its refund, as now.
- A deleted contact who can still be restored gets none. The screen says how many there are. After a restore they are on the list again.

Some addresses have both gifts that are linked to a contact and gifts that aren't. That person would get two statements. The screen counts those addresses and says "Link the other gifts first, or these donors get two statements". It doesn't stop the sending. It can't notice a contact who gave from an address that none of their linked gifts has.

Two adult contacts never have the same address. A couple who give from one address without being contacts are one donor, and each line says whose gift it is, as with the single statement today.

### The list

At the top, the numbers: to email, to print, waiting, sent, changed since, not sent and uncertain. Then, when there are any: gifts that belong to nobody, donors whose contact is deleted, and addresses with linked and unlinked gifts. Below, one row for each donor: name, number of gifts, total, and the state.

| State              | Meaning                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| To email           | Has an address and hasn't been sent this year's statement                                      |
| To print           | Has no address we may use                                                                      |
| Waiting            | In the run that is going now                                                                   |
| Sent, with the day | By a run or one at a time                                                                      |
| Changed since      | Sent, and the total is different now, or some of these gifts were on somebody's sent statement |
| Not sent           | The mail service refused it. Action: "Try again"                                               |
| May have been sent | No clear answer came, or the service stopped. Actions: "Mark as sent" and "Send again"         |

A filter by state, 50 rows to a page, the donor with the latest gift first. Names are encrypted, so the list can't be sorted by name. A row opens the donor's statement, as from a gift. Addresses aren't shown in the list.

### Sending

"Email 212 statements" asks first: "Each donor gets their own statement for 2026-27 by email. You can't take an email back." With a box, not ticked, when there are any: "Also send a new one to the 8 donors marked Changed since.", and what that means.

- The sending runs in the background. The screen shows how many have gone and can be closed.
- **Stop** holds back everything that hasn't gone.
- Each statement is made when it is sent, from the donor's gifts as they are then. So a gift that was added, linked to somebody else, refunded or deleted in the meantime is treated as it is now. A donor with nothing left to state gets none, and leaves the run.
- A contact's address is read just before sending, by the rule of every other email to contacts: an active adult who isn't deleted.
- **No gift is stated to two donors unless staff ask.** When any of a donor's gifts is already on somebody else's statement for the year that was sent or may have been sent, a run leaves that donor out, when it starts and again just before sending. The donor shows "Changed since".
- One run at a time for a community. Pressing twice starts one.
- A donor already sent this year's statement is skipped, also when it was sent one at a time. While a donor waits in a run, the single statement can be printed but not emailed.
- Statements wait for the daily email limit as broadcasts do (ADR 0047), so sign-in codes and receipts still go. A large parish's run can take more than a day, and the screen says it is waiting.
- A run that hasn't finished after 14 days ends, also in a suspended community, and the donors left are "To email" again.
- It isn't a newsletter. It goes to a donor who has unsubscribed from Broadcast Messages too, and asks for nothing.

### Printing

"Print 14 statements" opens one document with each donor on a new page, 50 donors at a time. Staff print it, or save it as a PDF, from the browser. Printing isn't counted as sent, because the paper may never leave the office.

### Empty, error and other states

"No gifts in this year." No legal name in Giving settings: the notice the single statement shows, and nothing can be sent. Read-only community: the list and printing work, sending doesn't, and a run already started waits. Suspended, or without Giving: the run waits as well. A failed load keeps the year and offers Retry.

## Data

Three new tables in `app`, with `org_id`, `community_id`, RLS and FORCE RLS. Migration 0084, expand only.

`app.giving_statement_runs`: one press of the button.

| Column                     | Classification | Notes                            |
| -------------------------- | -------------- | -------------------------------- |
| `id`, `financial_year`     | `internal`     |                                  |
| `started_by`, `started_at` | `internal`     |                                  |
| `ended_at`, `end_reason`   | `internal`     | `finished`, `stopped`, `too_old` |
| `stopped_by`               | `internal`     |                                  |

`app.giving_statements`: one statement to one donor.

| Column                | Classification | Notes                                                                                                                                                                 |
| --------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `run_id`        | `internal`     | No run for one sent singly                                                                                                                                            |
| `financial_year`      | `internal`     |                                                                                                                                                                       |
| `person_id`           | `internal`     | The contact. The row goes when the contact is erased                                                                                                                  |
| `donation_id`         | `internal`     | For an address without a contact: one of its gifts. That gift keeps its address index when it is linked or deleted, so the address's other gifts are found through it |
| `status`, `status_at` | `internal`     | `waiting`, `sending`, `sent`, `failed`, `unsure`                                                                                                                      |
| `again`               | `internal`     | Staff asked for it although one was sent, or a gift was on another's                                                                                                  |
| `total_cents`         | `internal`     | What the sent statement came to, as payments keep amounts. For "Changed since"                                                                                        |

`app.giving_statement_gifts`: which gifts were on a statement that was sent, as `statement_id` and `donation_id`, both `internal`. Without it, a gift that is linked after its address got a statement would go out again on the contact's.

Exactly one of `person_id` and `donation_id` is set. No name, address or text of a statement is stored. Nothing here is encrypted, and nothing needs to be. A statement sent singly before this chunk isn't in the table. Gifts by hand isn't in production yet, so no real one exists.

## Rules touched

- **Permissions.** No new key. Everything here needs `giving.manage` and `people.view`, because the list names contacts. The Finance role has no `people.view`, so it doesn't see the button (S1).
- **Entitlement.** `module.giving`, and `people.directory`, without which a community has no contacts to show.
- **Children.** A gift can only be linked to an adult, and only an adult contact's address is read.
- **Money.** Whole cents. Nothing is charged, refunded or changed.
- **Personal data.** Names are opened for the rows on the page. An address is opened only to send. Logs and audit rows hold ids.
- **Audit.** List opened, run started, run stopped, each statement sent, and each print with the donors' ids. The contact's activity gets the line it has today.
- **Retention.** The rows are kept as long as the gifts.
- **Residency.** The same mail service in Sydney as receipts.
- **Support sessions.** None of the new routes is on their list.

## Contracts

- `POST /v1/giving/statements/list`, `/start`, `/stop`, `/settle` (try again, send again, mark as sent) and `/print`.
- `giving.statement.sent` keeps its audit name. New: `giving.statements.listed`, `.started`, `.stopped`, `.marked_sent`, `.printed`.
- A database function, `app.due_statement_communities`, tells the service which communities have a run. It answers ids only.
- No new event, permission, setting, vendor or AWS service.

## Risks

- **A donor gets somebody else's statement.** One builder makes both the single and the yearly one, and it reads the address and the gifts in one transaction, for one donor. Tests send a whole parish with shared addresses and equal names, and compare each email with its donor.
- **A donor gets it twice.** A row is claimed and marked before the email leaves. After a timeout or a crash it says "May have been sent" and nothing is tried again by itself. Only a clear refusal says "Not sent".
- **The emails use up the day's limit,** and sign-in codes stop. They wait at half of it, as broadcasts do.
- **Many parishes on 1 July.** The sender takes a few from each community in turn.
- **Thousands of donors slow the screen or the start.** Donors are counted and queued in SQL. To be measured with 5,000 donors and 60,000 gifts before the pull request.

## Laravel parity

None. Laravel has no yearly statement. Its tax settings page is a mock-up that saves nothing.

## Out-of-band

The accountant who checks the single statement's words also covers this one, with the two changes in S6. The lawyer who looks at the member emails under the Spam Act is asked about S3 too. Amazon's listed email price is about 10 US cents for 1,000. No fixed cost. Before July, read the production email limit: a run of more than half of it takes more than a day.

## Decisions for the project owner

All six were approved as recommended on 2027-01-02.

- **S1. Who may do it.** Recommended: staff who may manage gifts and see contacts, which today means owners, admins and custom roles. The Finance role couldn't, because the list names contacts. The other way is to let Finance see donors' names here.
- **S2. Donors who aren't linked to a contact get theirs at the gift's email address.** Recommended: online givers often aren't contacts, and they need it as much.
- **S3. Donors who unsubscribed from your messages still get it.** Recommended: it is a record of their own gifts, not a newsletter.
- **S4. Only a year that has ended.** Recommended: otherwise donors get an incomplete one.
- **S5. Nobody gets a second statement, and no gift goes to a second donor, by itself.** Staff see "Changed since" and choose. Recommended.
- **S6. Two sentences on the statement change,** also for a single donor. "This gift is tax deductible in Australia" becomes "These gifts are tax deductible in Australia". "This lists gifts you already have receipts for. Don't claim them twice." becomes "If you already have a receipt for a gift on this list, don't claim it twice.", because a gift can be without a receipt. Recommended, for the accountant to confirm.
