# Spec: Family Records: children

Slug: family-records-children
Status: approved (2026-12-19, Adnan Bin Hossen)
Architecture refs: §12.1, §12.2.1, §12.3 point 6; ADR 0017; ADR 0021 point 5 (reserves this chunk; point 2 unchanged); ADR 0020 point 4; design handoff group A ("move a child to another household, and edit a child after adding them"); Laravel decisions page, group A (keep all) and group I ("editing a child's record comes back with A")

## Decisions

Adnan, 2026-12-19, as recommended:

- D1 Delete hides the child for 720 hours. A Community Admin can restore them in that time, then they are purged. Laravel deletes at once; this follows core's adult delete.
- D2 The edit form is never prefilled and needs no fresh second factor, because a write shows nothing. The date of birth must stay under 18.
- D3 Move: within the community; the admin picks a guardian from the new family's adults; old-family guardian links are removed; life events go with the child.
- D4 A family with a deleted child (inside the 720 hours) still refuses Delete family.
- D5 Pastoral notes stay out.

Adnan, 2026-12-19, also as recommended (D6a, D7a, D8a):

- D6 Edit covers every field Laravel had on a contact (given name, family name, date of birth, gender, address, email, phone), sealed under the household key. View gains Gender and Address, so nothing is written that cannot be read back. This is the keep-every-feature rule, and the groups spec (2026-12-06, line 35) already sends "edit a child's gender or address" to this row.
- D7 Add a child to a group is in, Community Admin only (the groups spec sent it to this row). Groups already show a child member as ADR 0017 decides.
- D8 The family badge on the contact page ("Member in <family>") moves to its own small roadmap row; this PR edits that roadmap line.

Abdus (§12 privacy), APPROVED 2026-12-19, with two checks: the move recomputes every household-scoped blind index under the new family's key, and the whole move is one transaction, so a failure leaves everything under the old key:

- O1 Move has to open the child's sealed fields and life events inside the service to re-seal them under the new family's key. It also opens the child's given name for the family-label check, which already happens at add-minor. Nothing is shown, logged or returned, and only ids are audited. So no fresh second factor is asked for, beyond the Community Admin role. Architecture §12.3 point 6 gets this exception named (View, the label check and the re-seal are the only openers), plus an ADR 0017 status note. Recommended: approve.

O2, project owner, 2026-12-19: yes to the five Changed parity rows, with these notes:

- ADR 0020 gets a status note: minors now enter the hide and purge path.
- A hidden child is visible and restorable only by a Community Admin. Until it is purged at 720 hours, a hidden child still counts for the family-delete guard, the sole-guardian rule and the family-label check (`label_contains_child_name`), so a restore is always safe.
- In Edit, a field left blank keeps its value. Only the explicit Clear checkbox removes one.

## Problem

A Community Admin can add a child and link guardians. They cannot correct a child's details, move a child to another family, or remove a child. Laravel could, because a child there was an ordinary contact.

## Scope

In: edit, move, delete and restore a child (API and Family Details); D6 and D7 as decided; the migration and grants these need; purge of deleted children; audit; architecture, ADR 0017 note, roadmap.
Out: pastoral notes; editing guardian rights (unlink, then link); the turned-18 job; moving a child to another community; guardian (member portal) edits; the family badge (D8); a deleted-children list on a hidden family, which cannot exist because a child blocks family delete.

## Behaviour

**Who.** All four actions work like add-minor: the role check comes first, so any caller who is not a Community Admin in the community gets 403 whatever the id (ADR 0017 "Writes about a child"). Link and unlink keep their present order. That caller also gets and a `people.permission.denied` row naming the community; the purpose follows add-minor's. A Community Admin's request about an id that is not a live child of this community (missing, adult, other community, other organisation, or hidden where a live child is needed) gets the empty 404. Responses have byte-equal bodies and the same headers. `people.manage` is not required on the server, so the UI drops its `canManage` condition for child actions and shows them when `roles.communityAdmin` is true. No new capability flag. Entitlement `people.households`; billing `write` on every route. Responses are `no-store`.

**Version.** The Community Admin's household read gives each child's `version` and a `deletedChildren` list (`personId`, `version`, `deletedAt`, `purgeAfter`), and never a name. Every action takes `version`. A stale version returns 409 `version_conflict` and the dialog says "This child was changed. Reload to see the latest."

**Edit.** An Edit action on each child row opens a dialog. Each field (per D6: all seven) is empty, with the help text "Leave empty to keep". The View buttons stay on the row, so an admin can check a value first.

- At least one field is required: the form refuses an empty save, and so does the server, with 400 `invalid_input`.
- A date of birth that makes the child 18 or over gives 422 `invalid_date` ("A child must be under 18. Adults are added with Add adult."). A valid date also writes `birthday_md` and sets `age_basis` to `date_of_birth`.
- A new given name runs the existing family-label check: 422 `label_contains_child_name`, with the existing message.
- Email and phone keep their household-scoped blind indexes. A clash with another person in the family gives 409 `duplicate_contact`.
- Email, phone, gender and address each have a "Clear" checkbox that removes the value (Laravel could clear them). Names and date of birth cannot be cleared.
- Every accepted save raises the version, even if a value is unchanged.
- createPerson keeps refusing gender and address for add-minor, which sets none of them. Only Edit sets them on a child.

**Move.** The admin picks a family with the existing household search, then a guardian from that family's adults. A confirmation names how many guardian links the old family loses. In one transaction:

- read the child's household unlocked, then lock both households in ascending id order, then the child, then the guardian FOR SHARE (ADR 0021 point 7 order, extended to two households); re-read the child, and refuse with 409 `version_conflict` if their household or version changed;
- re-seal every household-sealed field, blind index and life event under the new family's key;
- insert the new guardian link with add-minor's default rights (consent and view), then delete every old link. This bypasses the last-guardian rule on purpose, because the new link exists first.

Refusals:

| Case                                                             | Answer                          |
| ---------------------------------------------------------------- | ------------------------------- |
| Same family                                                      | 422 `same_household`            |
| Target deleted, missing, or in another community or organisation | 404                             |
| Guardian is not a live adult of the target family                | 422 `invalid_guardian`          |
| Target label contains the child's given name                     | 422 `label_contains_child_name` |
| Email or phone clashes in the target family                      | 409 `duplicate_contact`         |
| Child hidden                                                     | 404                             |

Group memberships, RSVPs and tags stay with the child. The activity feed writes nothing for a child, as today.

**Delete.** A ConfirmDialog says: "This child is hidden now and erased after 30 days. A Community Admin can restore them until then." The child then leaves every list, View, count, export, group roster and life-event list. For a Community Admin only, Family Details shows "Deleted children": "Child (deleted <date>, erased on <date>)" with Restore. A restore is allowed even if every guardian is hidden.

**Delete family with a hidden child (D4).** The existing guard already counts hidden children. Everyone gets 409 `household_has_children`. Only a Community Admin sees the wording "including a child deleted in the last 30 days"; everyone else sees "This family has a child". While the child is hidden, the child's last guardian still cannot be deleted and cannot delete their own account (the sole-guardian rule).

**Purge.** `purgeDeletedPersons` also takes children at 720 hours. It runs from the contact sweep, and now also after child delete, restore and the household read, so a community that never opens All Contacts still purges.

**States.** Errors, empty states and offline handling follow the existing family dialogs: Retry on a network error, and the form keeps its input.

**Group add (D7).** The group add-member route keeps its own guard (`groups.manage` and view, 403 by that guard). A Community Admin may include a child id, and the batch uses `childView: isAdmin ? "admin" : "presence"`. The picker shows the child as "Child (<family label>)", to a Community Admin only. For anyone else, and for a hidden child or a child of another community, the whole batch stays 404 (`person_not_found`), as today. Group create's `memberIds` stays adults only. If the "admin" view is passed outside groups-routes.ts, the minor-field-imports allow-list gets that file.

## Data

- No new columns. New `app` UPDATE grants on `persons.given_name_restricted` and `family_name_restricted` (and `gender` and `address` if they are not granted yet). Architecture §12.1's "UPDATE only on N columns" sentence and the manifest note are updated.
- `deleted_at` and `deleted_by` (already `internal`) now apply to children.
- One migration (next free number; written as 0054, renumbered to 0055 at PR time because main took 0054_member_rsvp_source). Expand only. The plan records the previous function bodies for rollback.
  - `persons_before_update`: a child's `household_id` may change only if every non-NULL household-sealed column (`given_name_restricted`, `family_name_restricted`, `date_of_birth`, `email`, `phone`, `gender`, `address`) and every non-NULL `*_bidx` changes in the same UPDATE, and every new ciphertext's key-id header equals the new family's `household_keys.id`. A child's `deleted_at` follows the adult rules (`= now()`, `deleted_by` set).
  - A new trigger on UPDATE of a minor's `life_events` (type, date, place, notes) compares each non-NULL key-id header with the child's current household key. A move that forgets life events entirely is caught by the catalog test and the open-with-new-key test, not by the database.
  - `purge_deleted_persons` purges children after 720 hours. It deletes their group memberships, guardian links, tag links, activity, life events and RSVPs. Children have no user link, no invitation and no form-submission link (refused today), and a foreign-key catalog test (ADR 0021 pattern) fails if a new foreign key to `persons` is not handled.
- A catalog test lists every `bytea` column on `app.persons` and `app.life_events` and fails if one is missing from the re-seal list.
- Life events are re-sealed on all four fields (type, date, place, notes), with the event id as the AAD row id, up to the cap of 50.
- Old ciphertexts survive only in backups until backup retention ends (as architecture §12.2 says for a family delete).
- Foreign keys to `app.persons` (all RESTRICT): guardian_links (both sides), person_activity, person_tag_links, user_links, group_members, life_events, invitations, event_rsvps, form_submissions.

## Rules touched

- §1 rule 4: children stay under a household key, readable only through View by a Community Admin. The re-seal and the label check open keys inside the service and return nothing (O1). Nothing new shows a child's name in a list, count, export or the deleted list.
- Two static tests say who may touch a child's data. `household-key-imports.test.ts` lists the files that may import `householdFieldKeys` or `derivePersonFieldKeys`; the move service (`minor-move.ts`) is on it, and a file that is not on the list fails. `minor-column-readers.test.ts` lists the files that select a contact column without `is_minor = false` (`minor-field.ts`, `minor-move.ts` and `linked-contacts.ts`, each with its reason). The label-check comment is updated.
- Audit, ids only, registered with `defineAuditAction` and `defineAuditPurpose`:
  - `people.minor.updated` (child);
  - `people.minor.moved` (child, old family, new family, new link; plus one `people.guardian.unlinked` per removed link);
  - `people.minor.deleted` and `people.minor.restored` (child);
  - group add uses the group module's existing action.
- Tenancy: the target family, guardian and group are read in the transaction's scope and never trusted from the request. Tests cover two organisations, and another community of the same organisation.

## Contracts

All POST, ids in the body only:

- `/v1/households/members/minor/update`
- `/v1/households/members/minor/move`
- `/v1/households/members/minor/delete`
- `/v1/households/members/minor/restore`

The error codes `same_household`, `duplicate_contact`, `version_conflict`, `label_contains_child_name`, `invalid_guardian` and `invalid_date` answer with a JSON `{code}` body on the four new routes only; add-minor and link keep their present empty-body mapping. Zod changes in packages/contracts: those four bodies, plus the household read's per-child `version` and `deletedChildren`. View gains Gender and Address. The group add route accepts a child id for a Community Admin. OpenAPI is regenerated. No events, no website collection.

## Risks and the tests that pin them

- **Partial re-seal (Abdus's O1 checks).** The email and phone blind indexes are recomputed with the new family's index key (test: the new value matches a lookup under the new key and not under the old one). A failure at any step (for example, the guardian insert or one life event) rolls back the whole move; a test injects a failure after the persons UPDATE and proves the child, their life events and their guardian links are unchanged and still open with the old key. One transaction, the trigger's key-id check, and a test that opens every field with the new key and fails with the old one. A plain `household_id` update on a child still fails.
- **Oracle.** For every route, a non-admin and a Community Admin compare child id against missing id (byte-equal). Hidden-child must-fail tests cover:
  - `listDeletedPersons`, `/v1/people/restore` and `/v1/people/status` with a child id (404);
  - life-event list, create and update;
  - group member list and roster export;
  - unlink (refused for a hidden child);
  - the users-list minor flag;
  - the household delete wording for a non-admin.
- **First child values in four columns.** No child has ever had email, phone, gender or address, and today's readers are safe only because they filter `is_minor = false`. A pin covers every query that selects those columns for decryption: it filters `is_minor = false` or opens under the household key. A must-fail test shows that a child with all four set never appears in All Contacts, the group roster export, the users list or any blind-index lookup.
- **Sole guardian while a child is hidden.** A test shows the last guardian cannot be deleted and cannot self-delete (0052) while the child is hidden, and can once the child is restored or purged.
- **Races.** The lock order above. The edit locks the household, so a rename and an edit cannot both pass the label check. Tests use locks, not timing.
- **Purge boundary.** Rows backdated to 719 and 720 hours. Nothing depends on the real date.

## Laravel parity

| Laravel                                                                    | Core                                                                                                                                                                     |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contact edit for a family member: name, email, phone, gender, DOB, address | Kept (D6); a child is no longer a contact (decisions group I) but keeps every field.                                                                                     |
| EditFamily: change a family's member list, several at a time               | Changed: Move, one child at a time, with a guardian pick, because a child now needs a guardian link. Adults keep Move adult. Project owner confirmed (O2).               |
| FamilyObserver activity log on add and remove                              | Changed: no activity row for a child (the feed writes nothing for a minor since Children's data access); the audit row records it instead. Project owner confirmed (O2). |
| Life events on `family_id`                                                 | Kept: a family's own events stay with the family; a child's events move with the child.                                                                                  |
| Contact delete (immediate)                                                 | Changed: hidden 30 days, then erased, as adults since Contact delete (D1). Project owner confirmed (O2).                                                                 |
| Mobile "remove member"                                                     | Moves to the member portal row; staff use Move or Delete. Project owner confirmed (O2).                                                                                  |
| Edit form prefilled with current values                                    | Changed: never prefilled, because a child's values are hidden until View (ADR 0017); clearing a value is kept. Project owner confirmed (O2).                             |
| Add a contact to a group                                                   | Kept for children (D7), Community Admin only.                                                                                                                            |

## Out-of-band

No legal sign-off, no new subprocessor, no billed resource. Owner items: O1 and O2 approved by the project owner on 2026-12-19. Sensitive chunk (children's data): full plan; independent checks on Sonnet; second review when the PR opens; implementer Haiku.
