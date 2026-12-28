# Spec: Volunteers

Slug: volunteers
Status: approved (2026-12-27, Abdus Salam)
Architecture refs: §6.3, §11.3, §12.1, §12.3 point 7, §12.4, D16; ADR 0017, 0020, 0025, 0034, 0040, 0051 (new); AGENTS.md §1 rules 1 to 5
Row: `Volunteers` (B10b)
Depends on: `Records` (its module, timer and migration 0071 must be on `main` first)

## Problem

A parish must know who its volunteers are, and that those who work with children hold a current Working With Children Check. Core has no such screen. On the old site a check turned "Completed" when somebody opened an emailed link, though nobody had checked anything. A volunteer approved without an expiry date got one three years ahead that nobody had confirmed.

What the states ask an organisation to keep, volunteers included (read 2026-12-27):

- [NSW](https://ocg.nsw.gov.au/working-children-check/organisation/role-employer): full name, date of birth, check number, the date and result of the online verification, the expiry date, and whether the person is paid or a volunteer.
- [Queensland](https://www.qld.gov.au/jobs/blue-card/system/rights-and-obligations/organisations): name, date of birth, whether a card is needed, the application's status, the card number and its expiry.

Neither page says how long to keep it, or asks for a copy of the card.

## Scope

In:

- A Volunteers screen: the list, adding a volunteer by hand, one volunteer's page, their checks, and their documents.
- Recording a check that staff made on the state's own service.
- An email to staff before a check runs out, and when it has.
- Lines on the contact's activity.
- A new permission, `volunteers.manage`, and the existing plan key `module.volunteers`.

Out, in a second chunk, `Volunteer applications` (V1): the public application, Accept and Reject, the "Additional details" email with its form, details typed in by staff, references, consents, and the Dashboard card. It ships with the website's application form (C5). Until then no application can arrive.

Also out: rosters (neither site has them), training records, and bringing over the old site's volunteers and files (the migration chunk).

## Behaviour

### Adding a volunteer

| Field                                | Rule                                                                                               |
| ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Full name, email                     | Required                                                                                           |
| Phone, address                       | Optional                                                                                           |
| Birth date                           | Required, kept with the volunteer. Under 18 is refused (V2)                                        |
| Previous names                       | Optional                                                                                           |
| Ministry areas                       | One or more of the old site's nine                                                                 |
| Role                                 | Required, up to 120 characters                                                                     |
| Works with children                  | Yes or No. Yes at first for Children's Ministry and Youth/Young Adults: it is about whom they help |
| Emergency contact: name, phone, link | Optional                                                                                           |
| Notes                                | Optional, up to 2,000 characters. Help: "Don't write health details or a child's"                  |

Saving finds the contact with that email, or creates one with the source "Volunteer Application", as RSVPs do. One contact is one volunteer in a community. A matched contact is not changed, and the name, email and phone shown are always the contact's.

Nothing is saved when the email belongs to a contact with another name (capitals and spaces don't matter), to a deleted contact, or when the email and phone belong to two people: "This person can't be added with that name, email and phone. Check them in All Contacts, or ask someone who manages contacts." The message is the same for each case. Families often share an email, so without the name rule the wrong person could be approved. A child is never matched, and core already refuses to turn an adult contact into a child.

A new volunteer is **Pending review**.

### Checks

A volunteer can have several checks. Staff look the person up on the state's own service and record what it said.

| Field             | Rule                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kind              | Working With Children Check, Blue Card, Ochre Card, Working with Vulnerable People, National Police Check, or Other                               |
| State             | Required, except for a police check                                                                                                               |
| Number            | Required, except for a police check and Other                                                                                                     |
| Result            | Cleared, Application in progress, Not cleared, or Not found                                                                                       |
| Date checked      | Required, today or earlier                                                                                                                        |
| Expiry date       | Required when Cleared, except for a police check (none) and Other (optional). When Cleared, not before the date checked. Never filled in for them |
| Confirmation tick | "I looked this up on the state's official service today or on the date above." Required, and kept with the staff member's id                      |

For a police check the tick reads "I have seen the certificate." Each kind links to the state's own page.

Only the first four kinds cover work with children. A police check has no expiry date, and Other doesn't count for children.

Each check keeps the name and birth date it was made with. A check is never edited. A new look-up is a new entry. A wrong entry can be removed, which is audited.

What the list shows for a volunteer who works with children:

- **Current:** a kind that covers children is cleared, not past its expiry date, and has no later Not cleared or Not found entry of that kind. A later Application in progress, as at a renewal, doesn't end it.
- **Expiring soon:** current, and 30 days or fewer are left.
- **Expired**, **In progress**, **Not cleared**, or **Not checked**.

Later means the later date checked, then the later entry. Today is the community's own day, in its time zone.

### Status

From Pending review: Approve or Reject. From Approved: Archive or Back to review. From Rejected or Archived: Back to review.

**A volunteer who works with children can't be approved without a current check of a kind that covers children** (V3). The page says what is missing. Changing an approved volunteer to "Works with children" has the same rule. If the check then runs out or comes back Not cleared, the volunteer stays Approved, and the list and the page say "Not cleared to work with children" in red.

### The list

- Cards: Total volunteers with this month's number, Approved with its share, Pending review, and Expiring soon, which counts approved volunteers who work with children.
- Search by name or email, done on the screen, as in Records. Filters: status, check, and when added (Last 30 Days, Last 3 Months, This Year).
- Name, Email, Phone, Role, Check, Expiry date, Status, and a menu. Newest first. A labelled list on a phone.
- The whole list comes in one answer, so a community holds at most 1,000. At the limit: "Your community has 1,000 volunteers, which is the most it can hold. Delete one you no longer need."

### One volunteer

Details, checks, documents and actions. The check number shows as dots. **View** shows one number, and each view is audited.

Documents: up to 20, PDF, JPEG or PNG at 10 MB, and private links that last five minutes. Staff tick "These documents hold no child's details". The help says: "Don't keep copies of passports or driver licences. Tick Identity checked instead." (V4). **Identity checked** keeps the date and who ticked it.

Delete asks first, and removes the volunteer, the checks and the documents for good. The contact stays.

### Documents tab

Every volunteer's documents, newest first, with search by the volunteer's name, Open and Remove.

### The emails

- One email when 30 days or fewer are left on a check that covers children, and one once it has run out. From 8:00 in the community's time zone, to every active staff member who holds `volunteers.manage` there (V5).
- It says how many checks need attention and links to the sign-in page. It names nobody. One email covers every check that is due that day.
- Only for approved volunteers who work with children, and only for the check that makes them Current, or did until it ran out. The 8:00 start, the retries, the skipped communities (read-only, suspended or without the plan key, which get the email once they are back) and the switch (`VOLUNTEER_REMINDERS_ENABLED`) work as for Records. All of a community's due checks are claimed together, so staff get one email, not one for each.

### The contact's activity

"Added as a volunteer", "Volunteer approved", "Volunteer rejected", "Volunteer archived". Only staff who hold `volunteers.manage` see them; for others the server leaves them out.

### When the contact goes

Staff can delete a contact: it is hidden at once and erased after 720 hours. A parishioner who closes their own account in the app is erased at once.

- **Hidden:** a volunteer with a check stays in the list under the name on the latest check, marked "Contact deleted", and only Delete works. One without a check isn't shown. No reminder is sent for either. Restoring the contact brings both back as they were.
- **Erased:** a volunteer with no check is erased too. For the others, only what the states ask for stays: the checks with the name and birth date they were made with, the role, the ministry areas, the status and its dates. It becomes Archived, and only Delete works. The emergency contact, notes, previous names and documents are erased with the contact (V6, ADR 0051).

The account-closed email gets one more sentence, for everyone: "If you volunteered, your parish may keep the record of your volunteer checks."

### Errors and access

As in Records: no permission, no plan key, read-only community, offline, and two people editing at once.

## Data

`app.volunteers`

| Column                                                                              | Classification             | Notes                                                                  |
| ----------------------------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------- |
| `org_id`, `community_id`, `id`, `version`, `created_by`, `created_at`, `updated_at` | `internal`                 |                                                                        |
| `person_id`                                                                         | `internal`                 | An adult contact. Null once the contact is gone. Unique in a community |
| `birth_date`                                                                        | `restricted` (encrypted)   | As typed. Erased with the contact                                      |
| `details`                                                                           | `restricted` (encrypted)   | Previous names, emergency contact and notes, one object                |
| `role_title`                                                                        | `confidential` (encrypted) |                                                                        |
| `ministry_areas`, `works_with_children`                                             | `confidential-queryable`   | From a fixed list                                                      |
| `status`, `status_changed_at`, `status_changed_by`, `identity_checked_at`, `…_by`   | `internal`                 |                                                                        |

`app.volunteer_checks`

| Column                                                                                       | Classification           | Notes                                                                                  |
| -------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------- |
| `org_id`, `community_id`, `id`, `volunteer_id`, `kind`, `state`, `recorded_by`, `created_at` | `internal`               |                                                                                        |
| `number`                                                                                     | `restricted` (encrypted) | A government identifier (architecture §12.1)                                           |
| `checked_person`                                                                             | `restricted` (encrypted) | The name and birth date the check was made with, one object. Outlives the contact (V6) |
| `result`, `checked_on`                                                                       | `confidential-queryable` |                                                                                        |
| `expires_on`                                                                                 | `confidential-queryable` | Clear: the reminder and the filter sort on it                                          |
| `soon_reminded_at`, `expired_reminded_at`, `reminder_next_at`, `reminder_attempts`           | `internal`               | The reminder's state                                                                   |

`app.volunteer_documents`: as `app.record_documents`, with a new restricted file purpose, `volunteer_document`.

All under the community key. SQL never filters, sorts or counts an encrypted column. Migrations, expand only: 0072 adds the three tables with RLS and `FORCE ROW LEVEL SECURITY`, the purpose, permission and activity checks, and a definer function that returns organisation and community ids only. 0073 replaces the two contact-deletion functions, whose newest text is in 0065.

## Rules touched

- **Entitlement** `module.volunteers`, then `volunteers.manage`. Held by the three admin roles and by Volunteer Coordinator, which can only see the user list today (V7). A custom role may hold it.
- **Rule 3.** Names and numbers are never searched in SQL. The database keeps an expiry date off a police check, and requires one on any other cleared check except Other.
- **Children.** The register holds adults only. Birth date is checked on the server. No child's record is created, matched or named.
- **Support sessions.** No Volunteers route is on their list, so an operator never reads a check.
- **Audit**, ids only: every change, every document opened, every number viewed, every refusal.
- **Residency, logs.** Sydney only. No name, number or file name in a log or an address.
- **Retention.** Kept until staff delete it. No period is built until the legal question below is answered.

## Contracts

- `POST /v1/volunteers/list`, `/read`, `/create`, `/update`, `/status`, `/delete`, `/identity-checked`, `/checks/add`, `/checks/remove`, `/checks/number`, `/documents/list`, `/documents/add`, `/documents/open` and `/documents/remove`. Ids in the body, `no-store`, writes blocked while a community is read-only.
- `POST /v1/people/activity` gains the four kinds.
- Terraform: `volunteer_reminders_enabled`, false by default.
- No public route, event, collection, island or block.

## Risks

- **A person looks cleared and isn't.** Only a staff member's own look-up counts, with its date, result and their id. No default expiry. The approval rule is on the server.
- **A number or a certificate reaching the wrong person.** Encrypted, shown one at a time, audited, private bucket. A test for each refusal.
- **Someone uses the form to look a person up.** They must already know the name and the email, and then see the phone. Each try that adds someone makes a volunteer and an audit row. A refusal never says why, and is audited.
- **Another community's volunteer.** Organisation and community in every query, and composite keys.
- **A volunteer closes their account to remove the history.** The record that the states ask for stays (V6).
- **The screen seems to give legal clearance.** The help says the state's service decides, and the parish must check whether a role needs a check.

## Laravel parity

| Laravel                                                                 | Core                                                                                                                                           |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| List, cards, search by name and email, status and date filters          | Kept. The In Progress card is Pending review. The Verification Date column gives way to Check, and the date is on the volunteer's page         |
| Expiring Soon counts every expiry                                       | Changed: approved volunteers who work with children                                                                                            |
| Search by `BC-YYYY-NNN`                                                 | Dropped: no page ever showed that number                                                                                                       |
| Entry type (Website or Manual) and its filter                           | Second chunk, when there are two kinds                                                                                                         |
| Manual add and its fields                                               | Kept. Changed: birth date required (it became today when empty), several ministry areas instead of one, and the old `experience` field is Role |
| "Works in compliance with children" tick on the edit page               | Works with children                                                                                                                            |
| Availability and work experience                                        | Second chunk, with the application                                                                                                             |
| Statuses Interview Scheduled and Background Check                       | Dropped: accepted by the server, offered by no screen                                                                                          |
| Gender                                                                  | On the contact, as elsewhere                                                                                                                   |
| Card number, state, expiry; Blue Card number and expiry                 | Kept, as checks                                                                                                                                |
| Verification date and "Compliance Status"                               | Kept, from the newest check                                                                                                                    |
| Background-check email and link that marks it Completed                 | Changed: staff record their own look-up (V3)                                                                                                   |
| Expiry set three years ahead                                            | Dropped (V3)                                                                                                                                   |
| Approve with no check                                                   | Changed: refused for work with children (V3)                                                                                                   |
| Photo ID copy                                                           | Changed: "Identity checked" instead of a copy (V4)                                                                                             |
| Certificate and other documents, Documents tab                          | Kept, with private links. Changed: PDF, JPEG and PNG only (staff could upload any file type)                                                   |
| Media Library choice                                                    | Later, with C3                                                                                                                                 |
| Edit, delete, archive                                                   | Kept. Added: back to review                                                                                                                    |
| Nobody is told that a check runs out                                    | Added (V5)                                                                                                                                     |
| Consent ticks on the staff form                                         | Second chunk: the applicant gives consent, not staff                                                                                           |
| Application, Accept, Reject, details email and form, resend, references | Second chunk (V1)                                                                                                                              |
| Contact activity lines                                                  | Kept, for staff who manage volunteers                                                                                                          |
| Dashboard card                                                          | Second chunk. The old page computed the number and never showed it                                                                             |
| Police verification page                                                | Dropped: it showed fixed sample data                                                                                                           |
| `Volunteer Management` permission, `volunteers` module                  | `volunteers.manage`, `module.volunteers`                                                                                                       |

## Out-of-band

- **ADR 0051** (accepted with this spec): what stays of a volunteer's record when the contact goes. It amends ADR 0020 and ADR 0040, and the wording of the account-closed email, which the project owner confirmed on 2026-12-17.
- **Legal question for the parish's adviser, not blocking:** how long to keep check records after a person stops. The two official pages don't say.
- No new vendor, AWS service or billed resource. Files are cents a month.
- Sensitive: government identifiers and restricted files. It gets the second review.
- Staging: the next milestone proof, which applies the variable.

## Decisions for the project owner

The project owner approved V1 to V7 as recommended on 2026-12-27, with the added sentence of the account-closed email.

- **V1.** Two chunks: the register and checks now, applications together with the website's form. Recommended: nothing can apply before the website exists.
- **V2.** Adults only. Recommended: NSW, Victoria, Queensland and Western Australia generally ask no check of volunteers under 18, and a child's details have their own rules. A helper under 18 is not entered here.
- **V3.** Staff record their own look-up, the expiry is typed from it, and work with children needs a cleared, current check before approval. Recommended. It is stricter than NSW, which also lets a person start while their application is in progress.
- **V4.** No copies of passports or licences: staff tick "Identity checked". Recommended: neither state page asks for a copy, and those copies do the most harm if they leak.
- **V5.** An email 30 days before a check runs out and one when it has, to everyone who manages volunteers. Recommended.
- **V6.** When a contact is erased, the record of their checks stays. The account-closed email, whose words were confirmed on 2026-12-17, gains: "If you volunteered, your parish may keep the record of your volunteer checks." Recommended: the states ask the parish to keep it, and a person could otherwise erase a check that was not cleared.
- **V7.** The Volunteer Coordinator role can manage volunteers, check numbers included. Recommended: it is what the role is for, and it can do almost nothing today.
