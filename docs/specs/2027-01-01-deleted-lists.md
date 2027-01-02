# Spec: Deleted lists

Slug: deleted-lists
Status: approved (2027-01-02, Abdus Salam)
Architecture refs: §6.3, §12.4, §15; AGENTS.md §1 rules 2, 4 and 5; ADR 0020, ADR 0021, ADR 0025, ADR 0035, ADR 0043, ADR 0054; new ADR 0056
Row: replaces `Restore one community` for a parish that deletes something by mistake (project owner, 2027-01-01)

## Problem

A parish that deletes a contact, a family or a life event by mistake can bring it back for 30 days. A notice, a bulletin, an event, a record, a volunteer or a form is gone at once, with its files, its RSVPs or its enquiries. Nobody can bring it back, not even us without restoring a whole database.

## Scope

In: notices, bulletins, events, records, volunteers and forms. Deleting one hides it for 30 days, and staff can bring it back in that time.

Also in: production database backups are kept for 30 days instead of 7 (project owner, 2027-01-02). They are for a fault of ours, not for a parish's mistakes.

Out:

- **Groups.** They aren't deleted. They are archived, and staff can restore them already.
- One RSVP, one enquiry, or one document or check of a volunteer or record. Deleting a part stays final, as now.
- Gifts, orders, memberships, campaigns and products. They have rules of their own.
- Pastoral notes, which are deleted with no recovery on purpose (ADR 0053).
- Undoing an edit.
- Restoring a community from a backup. If it is ever wanted it is a piece of its own.

## Behaviour

### Deleting

The Delete buttons stay where they are, with the same permissions. The question changes: "It is hidden now and can be restored until 31 January 2027. Then it is deleted for good." It still says what goes with it, such as the number of RSVPs or enquiries.

From that moment the item is gone everywhere but in its Deleted list: admin lists, counts, the Dashboard, exports, search, reminders, the website, the app and contacts' pages. Its public pictures and PDFs leave the public address at once, as now. An announcement that hasn't gone out is withdrawn, as now, and so is a broadcast to an event's RSVPs. Restoring doesn't start them again.

### The Deleted list

Each of the six screens gets "Deleted" in its status filter, for staff who may delete there. It lists the newest first, with the title or name, who deleted it, when, and the day it goes for good. Each row has **Restore** and **Delete now**.

- Nothing else can be opened or changed there.
- **Delete now** is for something that must not stay, such as a picture published by mistake. It asks first, and can't be undone.
- Empty: "No deleted notices." and so on. Errors and loading are as on the lists themselves.
- A read-only community sees the list without the buttons.

### Restoring

| Item      | Comes back                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Notice    | Switched off. Staff look and switch it on                                                                                            |
| Bulletin  | As a draft with its PDF, or archived if it was archived                                                                              |
| Event     | As a draft, with its pictures and RSVPs                                                                                              |
| Record    | As it was, with its documents. Its status follows its due date                                                                       |
| Volunteer | As they were, with checks and documents. If their contact is deleted, the contact comes back first                                   |
| Form      | Inactive, or a draft if it was never published, with its versions, its recipients and its enquiries, less a child's attachments (D2) |

If a volunteer's contact has been erased for good in the meantime, the volunteer is as erasing leaves one today: gone, or archived with the checks and no contact.

Nothing goes on the website or into the app by itself. Something that was announced once isn't announced again.

Restoring is refused, with the reason in plain words, when:

- another form has taken its web address: "Another form uses this address. Change that one first.";
- the contact was added again as a volunteer: "This contact is a volunteer already.";
- the list is full (500 records, 1,000 volunteers, 200 forms). Deleted ones don't count towards these limits;
- its time is up, or somebody else has restored or deleted it.

### After 30 days

The hourly timer deletes it for good, with everything that belongs to it and its files, 720 hours after it was deleted. A volunteer's checks go with them, as they do today at once when staff delete a volunteer. How long to keep the checks of a volunteer nobody deletes stays open (ADR 0051). That is the same time, timer and switch as for contacts (ADR 0054).

Two things can go sooner. An enquiry older than 24 months is deleted also when its form is in the Deleted list. And when somebody closes their account or their contact is erased, their RSVPs, enquiries and volunteer papers go as now, also from deleted items.

## Data

Migration 0083. `deleted_at` and `deleted_by` on `app.notices`, `app.bulletins`, `app.events`, `app.records`, `app.volunteers` and `app.forms`: `internal`, clear, because the lists sort and filter on them. Both are set or neither. A guard, as on contacts, allows only the present moment.

- The unique rules for a form's address and a volunteer's contact are replaced by ones, with the same names, that count only rows that aren't deleted.
- A public copy's key is cleared when the item is deleted, so publishing it again makes a new copy.
- `migrator` may read deleted rows of these tables, to find the communities where something is due.
- `app` may update the two new columns on records and volunteers, where its rights are by column.
- No new encrypted column. Files stay `ready` until the item is deleted for good.

**The database hides deleted rows, not each query.** A restrictive row rule on the six tables, and on the tables that belong to them, shows the `app` role no deleted item, and lets it write none, unless the transaction has asked for deleted ones. Only deleting, the Deleted lists, Restore, Delete now and the timer ask. So a screen, an export or a public page that somebody forgets, or writes later, can't show one. The rule is on top of the community rule and can't widen it.

## Rules touched

- **Entitlements.** The same module check as on each screen, before the permission.
- **Permissions.** No new key. Seeing the Deleted list, restoring and deleting now need what deleting needs today: `notices.manage`, `bulletins.manage`, `events.manage`, `records.manage`, `volunteers.manage`, `forms.manage`, and `enquiries.view` as well for a form with enquiries.
- **Children.** A child's attachment is deleted at once, also when a whole form is deleted, so AGENTS §1 rule 4 stays as it is. A child's answers stay sealed under their own key for the 30 days and can't be read from the Deleted list. Their key goes with them.
- **Retention.** 30 days is added for these six kinds to §12.4.
- **Audit.** Deleted, restored, deleted now by whom, and deleted by the timer: ids only. Opening the Deleted list of volunteers is audited, as for contacts.
- **Personal data.** Nothing in an address or a log. The list shows a volunteer's name to those who see it today.
- **Support sessions.** Support may delete notices, bulletins and events today and still can. They don't see Deleted lists, restore or delete now.

## Contracts

For each of the six: `…/deleted/list`, `…/restore` and `…/delete-now`, all POST, in `packages/contracts`. The delete routes keep their shape. New errors: 409 `slug_taken`, `already_volunteer`, `contact_deleted`, `limit_reached`, `not_restorable`. No new event, website collection, island or block. No new AWS service and no billed resource.

## Risks

- **A deleted item shows somewhere.** The row rule is the answer, with a test for each table as the `app` role, one for the website's and the app's readers, and one for each function that runs as another role: those that look for due bulletins, records and volunteers get their own condition.
- **Something is deleted that could still come back.** Each kind has a test on both sides of 720 hours, and one in which restoring and the timer meet.
- **A file is deleted too early.** Today a delete marks files for the sweep at once. Each kind has a test that a file can be opened again after a restore.
- **A public copy stays up.** Taking it down stays part of deleting, with its tests.
- **Slower lists.** The rule on enquiries and RSVPs looks at the parent. The plan measures the longest lists before and after.
- **Privacy.** Until now "delete" meant at once for a volunteer's papers and a form's enquiries. Now it means 30 days, unless staff choose Delete now. The question says so before they press.

## Laravel parity

| Laravel                                                                                | Core                                                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Delete on notices, bulletins, events, records, volunteers and forms removes it at once | Changed: hidden for 30 days, then removed. Delete now removes it at once |
| Deleting an event removes its RSVPs; a form, its responses                             | Changed: they go and come back with it                                   |
| No way back                                                                            | New: the Deleted list                                                    |
| Bulk delete of bulletins                                                               | Kept, also for notices, where core added it. Each item lands in the list |

## Out-of-band

ADR 0056. No legal sign-off for the lists: nothing is hidden for longer than the 30 days already used for contacts. No new subprocessor.

Backups: what is deleted for good, by Delete now, by the timer or by erasing a person, can stay in a production backup for up to 30 more days, where it was 7. Nobody reads a backup in the ordinary course of work, and it stays in Sydney. The privacy text for clients must say 30 days before production.

Cost: backups up to the size of the database's own storage are free, 20 GB here. Beyond that AWS charges by the GB. Its published examples for other regions are USD 0.095 a GB each month, about USD 1 for each 10 GB. Sydney's price is not confirmed and has to be read before the production apply. Staging keeps no backups.

Treated as sensitive: children's data, tenancy and deletion that can't be undone. It gets the full spec and plan and a second review.

Staging: the milestone proof after the next one is planned.

## Decisions for the project owner

All five were approved as recommended on 2027-01-02. The same day the project owner chose 30 days for production backups, where 7 was recommended.

- **D1. Groups stay as they are.** Recommended: archiving already does this job.
- **D2. A child's attachments are deleted at once, also with a whole form.** Recommended: it keeps the rule we have for children. The form, its enquiries and adults' attachments come back; a child's enquiry comes back without its files. Until the 30 days are over, a child's answers stay stored, sealed under their own key, where today they go at once with the form. Nobody can read them from the Deleted list, and Delete now removes them.
- **D3. Things come back switched off.** Recommended: nothing should appear on a parish's website or app because somebody pressed Restore.
- **D4. "Delete now" on each row of the Deleted list.** Recommended: a parish must be able to remove something for good the same day.
- **D5. Whoever may delete may restore.** Recommended: no new permission to explain.
