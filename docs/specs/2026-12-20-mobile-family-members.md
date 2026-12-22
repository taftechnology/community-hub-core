# Spec: Family members in the app (A10d3b)

Slug: mobile-family-members
Status: approved (2026-12-21, Abdus Salam)
Architecture refs: §1 rules 1 to 5; §11.1 (member sessions); §12.1 (classification); §12.2.1 (encrypted fields); §12.3 points 1, 2, 6 and 11 (children); §13.6 (compatibility); ADR 0017 (children's data access), ADR 0020 and ADR 0021 (contact and family deletion), ADR 0039 (member sessions), ADR 0040 (member self-deletion), ADR 0041 (community hostnames), ADR 0042 (certificate requests); new ADR 0044 (guardians and their children in the app); owner decisions 2026-12-21 (a second step before a parent sees a child; adults see each other's name and relationship only); owner decisions 2026-12-20 (year of birth, removing a child, what a parent sees, a clashing email or phone)

## Problem

A parishioner using the installed Parish Hub app (`parish-hub-au`) can open My Family, add a spouse, a parent or a child, and remove them. Laravel answers three calls for it. Core answers none, so the screen is empty on core and a parent has no way to put their own child on the parish's records.

- `GET /api/mobile-app/family-members`
- `POST /api/mobile-app/family-members/add`
- `DELETE /api/mobile-app/family-members/{id}`

Laravel does not know what a child is. It stores a child's name, date of birth and gender as plain contact fields that every staff member with contact access reads. It shows them to everyone in the family who signs in, lets any of those people remove the child, and leaves the child's record behind as a loose contact.

ADR 0017 point 2 says a child's details are entered by their parent through member surfaces, and point 3 lets the guardian read them. This chunk ships the entry. The read needs a second step the installed app does not have (project owner, 2026-12-21), so it ships with the next app release, in its own chunk (A10d3e).

## Scope

In:

- The three app calls above on community hosts, at `/api` and `/api/v1`, for a member token bound to that community (ADR 0039, ADR 0041).
- Adding a child from the app: held under the family's own key, with the parent linked as guardian.
- A child known by year of birth alone. Core can store only a full date today.
- Removing an adult: taken out of the family, contact kept.
- Delete my account also deletes the family members that parishioner added in the app, under the rules below.
- The Community Admin's View of a child's date of birth shows the year when only the year is held, and a child's edit can replace the year with a full date.
- ADR 0044, with status notes on ADR 0017 and ADR 0040.

Out:

- **A parent seeing or removing their own child in the app.** Both need a second step after sign-in, and the app has no screen for one. They ship together as A10d3e with the next app release: a parent cannot remove a child they cannot see. ADR 0044 records the decisions already made for it.
- The next app release itself. This chunk accepts the new fields; the app sends them in the next release, listed under "For the next app release".
- Editing a family member from the app. The app has no edit screen.
- Adding a child by year alone in the admin. Staff's Add child keeps its full date of birth.
- Linking a second parent as guardian from the app. A Community Admin does it in Family Records.
- Turning a child into an adult at 18. Core has no way to do that for any child today (the `app` role cannot update `is_minor`). This chunk neither adds it nor makes it worse.
- RSVPs or certificate requests made for a chosen family member.

## Behaviour

Every answer carries `Cache-Control: no-store`. Every call checks in this order: a malformed id (remove only), the member session and its community, the rate limit (add and remove), the community (`mobile.listing` and `people.households`, otherwise 404), then `memberAccess` (an active member linked to a visible adult contact, otherwise 401).

### List

- The caller comes first, always with `relationship: "Head of Household"`, then the family's other visible adults, oldest record first, at most 100 people.
- The answer is `{success: true, data: {family_id, family_name, members: [...]}}`, as Laravel's. Ids are opaque strings.
- A contact staff have deleted is not listed.
- Each person has `id`, `name`, `relationship`, `email`, `phone`, `gender`, `dob`, `address` and `avatar_initials`. A value that is not shown or not recorded is null.
- **The caller** sees all of their own fields: gender as `Male`, `Female` or `Other`, and `dob` as `YYYY-MM-DD`.
- **Another adult** is shown with their name, relationship and initials only. Email, phone, gender, date of birth and address are null (project owner, 2026-12-21).
- **A child is never listed,** not even to their own guardian, with no count and no hint. A Community Admin sees the child in Family Records.
- `relationship` is the value chosen when the person was added, while the person who added them is still in the same family. Otherwise it is `Member`.
- `family_name` is the family's label. A caller with no family, or whose family staff have deleted, gets `family_name: "My Family"`, no `family_id`, and only themselves.
- The list opens no child's field and no other person's restricted field, so it writes no audit row.

### Add

Body: `name`, `relationship`, and optionally `email`, `phone`, `gender`, `dob`, `address`, plus the new optional `first_name`, `last_name`, `birth_year` and `is_child`. An empty string counts as missing.

`relationship` is one of Spouse, Son, Daughter, Parent, Sibling, Grandparent and Other. `name` is split at its last space, as registration does; when `first_name` and `last_name` are both sent they are used instead.

**Child or adult.** The first line that applies decides:

| Sent                                              | Result                                                                                                                                                |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dob`                                             | The age on today's Sydney date decides. Under 18 is a child, whatever else was sent. 18 or over is an adult, but with `is_child: true` it is refused. |
| `birth_year`                                      | A child, when a person born that year can still be under 18 this year. Otherwise refused.                                                             |
| `is_child: true`, no date and no year             | Refused: the year of birth is needed.                                                                                                                 |
| `is_child: false`, no date and no year            | An adult: the person adding them has answered that they are not under 18.                                                                             |
| None of them, and Spouse, Parent or Grandparent   | An adult, declared by the person adding them.                                                                                                         |
| None of them, and Son, Daughter, Sibling or Other | Refused: the year of birth is needed. The server cannot tell, so it never guesses "adult".                                                            |

"Can still be under 18 this year" means the birth year is not after this year and not more than 18 years before it. The switch never overrides a date or a year that says child. Someone who turns 18 later this year is still a child, and so is someone who turned 18 earlier this year and gave only the year.

**A child** is stored with a name, relationship, date or year of birth, and gender, all under the family's key. An email, phone or address sent with a child is not kept. The caller is linked as guardian in the same transaction with consent, view and manage, and without pickup. The record's source is Mobile App Family.

**An adult** is stored with every field sent, under the community key, with the same source. When an email or phone already belongs to another contact in the community, hidden contacts included, the person is still added without that value, and the answer is the same as for any other add. The existing contact is not changed or linked.

**No family yet.** The server creates one named "<caller's family name> Family" and puts the caller in it, in the same transaction. A caller whose family staff have deleted, and can still restore, is refused instead (below).

**The answer** is `{success: true, message: "Family member added successfully", data: {id, name, relationship}}`.

**Refusals**

- 422, in the shape the certificate calls use, with one message per field: a missing or unusable name, an unknown relationship or gender, an unusable email, phone, address or date, a date or year in the future, a year that is not a child's, `is_child: true` with an adult's date, or a year needed and not sent ("Enter the year of birth for anyone under 18.").
- 422 when a child's first name is a word in the family's name ("Please contact your parish to add this person."). Staff who are not Community Admins read a family's name, so a child's name may not be in it (ADR 0017 point 7).
- 422 when staff have deleted the caller's family ("Please contact your parish to add this person."). It is not given a second family while the first can be restored.
- 429 above ten adds and removes a minute, or above 20 people added by one parishioner in 24 hours, removed ones included.

The installed app shows its own general error for every refusal, so a parent who adds a son without a date there is not told why. The next release tells them.

### Remove

- **Yourself:** 403 "You cannot remove yourself from the family".
- **An adult** is taken out of the family. The contact, and their sign-in if they have one, stay. Any signed-in adult of the family may do this, as in Laravel.
- **An adult who is a child's guardian** cannot be removed in the app: 409 "This person cannot be removed in the app. Please contact your parish." It says nothing about a child.
- **Anyone else** gets one answer, 404 "Member not found in your family": an unknown id, a person of another family or community, a hidden person, and any child, the caller's own included. With no family it is 404 "Family not found".
- Success is `{success: true, message: "Family member removed successfully"}`.
- Two removals of the same person at once: the first succeeds and the second answers 404.
- Every 403, 404 and 409 that reached the family check writes one ids-only denial row, with the id that was sent.

### Delete my account

ADR 0040's deletion also deletes, at once and in the same transaction:

- **each child the parishioner added in the app** whom they still guard, and who has no other visible guardian;
- **each adult the parishioner added in the app** who is still in their family, has no sign-in of their own, and is nobody's guardian.

A child staff have hidden is included, so it never blocks the deletion. Everything attached to those people goes too, by the statements ADR 0040 already uses for the parishioner.

A child staff added, or a child added by someone else, still refuses the deletion with `sole_guardian` when the parishioner is their only visible guardian. A child with another visible guardian stays, and loses only the parishioner's link.

The audit row `access.member.self_deleted` also carries the ids of the family members deleted.

### In the admin

- An adult added in the app appears in Family Records and All Contacts like any other, with the source Mobile App Family, which the contact source filter already has. A child appears in Family Records only: a Community Admin sees "Child n" with each field behind View, and other staff see only the number of children (ADR 0017). All Contacts never lists a child.
- View on a child's date of birth shows "2015 (year only)" when only the year is held. It needs the same fresh second factor and writes the same audit row.
- Editing a child with a full date of birth replaces the year. Leaving the date empty keeps the year.
- Relationship is not shown in the admin. Laravel uses it only for the app.

## Data

Migration `0058_mobile_family_members` (0057 is lane B's; if 0058 is taken when task 1 starts, the next free number). Expand only: three nullable columns on `app.persons`, which already has `org_id`, `community_id`, RLS and FORCE RLS.

| Column               | Type  | Class        | Notes                                                                                                                                                                              |
| -------------------- | ----- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `birth_year`         | bytea | restricted   | A child's four-digit year when no full date is held. Sealed under the household key, label `people.birth_year`. Never set for an adult. Nothing in SQL reads the value.            |
| `relationship`       | bytea | confidential | One of the seven values. Sealed under the household key for a child and the community key for an adult, label `people.relationship`. Nothing in SQL reads the value.               |
| `added_by_person_id` | uuid  | internal     | The contact who added this person in the app. Set at insert, never updated (no UPDATE grant). No foreign key: it may outlive that contact, and then names nobody. SQL compares it. |

Rule 3: SQL filters on `household_id`, `is_minor`, `deleted_at`, `added_by_person_id` and `created_at`. None is encrypted.

- `persons_age_basis` gains `birth_year`. New check `persons_age_basis_birth_year`: the basis is `birth_year` exactly when `birth_year` is not null, and then `is_minor` is true. The date and birthday checks are unchanged, so a child known by year has no `date_of_birth` and no `birthday_md`, and never appears in a birthday list.
- `app.persons_before_update` is re-created from 0055 with both sealed columns in its three lists, so a child cannot move to another family with either still under the old key.
- `GRANT UPDATE (birth_year, relationship)` to `app`, for the move and the edit.
- `app.self_delete_member` is re-created from 0056 with the family members above. Its return type, owner, search path and grants are unchanged.
- `app.purge_deleted_persons` is unchanged: the new columns go with the row.

Recovery note, in the migration: delete or give a full date to every row whose basis is `birth_year`, restore the two function bodies from 0055 and 0056, restore the check, then drop the columns.

## Rules touched

- **Rule 4 (children).** Unchanged. This chunk lets a guardian enter a child's details and shows them to nobody new. ADR 0044 records the entry and the decisions for the later read.
- **Entitlements:** `mobile.listing` and `people.households`, as for certificates. **Permissions:** none new; a parishioner holds none.
- **Consent (§12.3 point 2):** the parent enters the child's details themselves, and the link's `consent` right and the audit row record who and when. Core has no consent record with a notice version on any screen yet. This chunk does not add one.
- **Residency:** stored and processed in ap-southeast-2; the parishioner reads it signed in (rule 1's first exception).
- **Retention:** nothing changes.
- **Certificates (ADR 0042):** once a family has a child, every certificate request from it is treated as a child's. Adding a child in the app has that effect from then on.

## Contracts

App (community hosts; each at `/api/...` and `/api/v1/...`; compatibility router, Laravel's shapes): the three calls under Problem. The id in the DELETE path is an opaque id (rule 5).

Staff: no new route. The View answer for a child's `dateOfBirth` may now be a four-digit year. No event, website collection, island or block.

### For the next app release

- The question "Is this person under 18?", sent as `is_child`, with no answer chosen in advance: the person has to choose. On Yes, the year of birth is required (`birth_year`) and the full date is optional.
- `first_name` and `last_name`, so "Anna van der Berg" is not split at the last space.
- The server's message on a refused add.
- **A bug to fix:** `app/(main)/add-family-member.tsx` line 155 turns the picked date into UTC, so in Australia a date can be saved one day early.

## Risks

- **A child's details shown in the app.** Mitigation: the list and the remove read adults only (`is_minor` false in the query), with must-fail tests for the child's own guardian and for a second adult.
- **A child stored as an adult,** in clear columns every contact reader sees. Mitigation: with no date, no year and no answer, the table above never guesses "adult" for a Son, Daughter, Sibling or Other. A parishioner who answers No to "under 18" about a child, or picks Parent for one, makes a false statement the server cannot detect; staff's Add adult has the same limit. A database check already keeps a child's name out of the clear columns.
- **Self-deletion deletes too much.** Mitigation: only people this parishioner added, by `added_by_person_id`; a test for each case that must be kept.
- **Two adds at once create two families, or an add crosses an account deletion.** Mitigation: every path locks the family first, then the caller, then the other person. `app.self_delete_member` locks the caller first today, so this chunk changes it to the same order.
- **A personal value in a log or an audit row.** A canary test adds a child and an adult with recognisable synthetic values and checks captured logs and audit rows.
- **Accepted by the project owner (2026-12-21):**
  - Adults of one family see each other's name and relationship. If a parishioner adds someone with an email address and that person later signs in with it, each sees the other's name.
  - An added adult keeps no email or phone that another contact holds. The app never shows another adult's email or phone, so it gives no hint.
  - A parent does not see the child they added, so they may add the same child twice. A Community Admin sees both and deletes one.
  - The 409 on removing an adult can suggest that they are a guardian, but not whose. ADR 0017 point 7 accepts the same for staff.

## Laravel parity

| Laravel                                                                          | Core                                                                                                          | Why                                                |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| List: the caller as Head of Household, the family's name, "My Family" with none  | kept                                                                                                          |                                                    |
| List: every field of every adult                                                 | changed: the caller's own fields in full; name and relationship for the others                                | project owner, 2026-12-21                          |
| List: every field of every child, to every family member                         | changed: children are not listed until the parent's second step ships (A10d3e), and then only to the guardian | rule 4; project owner, 2026-12-21                  |
| `Member` when no relationship is stored                                          | kept; also when the person who added them has left the family                                                 | the word describes one person's view               |
| Caller matched by email                                                          | changed: by the account's linked contact                                                                      | ADR 0039                                           |
| Add: always a new contact, never matched to an existing one                      | kept                                                                                                          |                                                    |
| Add: a duplicate email or phone is saved                                         | changed: the person is added without it                                                                       | one contact per address; owner decision 2026-12-20 |
| Add: the family is created as "<full name> Family"                               | changed: "<family name> Family"                                                                               | a family's name should not carry first names       |
| Add: relationship is any text                                                    | changed: the seven the app offers                                                                             | keeps names and notes out of the field             |
| Add: a date of birth is never needed                                             | changed: a year at least, for a child, and when the server cannot tell                                        | owner decision 2026-12-20                          |
| Add: the answer holds the whole contact                                          | changed: id, name and relationship. The app reads only `success`                                              |                                                    |
| Remove: anyone but yourself, by any family member                                | kept for adults, except an adult who is a guardian (refused); children wait for A10d3e                        | rule 4; no child without a guardian                |
| Remove: only leaves the family                                                   | kept for adults; a child will be deleted, restorable for 30 days (A10d3e)                                     | owner decision 2026-12-20                          |
| Delete account: deletes everyone added in the app in that family with no sign-in | changed: only those this parishioner added, and never a guardian or a child someone else also guards          | another parishioner's family must not lose people  |
| List: no limit                                                                   | changed: at most 100 people                                                                                   | a list must stay fast                              |
| Ids are numbers                                                                  | changed: opaque strings, which the app already passes through                                                 | core's ids                                         |
| Gender is any text                                                               | changed: Male, Female or Other, the three the app offers                                                      |                                                    |
| A failure answers 500 with the database's message                                | changed: 503 with a general message                                                                           | an error text can hold personal data               |
| Status messages and codes                                                        | kept, plus 409 and 429                                                                                        |                                                    |
| No audit                                                                         | changed: ids-only rows for add, remove and refusals                                                           |                                                    |

Nothing is dropped. Seeing and removing a child are missing from the app until A10d3e.

## Out-of-band

- **ADR 0044 (privacy, ADR level):** decided by the project owner on 2026-12-21.
- **One chunk (AGENTS.md §3):** two modules change, `core/people` and `core/access`. The rest is the wiring those need, in one migration wave.
- No new vendor, subprocessor, AWS service or billed resource. Staging stays parked; the next milestone proof covers this chunk with A10d3a and A10d3c.
