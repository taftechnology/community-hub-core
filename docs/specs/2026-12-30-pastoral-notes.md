# Spec: Pastoral notes

Slug: pastoral-notes
Status: approved (2026-12-30, Abdus Salam)
Architecture refs: §6.3, §12.1, §12.3, §12.4, D16; ADR 0017, ADR 0020, ADR 0021, ADR 0034, ADR 0040; new ADR 0053; AGENTS.md §1 rules 1 to 5
Row: `Pastoral notes` (Family Records)

## Problem

On the old site staff keep one text box of "Pastoral Notes" on each family. Anyone who can open Family Records reads it, the family list sends every family's notes to the browser, a save overwrites what was there, and nothing says who wrote it. Core has no pastoral notes. A priest can't note a visit, an illness or a bereavement.

## Scope

In:

- Dated notes on a family, and on a contact (an adult), each with its writer.
- Add, edit and delete a note.
- A new permission, `people.pastoral_notes`.

Out:

- Notes on a child. A child's record has no such box, and a note on a family or an adult holds no child's details (P4).
- Bringing over the old site's notes: the Laravel migration chunk. Each becomes one note with no writer.
- Reminders, attachments, sharing with another parish, search and export.

## Behaviour

### Where

- **Family Records**, on a family's page: a "Pastoral notes" panel after the emergency contacts.
- **All Contacts**, on a contact's page: the same panel. On a contact who is in a family, a line says "Notes about the whole family are on the family's page."

A person without the permission sees no panel and no sign that there are notes.

### Reading

The panel opens closed, with the button "Show notes". Nothing is asked of the server until it is pressed, so notes don't appear on a screen that others can see. Each press, and each further page, is recorded in the audit log: who, when, and which family or contact, never the text (P5). "Hide notes" clears them from the page. So does moving to another family, contact or community.

Notes are listed newest first, 50 at a time: the text as typed, the writer's name, the day and time in the community's time zone, and "Edited" with its day if it was changed. The name is the writer's contact name in this community, or their account name, or "A staff member" when they have neither. A note brought over from the old site shows no name. A writer who no longer belongs to the community shows as "Former staff member". "No notes yet" when there are none.

### Writing

| Field       | Rule                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------- |
| Note        | Required, up to 5,000 characters, plain text with line breaks                               |
| Confirm box | "This note holds no child's details." Unticked at first, needed for every add and edit (P4) |

Help under the box: "Write only what this person could read one day. They can ask to see it."

- The writer can edit their own note. Nobody else can change its words (P6).
- Anyone with the permission can delete a note. It asks first, and the note is gone for good.
- A family or a contact can hold 500 notes. The 501st is refused with a plain message.
- Two people changing a note at once: the second gets "Someone else changed this note", and keeps what they typed.
- Closing the page or leaving it with unsaved words asks first, as other forms do.

### When the family or contact goes

- A deleted family or contact is hidden for 30 days, and so are its notes. Restoring it brings them back.
- When it is erased for good, or the person closes their account in the app, the notes are erased with it. If that person was the last one in their family, the family is erased then too, with its notes.
- A contact's notes follow the contact to another family. A family's notes stay with the family.

### Errors and access

A refused request says "You do not have access to these notes." A sign-in made with a backup code can't open them: "Sign in with your authenticator app or passkey to open pastoral notes." In a read-only community the notes can be read, and the write buttons are off.

## Data

`app.pastoral_notes`

| Column                                                                | Classification | Notes                                                               |
| --------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------- |
| `org_id`, `community_id`, `id`, `version`, `created_at`, `updated_at` | `internal`     | `community_id` not null                                             |
| `household_id`, `person_id`                                           | `internal`     | Exactly one is set                                                  |
| `author_user_id`                                                      | `internal`     | A user id. Null for a note brought from the old site                |
| `body`                                                                | `restricted`   | Encrypted. Never searched, filtered, sorted or counted by its words |

- A family's note is held under the household key, and an adult's under the community key, as their other restricted fields are.
- Migration 0080: the table with RLS and `FORCE ROW LEVEL SECURITY`, composite foreign keys to the household and the person on organisation, community and id (with the unique constraint each needs on `app.households` and `app.persons`), the permission check, and the three erasing functions replaced so that they remove notes (`app.purge_deleted_persons`, `app.purge_deleted_households`, `app.self_delete_member`).

## Rules touched

- **Permission** `people.pastoral_notes`, with `people.view`. The owner, organisation admin and Community Admin hold it. A custom role can be given it, so a parish can make a "Clergy" role (P1). Whoever may give roles today may give this one. Staff, the safeguarding officer and the other fixed roles don't have it.
- **Entitlement.** The family's page needs `people.households`, and the contact's `people.directory`, as today. No new key.
- **Children.** No note on a child, and the confirm box. The server refuses a child's id with the same answer as an unknown id, and refuses a write without the confirmation. The product can't read a note to check. A person recorded as a child stays one after they turn 18, until staff can change that, so they have no notes either.
- **Residency.** Text and keys stay in Sydney. No email, push or outside service gets any of it.
- **Support operators** never read them, also in an admin session. No route is on their list, the permission isn't in their set, and they can't create or give roles (ADR 0034). When operator role management is built (A7b), it must leave this permission to a community's own admin.
- **Audit.** Opened, added, edited and deleted, and each refusal of a person who may not do it, with ids only.
- **Logs, events and usage counts.** No text, and no count of notes about a person.
- **Retention.** Kept until staff delete them or the family or contact is erased.

## Contracts

- `POST /v1/pastoral-notes/list`, `/create`, `/update`, `/delete`. Ids in the body, `no-store` on every answer, writes blocked while a community is read-only. `create` and `update` take `noChildDetails: true`.
- No event, public route, app route, website collection, island or block.

## Risks

- **Notes reaching someone they shouldn't.** One permission, checked in the API. Tests prove that no other answer holds a note or says that one exists: the family and contact lists and pages, activity, groups, memberships, every export, the parish app and support sessions.
- **Another community's note.** Every query names the organisation and the community. The foreign keys tie a note to a family or contact of the same community.
- **Notes left behind after an erasure.** Each of the three functions has a test that counts what is left.
- **A new kind of health and family information.** Permission, encryption, the closed panel and the audit log. Privacy law can let a person ask to see what is written about them, so the help text says so.

## Laravel parity

| Laravel                                                           | Core                                                                  |
| ----------------------------------------------------------------- | --------------------------------------------------------------------- |
| Notes on a family                                                 | Kept                                                                  |
| One text box, overwritten on each save                            | Changed: dated notes, each with its writer (P2)                       |
| No writer or history                                              | Changed: the writer, the day, and "Edited"                            |
| Read and written by anyone with Family Records access             | Changed: its own permission (P1)                                      |
| A person whose email is on a contact in the family passes a check | Dropped: a parishioner never reads staff notes in the product         |
| Shown at once on the family's page, and sent with the family list | Changed: shown when asked for, and never sent with a list (P5)        |
| "Notes" box on the add and edit family forms                      | Changed: notes are written on the family's page                       |
| No notes on a contact                                             | Added: also on a contact, because many contacts are in no family (P3) |
| Any length                                                        | Changed: 5,000 characters a note, 500 notes                           |

## Out-of-band

ADR 0053 records who reads the notes and how they are kept. No new vendor, AWS service or billed resource. No legal sign-off is needed to build it. Before the first real parish uses it, the lawyer who looks at the other open questions should also be asked what a parish must do when a person asks to see their notes.

Treated as sensitive: health and family information, and children's data. It gets the second review.

Staging: not in the check that is ready now. It goes into the one after it.

## Decisions for the project owner

All six were approved as recommended on 2026-12-30.

- **P1. Who can read them.** Owners, organisation admins, Community Admins, and any custom role you give it to. Recommended: these are often about illness, grief or marriage, and today's old-site rule is too wide.
- **P2. Dated notes with a writer,** in place of one box that is overwritten. Recommended: nothing is lost when somebody adds a line.
- **P3. On contacts as well as families.** Recommended: someone who lives alone needs pastoral care too.
- **P4. No child's details, with a box to tick,** as for Records' documents. Recommended: a child's details have stricter rules than these notes do.
- **P5. Closed until "Show notes" is pressed, and each opening recorded.** Recommended.
- **P6. Only the writer edits a note, and anyone with the permission can delete one.** Recommended: nobody can put words in another person's name.
