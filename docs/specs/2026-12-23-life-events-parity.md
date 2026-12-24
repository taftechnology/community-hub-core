# Spec: Life events: Laravel parity

Slug: life-events-parity
Status: approved (2026-12-23, Adnan Bin Hossen)
Architecture refs: §12.1, §12.2, §12.2.1, §12.3 point 6, §12.4, §19.2; ADR 0017 (children's data access; each life-event field has its own View) and its 2026-12-19 status note; ADR 0020 and ADR 0021 (720-hour hide, `SECURITY DEFINER` purge); spec `docs/specs/2026-11-02-life-events.md` (deferred title, delete, family events); roadmap row "Life events: Laravel parity"; work-split B6 (photos may follow as their own row); design handoff ("Family Records list, Family Details, life events"); admin screens canvas, Family Details board (Overview and Life Events tabs, "Add life event"); Laravel decisions page (group A keep all; children rule).

## Decisions

Adnan, 2026-12-23, as recommended:

- D1 Photos are **not** in this chunk (revised by Adnan after the spec check: they need an admin CSP change and an apply, a files-module entitlement change and an EXIF decision, and would take the chunk past two modules, AGENTS.md §3). They become their own row, "Life events: photos", after this merges.
- D2 Title is required on create and on edit of an adult's or a family event. An event saved before this chunk has no title. An adult's or family event with no title shows its type label in the title's place, marked "No title saved", until someone edits it; the edit form then asks for a title. A child's event never falls back to its type (see Behaviour).
- D3 A family event belongs to the family, not to a person. It is sealed under that family's household key, so purging the family erases it with that key.
- D4 The Family Records list gains a Life Events column: the family's events plus its adults' events. A child's events are never counted, for anyone (ADR 0017: no count of a child's life events). The column and the number are sent and shown only to a caller holding `people.restricted.read`.
- D5 Deleting a person's event writes a `life_event_deleted` entry on that person's Activity Logs; a restore writes `life_event_restored`. A family event writes no Activity Logs entry, as in Laravel (Laravel logs only when a member is set).

Project owner (§12), 2026-12-23: O1 (a), O3 approved, O4 yes to all; O2 (a) and the O3 photo guard recorded for the photos row. See Out-of-band.

## Problem

Staff moving from Laravel cannot give a life event a title, cannot record an event that belongs to the whole family (a wedding anniversary, a house blessing), cannot delete an event entered by mistake, and the Family Records list does not show how many events each family has. Laravel does all four.

## Scope

In:

- A required title on every new or edited adult or family event, and on every new child's event.
- Family events: an event on the family with no member.
- Delete and restore an event (adult, child and family), per O1.
- A Life Events count column on the Family Records list.
- Activity Logs entries for a deleted and a restored person event.
- A Life Events tab on Family Details (canvas board).

Out:

- Photos (own row, D1).
- Editing a child's event (the admin cannot today, roadmap open item; unchanged).
- Laravel's cross-family Life Events index and show pages (their page files are missing in Laravel at d4ddcf4, so the routes render nothing).
- The Laravel `metadata` JSON (no screen writes it).
- Life events in any export, website collection, the mobile app or search.
- Re-keying when a minor turns 18 (still nothing flips `is_minor`).

## Behaviour

**Who may do what.** Unchanged from `docs/specs/2026-11-02-life-events.md` and ADR 0017, plus delete and restore:

| Action                          | Adult's or family event                                          | Child's event                                                                     |
| ------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| List                            | `people.restricted.read`                                         | `community_admin` (ids only; each field a View with a fresh second factor)        |
| Create                          | `people.manage` and `people.restricted.read`                     | `community_admin` alone (as `refuseWrite` today)                                  |
| Update                          | `people.manage` and `people.restricted.read`                     | not offered in the admin (unchanged)                                              |
| Delete, Restore, Deleted filter | `people.delete` and `people.restricted.read` (as contact delete) | `community_admin` alone; no fresh second factor (a write shows nothing, as B5 D2) |

Every route needs the `people.households` entitlement and answers the shared empty 403 when it is off. A child's id, or a child's event id, answers as missing (404) to anyone else. Denials record `people.permission.denied`.

**Title.** Text, trimmed, then 1–200 characters (Unicode code points, the same count in the contract and the domain); the trimmed value is stored. A blank or too-long title is refused with 400 and an empty body, as every life-event validation failure is today (the service's code is `invalid_life_event`; amendment A2). Encrypted like the other fields (label `people.life_event_title`).

- Adult's and family events: the card shows the title, or the type label marked "No title saved" for an old row.
- Child's event: the title is one more hidden field with its own View (purpose `people.minor_view.life_event_title`). An old child's event answers the title View with null, shown as "No title saved". The child's panel never shows a type or title without its View. The admin adds (title required) and deletes a child's event but offers no edit, so an old one keeps no title unless a `community_admin` updates it through the existing update route, which then requires a title like any update (amendment A2).

**Family Details, Life Events tab.** The tab lists the family's events and its adult members' events, newest date first; equal dates then by event id, newest first (ids are UUIDv7). Each card shows title (or type, as above), type, date, place, notes, and "Family" or the member's name, with Edit and Delete as allowed. The per-adult panels inside each member row are replaced by this tab. An adult with no family has no life events screen (unchanged). A child's events stay in the child's own panel, Community Admin only. Hidden adults and hidden events are left out. A family with more than 200 events shows the newest 200 and says "Showing the newest 200" (driven by `truncated`); the Deleted filter has the same limit; the per-person cap of 50 stays, and a family has its own cap of 50 family events (409 `too_many`, as today).

Add life event on the tab has "Who is it about": the family (default) or one adult member. For a family event the form shows, below notes: "Don't record a child's details here. Add them to the child's own record." This warning is the only control on what is typed (O3). A family event cannot move to another family or become a person's event, and a person's event cannot change person (Laravel allowed a member change on edit: Changed).

**Delete.** Each card has Delete. The confirm dialog names the title (adult or family; the type for an old row without a title); a child's says "Delete life event N". Per O1 (a): "It is hidden now and can be restored for 30 days. After that it is erased." Delete takes the event's `version` (409 if stale). After a delete, focus moves to the list heading, the list refreshes and a status message is announced.

**Deleted filter and restore (O1 a).** The tab and a child's panel have a Deleted filter for the people in the table above. It lists hidden events with their normal fields, the date they were hidden and Restore; a child's hidden event shows "Life event N" and no Views. Every View of a hidden child's event answers 404, checked before the fresh second factor is used up; update, and delete of an already hidden event, answer 404. Restore takes `version`. A hidden event does not count toward any cap, the count column or the list. An event hidden 720 hours or more is left out of the Deleted filter and its restore answers 404 (as ADR 0021 point 1), even if the sweep has not purged it yet. Restore answers 409 `too_many` when the person or family already has 50 visible events. Restoring a person event whose person is hidden, or a family event whose family is hidden, answers 409 `subject_hidden`; for a non-admin, a child's event answers 404 before any 409. An adult in a hidden family keeps their own events (ADR 0021 point 1).

**Hidden subjects.** A hidden person's events are left out of every list and count, and return when the person is restored. A hidden family's tab answers 404 as Family Details does today.

**Count column.** "Life Events" after Adults (the list's members column; amendment A4) on the Family Records list, shown as "N events" ("1 event", "0 events"). Not sortable or filterable; it is a plain count of ids, no field is opened. Absent from the response, and the column absent, for a caller without `people.restricted.read`.

**States.** No events: "No life events recorded" with an Add life event button. A caller without the permissions a route needs gets the shared 403 for any id, before any lookup. For a caller who holds them: a missing event, another community or organisation, or a child's event for a non-admin answers 404, empty body (amendment A3). Stale version: 409. Hidden event on update: 404. All error bodies are empty or a code; never names, ids, SQL, hostnames or a stack.

## Data

Migration `0064` (the next free number per `docs/work-split.md`), one expand wave:

- `app.life_events`:
  - `title bytea null`: encrypted, `restricted`, label `people.life_event_title`. Nullable for existing rows; the service requires it on every create and update.
  - `household_id uuid null`: `internal`. FK `(org_id, household_id)` → `app.households`.
  - `person_id` drops NOT NULL. CHECK `num_nonnulls(person_id, household_id) = 1`.
  - `deleted_at timestamptz null`, `deleted_by uuid null` (as ADR 0020): `internal`.
  - Grants: UPDATE adds `title`, `deleted_at`, `deleted_by`. Still no UPDATE on `person_id` or `household_id`, and no DELETE for `app`.
  - The 0055 trigger `life_events_before_update_minor` is recreated (function and `BEFORE UPDATE OF` column list) to add `title` only; a family event (no person) passes through it. Pinned both ways.
  - A second trigger on every `app.life_events` UPDATE of `deleted_at` or `deleted_by`, for adult, child and family events (as ADR 0020 point 1 does for persons): `deleted_at` may only go from null to the database's `now()` with `deleted_by` set, or back to null with `deleted_by` null. Pinned: a back-dated or changed `deleted_at` is refused for each of the three subjects.
- `MINOR_RESEAL.life_events.sealed` gains `title`, so moving a child re-seals the title under the new family's key (ADR 0017 status note, O1 of B5). Pinned: move a child with a titled event, open the title with the new key, fail with the old.
- `app.person_activity` kind CHECK and the domain `PERSON_ACTIVITY_KINDS` gain `life_event_deleted` and `life_event_restored`.
- Deletion paths, each in the same transaction as today:
  - `app.purge_deleted_persons` (already deletes a person's events) is unchanged in effect; pinned that it also removes that person's hidden events.
  - `app.purge_deleted_households` deletes the family's family events before the household and its key.
  - `app.self_delete_member` (latest body, 0063) deletes family events when it deletes an emptied household.
  - New `app.purge_deleted_life_events(p_limit)`, a further definer purge with its siblings' `p_limit` bound of 1 to 50: `SECURITY DEFINER`, `SET search_path = pg_catalog, app`, owned by `migrator`, `REVOKE ALL … FROM PUBLIC`, `EXECUTE` to `app` only, fails closed without tenant scope; deletes events hidden for more than 720 hours. Called from the same sweep as `household-purge.ts`, no scheduler and no new cost.
  - Must-run tests for all four.
- No blind index: nothing filters, sorts or aggregates on an encrypted field. `event_date` is encrypted, so the family list is sorted in the service after opening, as the person list is today; the count is `count(*)` on ids.
- `module.manifest.ts` dataClasses: `life_events.title` (restricted), `life_events.household_id`, `life_events.deleted_at`, `life_events.deleted_by` (internal); `manifest.test.ts`, the `no-encrypted-column-query` column list and the `MINOR_RESEAL` catalogue test updated in the migration task.
- Keying: a person event as today (community key for an adult, household key for a minor); a family event under its household key.

## Rules touched

- Permissions: existing keys only (`people.restricted.read`, `people.manage`, `people.delete`). No new key.
- Entitlement: `people.households`.
- Children (§1 rule 4, ADR 0017): no child's event, title, existence, count or hidden state reaches a caller who is not that community's `community_admin`. One new View field, `title`, in the minor View field enums (`modules/core/access/infrastructure/minor-view.ts`, `modules/core/people/infrastructure/minor-field.ts`, `packages/contracts`).
- Audit (ids only, registered with `defineAuditAction` / `defineAuditPurpose`): `people.life_event.deleted`, `people.life_event.restored`; the family list records `people.life_event.listed` with the event ids, or the household id when empty; the purge records `people.life_event.purged`, actor `system`, with the purged event ids (as `people.person.purged` and `people.household.purged`). `targetIds` hold event, person or household ids only.
- Usage facts: create records the `people.households` usage fact for family events too.
- Residency: no new outbound call, file or resource.

## Contracts

All `POST`, bodies in Zod in `packages/contracts`. No OpenAPI file or generator is tracked in the repository, so there is nothing to regenerate (amendment A1, 2026-12-23). The admin is the only client of these routes, so adding the required `title` is not versioned to `/v2`; stated in the PR.

- `/v1/people/life-events/create`: adds `title`, and exactly one of `personId` or `householdId` (both or neither: 400). Answers the event (id, version).
- `/v1/people/life-events/update`: adds `title`. Adult's and family events only.
- `/v1/people/life-events/list`: by `personId` (today), or by `householdId` (family events and adults' events). Adult and family items add `title` (null for old rows), `subject` (`family` or the member id) and `version`. A child's items are exactly `{ eventId, version }`. The list by `householdId` answers `truncated: boolean`. With `deleted: true`, hidden events instead: adult and family items carry the normal fields plus `deletedAt`; a child's carry exactly `{ eventId, version, deletedAt }`.
- `/v1/people/life-events/delete` and `/restore`: `{ eventId, version }`; answer `204`.
- Minor View: field enum gains `title`.
- Household list response: `lifeEventCount` only for a caller holding `people.restricted.read`.
- No personal data in paths or query strings.

## Risks

- A child's event leaking through the family list, the count, the Deleted filter or delete/restore. Mitigation: those reads select adults' and family events by SQL (`is_minor = false`, `deleted_at is null` on persons and households); must-fail tests with a minor fixture for each, and two organisations and two communities for list by household, create with `householdId`, delete, restore and count.
- Child details typed into a family event. Mitigation: the warning (the only control, O3), household-key sealing, readers limited to `people.restricted.read`.
- Wrong key for a family event or a moved child's title. Pinned by tests that open the stored ciphertext with the right key and fail with the wrong one.
- Tenancy: the household, person and event given are resolved in the caller's community in code (the FKs carry `org_id` only, as `life_events_person_fk`). `lifeEventPersonIsMinor` and the update's join gain a household branch that checks community and `households.deleted_at`.
- Erasure lag: purge runs when the sweep runs, not at exactly 720 hours, and backups keep a deleted row until they age out (architecture §12.4); the dialog promises restore for 30 days and erasure after, not erasure at 30 days.
- Self-delete or purge failing on a new FK. Mitigation: the deletion-path tests above.

## Laravel parity

Laravel at d4ddcf4: `LifeEventController`, `LifeEventStoreDTO` / `LifeEventUpdateDTO`, `Pages/LifeEvents/Create.jsx`, `Edit.jsx`, `ShowFamily.jsx` Life Events tab, `FamilyRecords.jsx` count column, `LifeEventObserver` + `ContactActivityLogService::logLifeEvent`, `MobileAccountDeletionService`, route group gated by the `Family Records Access` permission.

| Laravel feature                                                                                                        | Status                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Title (required, 255)                                                                                                  | Changed: 200 characters, trimmed, encrypted.                                                                                                                                                                 |
| Event type (birth, baptism, marriage, death, graduation, anniversary, other)                                           | Kept; core already adds first communion and funeral.                                                                                                                                                         |
| Date required, future dates allowed, defaults to today on Create                                                       | Kept: required; the add form defaults to today (added if core does not already). Changed (already shipped): core refuses a date after today in Sydney, because a life event records something that happened. |
| Location (255), description (unlimited)                                                                                | Kept as place and notes; Changed (already shipped): place 200 characters, notes as core's shipped limit.                                                                                                     |
| Family event with no member                                                                                            | Kept (D3).                                                                                                                                                                                                   |
| Member event; member can be changed on edit                                                                            | Kept; Changed: an event cannot change member (its key depends on the subject). A child's event is Community Admin only (ADR 0017, already decided).                                                          |
| Edit                                                                                                                   | Kept for adult and family events (shipped); title added. A child's event is not edited (unchanged).                                                                                                          |
| Delete with a browser confirm, photos removed                                                                          | Changed per O1: hidden 720 hours then purged, restore in that window, accessible dialog.                                                                                                                     |
| Photos (Media Library paths or uploads, unlimited)                                                                     | Deferred to the photos row (D1).                                                                                                                                                                             |
| Family Details: Life Events tab with cards (thumbnail, title, type, date, location, member, description, Edit, Delete) | Kept, except the thumbnail (photos row).                                                                                                                                                                     |
| Empty state with "Add First Event"                                                                                     | Kept as "No life events recorded" with Add life event.                                                                                                                                                       |
| Family Records list: Life Events count "N event(s)"                                                                    | Changed: a child's events not counted; shown only to readers of life events (ADR 0017).                                                                                                                      |
| Family Records CSV export with Life Events column                                                                      | Dropped earlier (roadmap: "the export was dropped").                                                                                                                                                         |
| Contact Activity Logs: life event created and updated, text with title, type, date                                     | Kept as ids-only entries (shipped); deleted and restored added. Changed: no title, type or date in the entry (§1 rule 5).                                                                                    |
| Life Events index page (all families, family filter) and show page                                                     | Dropped: their page files do not exist in Laravel, so the routes render nothing.                                                                                                                             |
| `metadata` JSON (witnesses, officiant)                                                                                 | Dropped: no Laravel screen writes it.                                                                                                                                                                        |
| One `Family Records Access` permission for everything                                                                  | Changed: the core permissions in the table above (already shipped for list, create, update).                                                                                                                 |
| Mobile account deletion removes a member's events; an emptied family is deleted with its events                        | Kept: `self_delete_member` and the purge functions, extended to family events.                                                                                                                               |

## Documentation

- architecture.md §12.1 (title restricted; family events), §12.2 (the household key also seals a family's own events, adults' included), §12.3 point 6 (the move re-seals the title), §12.4 (event hide and purge; self-delete and household purge remove family events).
- ADR 0017 status note: the title View; family events are not a child's events.
- ADR 0021 status note (or a new ADR if O1 picks something else): `app.purge_deleted_life_events`, a further definer purge, and the `deleted_at` trigger.
- Roadmap: this row done, "Life events: photos" added as not started; work-split B6 note.

## Out-of-band

Answered by the project owner (§12) on 2026-12-23:

- **O1 Delete and retention (privacy). Answer: (a).** A child's event delete and restore stay `community_admin` only. (For the photos row: bucket objects are deleted at the 720-hour purge, not on hide.) The option as asked: delete hides the event; a holder of `people.delete` and `people.restricted.read` (a child's: `community_admin`) restores it within 720 hours; then a new definer function purges it, the same rule as contacts, families and children (ADR 0020, 0021), so no new retention design. (b) Delete at once, as Laravel. (c) No delete yet.
- **O3 Family events and children (privacy). Answer: approved** (`people.restricted.read` plus the warning, as emergency contacts). For the photos row: either an unchecked-by-default "no children shown in this photo" confirmation on a family event's upload, or family events stay text-only until the child-photo row ships. O2 answer for the photos row: (a), photos on adult and family events only, child-event photos deferred. The question as asked: Family events are read by every holder of `people.restricted.read`, sealed under the household key, and the "don't record a child's details here" warning is the only control. The count column, derived from restricted rows, is shown only to `people.restricted.read` holders and never counts a child's events. Approve, or limit family events in a family with a child to `community_admin`.
- **O4 Parity. Answer: yes to all.** The Changed and Dropped rows above stand.

Heads-up for the later photos row (no decision needed now): the admin CSP is `img-src 'self'`, so showing private photos needs the files bucket origin added in Terraform and an apply by the project owner, or photos shown only as links; and whether to strip EXIF (GPS, device) on upload is a privacy question.

Legal sign-off: none new (same records Laravel holds, in Australia, encrypted, restricted). No new subprocessor, AWS resource or recurring cost. Staging stays parked; the next milestone proof covers this chunk.
