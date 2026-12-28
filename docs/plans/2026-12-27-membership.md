# Plan: Membership

Spec: docs/specs/2026-12-27-membership.md
Status: draft
Slug: membership

Each task is one commit, test first. Existing code to follow: Volunteers for the module, routes, timer and screen (`modules/features/volunteers`, `apps/api/src/volunteers-routes.ts`, `volunteer-reminder-timer.ts`, `apps/admin/src/volunteer*.tsx`); All Contacts for paging and search (`modules/core/people/infrastructure/list-persons.ts`); Groups for choosing a contact; Broadcast Messages for the pace, the daily limit and the RSVP audience; 0072 and 0073 for the migrations.

## Tasks

### 1. Tables, permission and activity kinds

- New module `modules/features/membership`: schema, manifest (feature `module.membership`, permission `membership.manage`, data classes).
- `membership.manage` in the three permission lists, held by the three admin roles; `module.membership` in the capabilities answer.
- `core/people`: activity kinds `membership_added`, `membership_renewed`, `membership_expired` and `membership_status_changed`, with `detail` `{ membershipId, planName, status? }`, in the database check, `db/schema.ts`, `activity.ts` and `packages/contracts/src/people.ts`.
- Migration 0074, generated and then finished by hand: five tables; composite foreign keys with the community between them; the key to `app.persons` on `(org_id, id)`, `ON DELETE RESTRICT`; unique membership and invoice numbers, unique plan names among plans not deleted, unique `(term_id, kind)` and `(membership_id, starts_on)`; checks for type, status, kind, price, `ends_on >= starts_on`, and "a year start and a part-year price only on an Annual plan"; `UPDATE` by column; the broadcast audience checks gain `members`, with no ids; `app.due_membership_communities`, as `app.due_volunteer_communities`, with its own definer read policy on each table it reads.
- Tests: RLS and FORCE RLS; cross-community keys refused; each check; which roles hold the permission.

### 2. When the contact goes

- Migration 0075 redefines `app.purge_deleted_persons` and `app.self_delete_member` from their text in 0073, with the same signatures. Emails, terms and memberships are deleted, in that order, before the delete from `app.persons`. In self-deletion this covers the adults who go with the caller.
- Tests: both paths, with several memberships and terms, and a sweep that holds a member and a non-member; another community's member is untouched; the existing tests of both functions pass unchanged.

### 3. Plans, prices and memberships in the module

- `domain/`: plan and membership field rules, `termFor(plan, startsOn)` (dates and cents), `statusOf(membership, lastTerm, today)`, allowed status changes, the fill-ins. No framework code.
- `infrastructure/`: plans (list with active counts, create, update, delete, the limit of 50 under a lock); memberships (list, cards, read, create, update, renew, status, delete); numbers taken from `membership_settings` under a row lock; notes sealed under the community key. Create, renew, activate and make inactive write the activity line in the same transaction.
- Tests: `termFor` for 29, 30 and 31 January, 29 February, 31 December, each month against each year start, half a cent, A$0; the last day is Active and the next is Expired, in two time zones; a changed plan leaves old terms alone; each refused status change; a second membership of one plan; two creates at once get two numbers; a renewal inside a term, a second future renewal, a draft or deleted plan; an edit of the notes only leaves the amount alone; search by name, number and email; a hidden contact is not listed, counted or found; notes unreadable in the table; audit rows with ids only.

### 4. Routes

- Contracts in `packages/contracts/src/memberships.ts` and `apps/api/src/memberships-routes.ts`: the seventeen routes, entitlement first, then permission. `create` also checks `people.view`, and answers one 409 for a contact that is a child, deleted or of another community.
- Every list that names routes: the snapshot, the billing table and count, the second-factor gate and the write routes of the billing guard.
- Tests: each route without the entitlement, the permission, in a read-only community and from another community; no support session; an amount in the body is refused; `no-store`.

### 5. The emails to members

- `modules/features/membership`: queueing a welcome in the same transaction as create and activate; finding the due renewal and expired emails; claim, finish, fail and skip; noting an expiry with its activity line, also for a member who gets no email.
- `apps/api/src/membership-email-timer.ts` and `mail/ses-membership.ts`: 8:00, 15 minutes and 5 tries as for Volunteers; the pace (`BULK_MAIL_PER_SECOND`) and the shared `SendBrake` of Broadcast Messages; `readMailableAddress` just before each send; the community's name, reply address and postal address as in Broadcast Messages.
- `/templates/test` sends through the same mailer to the caller's own address, and answers 503 while emails are off or the brake holds.
- `MEMBERSHIP_EMAILS_ENABLED` and `membership_emails_enabled` in `infra/`, with the asserts run in a scratch probe first.
- Tests: each window on its edge days (31, 30 and 0 days left, 6 and 5 for a short term, 1, 7 and 8 days after); one row a term and kind over two passes and two timers; renewed, Pending, Inactive, hidden, inactive contact, no address; a template switched off; the edited text is used, and a fill-in is never read twice; a welcome older than 48 hours; the read-only, suspended and missing-plan communities, and one that comes back; the brake holds; one community's failure doesn't stop the others; no name, address or number in a log.

### 6. "Active members" in Broadcast Messages

- `activeMemberIds(tx, { personId? })` in the membership module's `public/`; the audience `members` in the communications domain, `resolveAudience`, the contracts, the routes and the history. The sender asks the plan for `module.membership` too, and checks each person again before their email.
- Tests: Active only, by today's date; a person with two memberships gets one email; an unsubscribed member gets none; a membership that ends between scheduling and sending; without `module.membership`; the existing audiences unchanged.

### 7. The Membership screen: members and plans

- `apps/admin/src/membership*.tsx`: the tabs, the list, add, edit, renew, one member, plans and the plan form. Navigation, role labels, capabilities and activity lines.
- Tests as Volunteers task 7: each state, focus, labels, the confirm steps, and the quote refreshed when the plan or date changes.

### 8. The Membership screen: emails, templates and "Email members"

- The log, the templates with the switch and the test, and the compose page's "Active members" audience.
- Then the browser check of the whole screen at 1440, 768 and 390 pixels, light and dark.

### 9. Documents

- `architecture.md` (§9: online payment in the second chunk; §11.3; §12.1; §12.4: the two lists of what is erased), the staging runbook's rollback note, `docs/roadmap.md` (this row done, a new row `Join and pay online`) and `docs/work-split.md` (A12, and C5's wait for the new row).

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                             | Change that must make a test fail   |
| --------------------------------------------------- | ----------------------------------- |
| Routes need `membership.manage`                     | Drop the permission check           |
| Routes need `module.membership`                     | Drop the entitlement check          |
| Adding a member needs `people.view`                 | Drop that check                     |
| No route is open to a support session               | Add one to the list                 |
| Nothing is written in a read-only community         | Mark one write route as a read      |
| Every answer is `no-store`                          | Drop the header                     |
| The server works out the amount                     | Accept an amount from the body      |
| A child or a deleted contact is never a member      | Drop the check at insert            |
| Notes are encrypted                                 | Store them clear                    |
| One email for each term and kind                    | Drop the unique key                 |
| An email goes only to the contact's present address | Read the address when queueing      |
| The daily limit keeps room for sign-in codes        | Skip the brake                      |
| Emails are off unless switched on                   | Default the variable to true        |
| A test goes to the caller only                      | Take the address from the body      |
| A message to members respects unsubscribe           | Skip the block list for `members`   |
| Erasing a contact erases their memberships          | Drop the block from each function   |
| Organisation and community are in every query       | Drop the community from one `where` |

## Migration wave

Expand only. 0074 adds tables and widens checks. 0075 replaces two functions; they still do all they did, and the deployed service can call them.

## Rollback

Deploy the version before. The tables stay unused and no email goes out. The two functions keep working. Take `membership.manage` off custom roles first, and delete or stop any scheduled message to members, which the older sender doesn't know.

## Checks

`pnpm gate`, the membership, people, communications, access, contracts, db, API and admin suites, `terraform test`, the browser check, one independent check and a separate second review. No staging apply.
