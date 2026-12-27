# Spec: Family and forms on a contact's page

Slug: contact-family-and-forms
Status: approved (2026-12-27, Abdus Salam)
Architecture refs: §6.3, §12.1, §12.3, §12.4, D16; ADR 0017, ADR 0034; AGENTS.md §1 rules 2 to 5
Rows: `Family badge on the contact page` and `Form submission contact history` (lane B, both All Contacts)

## Problem

On the old site a contact's page says which family the person is in, and its Activity Logs list the forms they sent. In core, staff have to look in Family Records and Enquiries for both.

## Scope

In:

- "Member in <family>" on an adult contact's page.
- A line in a contact's Activity Logs for each form submission that is linked to them, and for each newsletter sign-up they confirm on the website.

Out:

- A link from the contact to the family or to the enquiry. The old site has neither.
- Submissions linked before this release. Production has none, and the Laravel migration chunk decides about old history.
- A second line for an event RSVP: it already writes its own.
- Children. They have no contact page and no activity (ADR 0017), and a child's submission is never linked to a contact.

## Behaviour

### Family

Under the Contact Details heading, for an adult contact:

| Case                                                                         | What staff see                                       |
| ---------------------------------------------------------------------------- | ---------------------------------------------------- |
| In a family with a name                                                      | "Member in Example Family"                           |
| In a family without a name                                                   | "Member in a family without a name"                  |
| In no family, or the family is deleted                                       | "Not in a family"                                    |
| Loading                                                                      | A placeholder line                                   |
| The read fails                                                               | "The family could not be loaded." and a Retry button |
| No "see restricted details" permission, or Family Records is not in the plan | Nothing, and no request is sent                      |

The rest of the page doesn't wait for it, and works if it fails. A long name wraps and doesn't widen the page at 390 pixels.

### Forms

- When an adult's form submission is linked to a contact, new or existing, one line is written: type "Form Submission", action "Submitted", by "System", with the time.
- Staff who hold `enquiries.view`, in a community with Forms in its plan, read "Submitted form: <title>". Everyone else who may open the Activity Logs reads "Submitted a form". A form's title can say something private about a person, such as a request for help, and only holders of `enquiries.view` may read submissions today (F1).
- The title is read live and only while the submission exists. After staff delete the submission, or the 24-month job does, the line stays and reads "Submitted a form" for everyone.
- When a person confirms a newsletter sign-up from the website, their contact gets one line: type "Newsletter", action "Signed up", title "Signed up for the newsletter", by "System". A link that is opened again writes nothing more. Everyone who may open the Activity Logs reads it: the page already shows whether a contact gets the newsletter.
- A submission that is not linked writes nothing: a child's, one that matches a deleted contact, or one whose email and phone match two people.

## Data

| Change                                                                                                             | Classification | Notes                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | -------------- | ----------------------------------------------------------------------------------------- |
| `app.person_activity.kind` check gains `form_submission` and `newsletter_signed_up` (`NOT VALID`, then `VALIDATE`) | `internal`     | `detail` = `{ submissionId }` or `{ signUpId }`, an id only. Never a title or an address. |

Migration 0070, expand only. No new column, table, index or grant. The family's name stays `restricted`, encrypted under the household key, and is opened by the existing reader. Nothing filters or sorts on it.

A line is erased with the contact, as every activity line is.

## Rules touched

- **Entitlements and permissions.** No new key. The family read needs `people.directory`, as every contact route does, then `people.households`, then `people.restricted.read`, the two that Family Records needs to show a family's name.
- **Audit.** Each family read that opens a family writes `people.household.read` with the household's and the person's ids. A refusal writes `people.permission.denied`. The activity read is unchanged.
- **Children.** A child's id gets the same empty 404 as an unknown one, whoever asks. A family's name can't hold a child's name (the existing check when it is saved).
- **Support sessions.** The new route is not on the support session's list, so an operator can't read a family's name.

## Contracts

- New `POST /v1/people/family`: `{ communitySlug, personId }` answers `{ family: { label } | null }`, where `label` may be null. 403 without the entitlement or the permission, 404 for a child, another community's or an unknown contact. `no-store`. No personal data in the address.
- `POST /v1/people/activity`: the kind `form_submission`, with `detail` `{ submissionId, formTitle? }`, and `newsletter_signed_up`, with `{ signUpId }`. `formTitle` is only in the answer, never stored. An admin that doesn't know a kind skips the line.
- `forms` exports `readSubmissionFormTitlesIn`. No event, port, island or website collection changes.

## Risks

- **A family's name shown to staff who may not see it.** The server checks, not only the page. A test for each missing permission.
- **A form's title shown to staff who may not read enquiries.** The server leaves the title out, and a test pins it.
- **A line for the wrong person.** The line is written in the transaction that links the submission, and only when that link was made.
- **Tenancy.** The titles are read by organisation and community in the query's own `where`, not only by RLS.
- **The contact save fails because of the line.** Both roll back together, as today when the link fails: the submission itself is already saved, and staff still see it in Enquiries.

## Laravel parity

| Laravel                                                       | Core                                                                   |
| ------------------------------------------------------------- | ---------------------------------------------------------------------- |
| "Member in <family>" on the contact page                      | Kept, for staff who may see family names                               |
| "Member" when the contact has no family                       | Changed: "Not in a family", which says what it means (F2)              |
| Activity line "Submitted form: <title>"                       | Kept, with the title for holders of `enquiries.view` (F1)              |
| Only super admins see the log                                 | Changed earlier: holders of `people.manage` (Contact Details spec, D2) |
| The same line for a website newsletter sign-up                | Kept, in its own words: "Signed up for the newsletter" (F3)            |
| The line matches the contact by email alone, in any community | Changed: it follows the submission's own link, in one community        |
| The line keeps the form's title for good                      | Changed: the title goes when the submission is deleted                 |

## Out-of-band

No legal sign-off, architecture decision, new subprocessor or billed resource. `architecture.md` gets the new route in its permissions table and the new kind.

Treated as sensitive: it opens an encrypted, restricted family name. It gets the second review.

Staging: covered by the next milestone proof. No apply of its own.

## Decisions (project owner, 2026-12-27)

- **F1.** Only staff who may open enquiries read a form's title in the Activity Logs.
- **F2.** A contact with no family reads "Not in a family".
- **F3.** A newsletter sign-up keeps its activity line, as on the old site. The draft proposed to drop it.
