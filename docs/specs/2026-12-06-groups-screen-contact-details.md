# Spec: Groups screen and Contact Details parity

Slug: groups-screen-contact-details
Status: approved (2026-12-06, Adnan Bin Hossen)
Architecture refs: §6.3, §10 roles, §11.1, §12.1, §12.2, §12.2.1, §12.3; ADR 0017, ADR 0020; AGENTS.md §1 rules 2, 3, 4, 5; §2; §3; §6; §7; §8. Lane B row B1 of `docs/work-split.md` (Day one), grouping the roadmap rows `Groups screen` and `Contact Details parity`. Laravel inventory at commit `d4ddcf41` of the Laravel Community Hub repository. Feature list: the owner's Laravel feature decisions page (updated 2026-11-04), groups A ("Groups: only the backend exists") and B ("Contact gender, address", "Group colour and category"), both decided "keep all", except as the project owner answered O1–O6 on 2026-12-06. Layout: the Contact Details board in the admin screens canvas; the Groups screen has no board and is composed from the design system's list pattern (FilterBar, DataTable, Switch, DropdownMenu, Pagination, StatCard). Rules from the admin UI handoff: keep every Laravel feature, ask the project owner before dropping one, WCAG 2.2 AA, Australian spelling, browser check at desktop and 375px in light and dark. Depends on `Groups`, `All Contacts parity`, `Contact delete` and `Children's data access`, all on `main`. Staging stays parked.

## Problem

Staff in Laravel manage groups on Contacts & Members → Groups: a list with four count cards, a category filter, an Active/Inactive switch, a group page with its members, a members editor with a contact search, and a CSV of a group's members with name, email, phone, gender and address. On a contact's page they see the contact's gender, address, groups and activity log, and they add or remove the contact's groups when editing it.

Core has the groups module (`modules/features/groups`, spec `docs/specs/2026-10-29-groups.md`) but no route, no contract and no screen for it, and `groups.manage` and `groups.export` are in no permission catalogue, so no role can hold them (`packages/policy/src/decide.ts:1-13`, `modules/core/access/domain/role.ts:26-38`, the custom-role CHECK in `packages/db/drizzle/0022_next_micromacro.sql:5`). Core's Contact Details (`apps/admin/src/all-contacts.tsx:1253-1331`) shows names, email, phone and date of birth only. `app.persons` has no gender or address. `app.person_activity` exists with no route and no reader on screen. A parish starting fresh on core cannot record its ministries or a contact's address on day one.

## Why this is the full form and why it is sensitive

The short form does not apply: the chunk adds a migration and two personal-data columns (§3). The chunk touches **encryption** (the address, gender and group location are `confidential`, field-encrypted), so it is sensitive under AGENTS.md §2 and needs the second fresh-context review when the pull request opens. `docs/work-split.md` marks B1 "no"; this spec corrects that, and the roadmap commit edits the B1 row's Sensitive column to `yes (encryption)`.

It spans three modules (groups, people, access). AGENTS.md §3 says split past two. It stays one chunk, a deviation from AGENTS.md §3 that the chunk owner accepted (D3) and the pull request records, because `docs/work-split.md` groups these two rows, the access change is two catalogue entries and one CHECK, and the Contact Details groups panel needs the group routes. Recorded as a deliberate exception in the pull request.

## Scope

**In**

1. Permissions: `groups.manage` and `groups.export` join the catalogue in `packages/contracts/src/access.ts`, `packages/policy/src/decide.ts`, `modules/core/access/domain/role.ts` and the custom-role permission CHECK (migration `0027`). The capabilities answer the admin gates on (`packages/contracts/src/access.ts:114-126`, mapped at `apps/api/src/access-routes.ts:1130` and `:1161`) gains `groups.manage` and `groups.export` in its permissions list and `groups.basic` in its entitlements list, so the admin can hide what the caller cannot use. `community_admin`, `org_owner` and `org_admin` get them through the catalogue. No other built-in role gets them.
2. Group fields (migration `0027`, `app.groups`): `category`, `colour`, `location`, `meeting_day`, `meeting_time`. Leader stays the member role `leader` that already exists.
3. Group routes in `apps/api` (`apps/api/src/groups-routes.ts`) and contracts in `packages/contracts/src/groups.ts`: list, read, create, update, archive, restore, member list, add members, remove member, set member role, export.
4. Admin Groups screen (`apps/admin/src/groups.tsx`): navigation item under Contacts & Members, list with count cards and filters, create and edit form, group page with members, add-members dialog with contact search and "Add New Contact", CSV download.
5. Contact Details parity: gender and address on `app.persons` (migration `0027`), on create and edit of an adult and on the contact page; a Groups panel on the contact page with add and remove; an Activity panel on the contact page.
6. Activity: new `app.person_activity` kinds (migration `0027`) written by the existing people and groups writers, and a read route.
7. Group-name guidance about children's names (open item in `docs/roadmap.md`).
8. `packages/ui` components the design system names for these screens and that do not exist yet (`packages/ui/src/index.ts`): `StatCard`, `DropdownMenu`, `Combobox`, `SearchableList`, `ColourField`, `ActivityFeed`. Each is built on its shadcn or Base UI primitive from the design system's component README, takes every value from the tokens, and has an axe test.
9. `architecture.md` §12.1 and the groups module note; `docs/roadmap.md` (both rows done, snapshot, Open items); `docs/work-split.md` B1 Sensitive column.

**Out**

- Adding a child to a group, or editing a child's gender or address: lane B row B5 (Family Records: children). Existing child memberships are shown as ADR 0017 already decides (below).
- A Categories management screen. Laravel's Categories tab is part of its Website module and is shared with products (routes/admin.php:235-241). See owner decision O1.
- Gender or address on All Contacts, its filters, the family forms or Add Adult in a family. Laravel shows neither on its contacts list and filters on neither (Contacts.jsx:317-323).
- Activity kinds for modules not built yet (membership, donation, volunteer application, event RSVP, email, form submission). Each module adds its kind when it ships.
- Public website exposure of groups, Announcements audiences, `packages/policy` evaluation of `group_leader_of`.
- Mobile app profile reads and public intake filling blank gender and address (Laravel `MobileAppController`, `ContactService`): later mobile and Forms rows.

## Behaviour

### Groups list (Contacts & Members → Groups)

- Visible when the community has `groups.basic` and the caller holds `people.view`. Without `groups.basic` the navigation item is hidden (AGENTS.md §6: never a control that only 403s).
- Four count cards, as Laravel: **Total Groups**, **Total Members** (the number of memberships in groups that are not archived, counting adults who are not hidden; a Community Admin's count also includes children's memberships, nobody else's does), **Active Groups**, **Archived Groups** (Laravel "Inactive Groups", see O2).
- Columns: colour dot and name, category, leaders (names of members with the `leader` role, adults only, comma-separated, at most three then "+n"), members (count as above), meeting (day and time, or empty), date created, status. Row actions: View, Edit, Manage members, and the Archive/Restore switch (holders of `groups.manage`, O2). Children are never leaders in any list, for anyone.
- Search: case-insensitive substring on the name (Laravel's search box is not wired, Groups.jsx:267; core makes it work). Filters: category (the categories used in this community), status (Active, Archived, All; default Active). Sort: name. Pagination: 25 a page with the shared `Pagination` component.
- Empty states: "No groups yet" with a Create group button for `groups.manage`; "No groups match" when filtered.

### Create and edit a group (`groups.manage`)

- Fields: name (required, 1–120), description (≤2000), kind (Ministry or Group, as today), category (optional free text, 1–60 after trimming, with suggestions from this community's categories), colour (the design system's `ColourField`, one of the ten existing `tone-*` tokens in `packages/tokens/src/tokens.json`, keys `blue`, `green`, `orange`, `violet`, `pink`, `fuchsia`, `teal`, `amber`, `rose`, `cyan`, each drawn with its contrast-checked `tone-*-tint` and `tone-*-ink` pair; default `blue`, as Laravel), location (optional, ≤200), meeting day (optional, Monday to Sunday), meeting time (optional, 24-hour `HH:MM`, only with a meeting day).
- Under the name: "Do not use a child's name in a group name." No server check (decision D4).
- Create may also pick members in the same form (Laravel `CreateGroup.jsx:7`): the same search as Add members, at most 50, added in the same transaction as the create.
- An archived group cannot be edited: Edit is not offered, and the route answers 409 `group_archived` (as `groups.ts:206-208` does today). Restore first.
- Duplicate active name answers 409 `duplicate_name`, shown under the name field. Edit uses the group's `updatedAt` as a version and answers 409 `stale` when another edit landed first, with "This group changed. Reload to see the latest."

### Group page

- Header: colour, name, kind, category, status, description, location, meeting day and time, leaders.
- Members table: name, email, phone, role (Leader or Member), date added, and "View contact". Adults only, plus child rows as ADR 0017 decides: a Community Admin sees each child as `Child n` only, with no name, email, phone, role, date or link (ADR 0017 point 5: every field hidden by default, as the household view shows only an id and `Child n`, `household.ts:266-274`); everyone else sees no child row and no child count (Children's data access decision "all hidden"). Hidden (deleted) contacts are never listed.
- `groups.manage`: Add members, Remove (with a confirmation), and Make leader / Make member on each adult row. On a child row (seen only by a Community Admin) only Remove is offered, to a Community Admin only. A child cannot be made a leader, and its role is never changed or shown. The routes refuse a child target of remove from anyone else, and a child target of a role change from everyone, with the same 404 as a missing person (ADR 0017: writes about a child need `community_admin`). An archived group shows "Restore to change members" and no member controls.
- Add members dialog: a search box (name prefix, or exact email or phone, the existing `/v1/people/list` search), results with checkboxes (adults who are not already members), Add selected. "Add New Contact" opens the existing contact create form (it needs `people.manage`); a contact created there is ticked in the results. A selection of more than 50 is refused in the dialog and by the route.
- Export CSV (`groups.export`): downloads `group-members.csv`. Columns, in order: `given_name`, `family_name`, `role`, `email`, `phone`, `gender`, `address`. Adults with their decrypted values. A Community Admin also gets child rows as `Child n` with every other cell empty, role included; nobody else gets child rows (as the current export). Formula guard and quoting as the existing CSV writer. One `groups.roster.exported` audit event, ids only. Response `no-store`, `Content-Disposition: attachment`, the file name carries no group name.

### Archive and restore

- The row switch and the group page offer Archive and Restore (`groups.manage`). Archive keeps memberships and blocks member changes, as today. Restore fails 409 `duplicate_name` when an active group took the name. There is no delete (O2).

### Contact Details (adult only, as today)

- Layout follows the Contact Details board: the Personal Details panel gains **Gender** (Male, Female or Other) and **Address** (multi-line) after Date of birth, each showing "None" when nothing is recorded (the design system keeps "None" for empty and `RestrictedValue` for not allowed).
- Create and edit (All Contacts → Add contact and Edit contact, `people.manage`): Gender select with None, Male, Female, Other; Address textarea, ≤500 characters after trimming, line breaks kept. Clearing either sets it to not set.
- **Groups & Ministries panel** (the board's title; shown when the community has `groups.basic`): the contact's groups that are not archived, as chips in the group's tone, each linking to the group page and marked Leader where it applies. `groups.manage` adds an "Add to group" `Combobox` (active groups the contact is not in) and a remove control on each chip. Empty state "Not in any group".
- **Activity Logs panel** (the board's `ActivityFeed`; decision D2: shown to holders of `people.manage`): "n entries" in the header, the latest 100 entries, newest first. Each entry, as the board: a type (Profile Update, Group, Family, Life Event, Tag, Guardian), an action (Created, Updated, Added, Removed), a title, and "<date>, <time>. By: <who>" in en-AU. Titles: Contact created; "<Field> updated" per changed field, for example "Phone number updated" (never the value, O4); "Status changed to Active" or "to Inactive" (Laravel logs status changes, `ContactActivityLogService.php:284-290`); Tagged; Untagged; "Added to group: <name>"; "Removed from group: <name>"; "Made leader of: <name>" or "Made member of: <name>"; "Added to a family"; "Removed from a family"; Life event added; Life event updated. The board's free-text second line ("Added by the parish office.") is not stored; core shows none. "Who" is the actor's linked contact name when the actor's user is linked to an adult in this community, "A staff member" for another user, and "System" when there is no actor. Empty state "No activity yet". A group's name is read at display time; a group that no longer exists in the community shows "a group". A family's label is `restricted` (`modules/core/people/module.manifest.ts:37`) and every read of restricted data is audited (§12.1), so the feed never shows a label: the entry reads "Added to a family" (the Laravel family badge on the contact page is deferred with it, see the parity table). Guardian links are never shown on an adult's feed: the existing writer records them on the child's row (`guardian.ts:138`, `:264`), unchanged, and `listPersonActivity` keeps refusing a minor, so they are never returned; showing them on the adult would tell staff who are not a Community Admin that a child exists (ADR 0017 point 7). The board's Event RSVP, Donation and Form Submission entries come with those modules.

### Errors and states

- Every route answers fixed codes only, with empty bodies for 401, 402, 403 and 404 and `no-store` on every answer that carries data. A 500 never carries a message, SQL text, host name or stack.
- Loading uses the shared `Skeleton`; failures show "Could not load. Try again." with Retry. No offline behaviour (admin is online-only).

## Data

Migration `0027_*` (expand only). Generated DDL, then hand-appended statements after `--> statement-breakpoint`. Every new column is added to the owning module's `dataClasses` and its `manifest.test.ts` in the migration task.

`app.groups` (all nullable, no default except `colour`):

| Column         | Type                                                            | Class          | Why                                                                                                                                                                                                                                                                                                                        |
| -------------- | --------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `category`     | `text`, check length 1–60                                       | `internal`     | Clear: the list filters on it (§1 rule 3). Organisational, like the name. `category_key` is not added; the filter matches exact text.                                                                                                                                                                                      |
| `colour`       | `text not null default 'blue'`, check in the ten tone keys      | `internal`     | A display key, not personal data.                                                                                                                                                                                                                                                                                          |
| `location`     | `bytea`                                                         | `confidential` | A small group may meet at a member's home, so it is treated as an address (§12.1). Community key, sealed with the existing field seal (`chub/field/v1`, label `groups.group_location`, row id the group id, the community id; `modules/core/people/infrastructure/person.ts:124-175`). Never filtered, sorted or exported. |
| `meeting_day`  | `smallint`, check 1–7 (ISO, Monday 1)                           | `internal`     | Clear: shown in the list.                                                                                                                                                                                                                                                                                                  |
| `meeting_time` | `time`, check `meeting_time is null or meeting_day is not null` | `internal`     | Clear: shown in the list.                                                                                                                                                                                                                                                                                                  |

`app.persons`:

| Column    | Type    | Class          | Why                                                                                                                                                                                                                                                       |
| --------- | ------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gender`  | `bytea` | `confidential` | Personal, never filtered, sorted or aggregated in this chunk (§1 rule 3). Community key for an adult, AAD label `people.person_gender`. Written for adults only here; a minor's would use the household key (§1 rule 4), and this chunk never writes one. |
| `address` | `bytea` | `confidential` | §12.1 names addresses `confidential`. Community key for an adult, AAD label `people.person_address`. Same minor rule.                                                                                                                                     |

The plaintext of `gender` is one of `male`, `female`, `other`, validated before encryption; "None" is SQL null. Both are sealed with the existing field seal, which binds the tag `chub/field/v1`, the label, the person's row id and the community id (`person.ts:124-175`, `:244`), and both columns are declared with the injected `encryptedColumn` helper the people schema receives (`modules/core/people/db/schema.ts:1-3`). `groupsTables` gains the same injected helper from `packages/db/drizzle.schema.ts:91-94`, so the groups schema still imports no value from `@community-hub/db`.

`app.person_activity`:

- The `kind` check grows to: `created`, `tagged`, `untagged`, `guardian_linked`, `guardian_unlinked`, `updated`, `group_added`, `group_removed`, `group_role_changed`, `household_joined`, `household_left`, `life_event_added`, `life_event_updated`, `status_changed`.
- New nullable column `detail` `jsonb`, class `internal`, check `detail is null or jsonb_typeof(detail) = 'object'`. It holds ids and field names only: `{ "fields": ["phone","address"] }` for `updated`, `{ "groupId": "<uuid>" }` for the group kinds, `{ "role": "leader" }` added for a role change, `{ "householdId": "<uuid>" }` for the household kinds, `{ "lifeEventId": "<uuid>" }` for the life event kinds, `{ "status": "active" | "inactive" }` for `status_changed` (the status is `internal` and clear on `app.persons`). Never a value, a name or free text. A test pins the allowed key set per kind.
- The new kinds are written for adults only: a new writer that touches a minor writes no row. The existing guardian writers keep writing `guardian_linked` and `guardian_unlinked` on the child's row as today (`guardian.integration.test.ts` asserts them), and the reader keeps refusing a minor, so those rows are never shown.
- Column grants: `app` holds column-level `UPDATE` on `app.persons` (`0016`, `0021`, `0022`), so `0027` adds `GRANT UPDATE (gender, address) ON app.persons TO app`. `app.groups` keeps its table-level `UPDATE` from `0014`. `app.person_activity` is insert-only for `app` and stays so.

Permission CHECK on custom roles: replaced with the 13-entry list (drop and re-add the constraint, `NOT VALID` not needed: every existing row passes the wider list). Expand-only: the list only grows.

No unique key is added. No new table. No blind index. Rollback: the pull request is reverted and migration `0027` is left in place (its columns are nullable or defaulted and unused by the old code; the widened checks accept every value the old code writes).

## Rules touched

- **Permissions** (enforced in the API, mirrored in the UI):

| Route (all `POST`)                                                                                         | Entitlement    | Permission                        |
| ---------------------------------------------------------------------------------------------------------- | -------------- | --------------------------------- |
| `/v1/groups/list`, `/read`, `/members/list`                                                                | `groups.basic` | `people.view`                     |
| `/v1/groups/create`, `/update`, `/archive`, `/restore`, `/members/add`, `/members/remove`, `/members/role` | `groups.basic` | `groups.manage` and `people.view` |
| `/v1/groups/export`                                                                                        | `groups.basic` | `groups.export` and `people.view` |
| `/v1/people/groups` (a contact's groups)                                                                   | `groups.basic` | `people.view`                     |
| `/v1/people/activity`                                                                                      | none           | `people.manage` (D2)              |
| `/v1/people/create`, `/update` (gender, address)                                                           | as today       | as today (`people.manage`)        |

A remove whose target is a child also needs `community_admin`; a role change whose target is a child is refused for everyone. Both answer 404.
The entitlement is checked before the permission, as `people-routes.ts` does. Every check is in the route; no repository function takes a permission or an organisation and community pair from its caller.

- **Children** (§1 rule 4, ADR 0017): child visibility in group member lists, counts and exports follows `childView` derived from the caller's `community_admin` role on the server, never from request input (roadmap open item). No route adds a child to a group. A child's gender and address are never written. The group-name guidance is text only (D4); the residual is recorded.
- **Encryption** (§12.2): gender, address and group location use the existing field-encryption helpers with the community key and the AAD labels above; decrypt only inside the regional service; no value is logged, audited or written to `person_activity`.
- **Tenancy**: scope from the transaction only. Every route derives organisation and community from `findCommunityBySlug`, as today. Group and person ids from the body are checked to be in the current community (`person_not_found`, `group_not_found`), with tests across two organisations and two communities of one organisation.
- **Audit**: existing groups audit actions; `people.person.updated` gains no values. Reading a contact's activity is not audited: it is `internal` (kinds, ids and field names), like the contact read, and it never returns a restricted value such as a family label.
- **Usage**: `createGroup` already records `groups.basic`.
- §1 rule 5: no personal data in paths or query strings (bodies only); export file name carries no name.

## Contracts

- `packages/contracts/src/groups.ts` (new), strict Zod: request bodies and responses for the routes above. Group shape: `id`, `name`, `description`, `kind`, `category`, `colour`, `location`, `meetingDay`, `meetingTime`, `status`, `createdAt`, `updatedAt`, `memberCount`, `leaders` (`{ personId, givenName, familyName }[]`). Member shape: adult `{ kind: "adult", personId, givenName, familyName, email, phone, role, addedAt }` or child `{ kind: "child", personId, label }` (child only for a Community Admin). List body: `search`, `category`, `status`, `page`. Add members body: `groupId`, `personIds` (1–50, unique).
- `packages/contracts/src/people.ts`: `gender` (`male` | `female` | `other` | `null`) and `address` (string ≤500 | `null`) on adult create, update and read; `personGroupsBody`/response; `personActivityBody`/response with `{ id, kind, detail, actorName, occurredAt }`.
- Groups public API gains: `listGroupsPage` (filters, counts, leaders, member counts), `readGroupDetail`, `addMembers` (batch, same checks as `addMember`), the existing `activeGroupsForPersons` (`members.ts:471`) extended to return role and colour instead of a new function, and export columns. People public API gains `recordPersonActivity` (used by groups) and an actor-name resolver for activity, plus decrypt helpers for gender and address on read.
- Manifest: people `dataClasses` gain `gender`, `address`, `person_activity.detail`; groups `dataClasses` gain the five columns. Groups `permissions` unchanged (already declared). No event, port, website collection, island or block.
- `apps/api/Dockerfile` already builds `@community-hub/groups`; the image test is unchanged.

## Risks

- **Cross-tenant read or write through a group or person id.** Route tests with two organisations and two communities of one organisation for every group route and both new people routes; repository checks stay in code because foreign keys ignore RLS.
- **Permission swapped** (`people.view` for `groups.manage`, or `groups.manage` for `groups.export`): one test per route per missing permission, each failing when its check is weakened.
- **Child exposed** in a member list, count, export, the contact Groups panel or the leaders column: minor fixtures in every one, for a Community Admin and for a holder of `people.restricted.read` who is not one.
- **Encrypted value leaking**: no gender, address or location in logs, audit rows, activity `detail`, error bodies or the export file name; a test greps captured logs and audit rows for the fixture values.
- **Wrong key or AAD** (for example the household key for an adult, or a label swap that lets an address decrypt as a gender): round-trip tests plus a swapped-label must-fail test.
- **Activity `detail` carrying a value**: a schema test pins the allowed keys per kind; the writer takes field names from a fixed list.
- **CSV injection** through an address or category: existing formula guard covers new columns; test with leading `=`.
- **Lost update** on group edit: `updatedAt` version check with a 409 test.
- **A child's name in a group name** (O5): with guidance only, a group named after a child tells every `people.view` holder that the child exists. Residual recorded (O5 answered (a)); ADR 0017 point 7 is why it is named and not accepted silently.
- **Clock-dependent fixtures**: minor fixtures are born about 8 years before the real clock and adults about 40 years before, never on a fixed calendar date, so no test turns a child into an adult on a later date (pin 23 of `people-and-2fa-proof` was such a time bomb).
- **Migration number clash with lane A or C**: resolved as `docs/work-split.md` says before merge.

## Laravel parity

Inventory at `d4ddcf41` (Laravel files cited from that commit).

| Laravel screen or feature                                                                                                              | Core                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Groups list: cards Total Groups, Total Members, Active Groups, Inactive Groups (Groups.jsx:110-114)                                    | Kept; "Inactive" becomes "Archived" (O2). Member counts leave out children for non-admins (§1 rule 4, not a choice).                                                               |
| Columns Group, Category, Members, Created Date, Status (Groups.jsx:296-300)                                                            | Kept, plus Leaders and Meeting (the parity row asks for them).                                                                                                                     |
| Search box (unbound in Laravel, Groups.jsx:267)                                                                                        | Kept and made to work.                                                                                                                                                             |
| Category filter (Groups.jsx:270-277)                                                                                                   | Kept.                                                                                                                                                                              |
| Active/Inactive switch (GroupController.php:197-209)                                                                                   | Changed to Archive/Restore (O2).                                                                                                                                                   |
| Delete group, hard delete (GroupController.php:190)                                                                                    | Dropped; archive instead (O2).                                                                                                                                                     |
| Category as free text that creates a Website category row; category colour (GroupController.php:241-252)                               | Changed: free text on the group with suggestions; no category table, no category colour (O1).                                                                                      |
| Categories tab (Groups.jsx:411-590, Website module routes)                                                                             | Not part of this chunk (O1).                                                                                                                                                       |
| Group colour, a free colour picker (migration 2026_02_16_061229, CreateGroup.jsx:165-185)                                              | Changed: the ten design-system tones, each with a checked contrast pair (O6).                                                                                                      |
| Create a group with its members in one form (CreateGroup.jsx:7)                                                                        | Kept.                                                                                                                                                                              |
| Leader, location, meeting day, meeting time columns, never saved by any form                                                           | Location, meeting day and time kept and made editable. Leader changed to the member role `leader` (O3).                                                                            |
| Group page member list: name, email • phone, View Contact (ViewGroup.jsx:81-100)                                                       | Kept, plus role and date added. Children: see the Children rows below.                                                                                                             |
| Add members: search by name, phone or email, checkbox list, Add New Contact (EditGroup.jsx:162-190, :40-44)                            | Changed: search is name prefix or exact email or phone (core's existing search, no substring on email or phone).                                                                   |
| Remove member (route name mismatch bug, ManageGroupMembers.jsx:22)                                                                     | Kept and working.                                                                                                                                                                  |
| Group CSV, per group: Name, Email, Phone, Gender, Address, every member (GroupController.php:211-239)                                  | Changed: given and family name in two columns, plus role (one name column cannot be split back reliably). Adults kept. Children: see below.                                        |
| Children in member lists and the CSV with email and phone (ViewGroup.jsx:87-100)                                                       | Changed by §1 rule 4 and ADR 0017 (not optional): `Child n` for a Community Admin, hidden otherwise.                                                                               |
| No rule on children's names in group names                                                                                             | Changed: guidance text (D4).                                                                                                                                                       |
| Group CRUD sends no email or notification                                                                                              | Kept.                                                                                                                                                                              |
| Contact page: gender (any text ≤50, form offers Male/Female/Other) (ContactUpdateDTO.php:82, EditContact.jsx:177-179)                  | Changed: the three form values plus None; the server no longer takes free text (O6). The importer, when specced, maps any other value to Other (duty recorded in roadmap Phase 5). |
| `contacts.relationship` (2026-03-17 migration), used only by the mobile family-member API (MobileAppController.php:1313-1416)          | Deferred to the mobile and Family Records rows, with the mobile family-member read and add.                                                                                        |
| Family badge "Member in <family>" on the contact page (ViewContact.jsx:116-123)                                                        | Deferred to B5 (Family Records: children): the family label is `restricted` and its read must be audited. Not dropped.                                                             |
| Contact deleted logged in the activity log (ContactActivityLogService.php)                                                             | Changed, already decided in Contact delete (ADR 0020): the delete is in the audit log, and the purge erases the activity.                                                          |
| Contact status change logged (ContactActivityLogService.php:284-290)                                                                   | Kept (`status_changed`).                                                                                                                                                           |
| Contact page: address, one text ≤500 (ContactFormModal.jsx:248-253)                                                                    | Kept.                                                                                                                                                                              |
| Contact page groups as read-only chips; add and remove in Edit contact (ViewContact.jsx:150-168, EditContact.jsx:214-241)              | Kept; add and remove sit in the Groups panel on the contact page instead of the edit form. Chip colour works (Laravel's never loads).                                              |
| Activity log, admin only, latest 100 (ContactsAdminController.php:62-70)                                                               | Kept: latest 100, `people.manage` (D2).                                                                                                                                            |
| Activity entry: type, title, description with changed values "Changes: {json}", date, By: name (ContactActivityLogService.php:284-302) | Changed: field names only, no values (O4).                                                                                                                                         |
| Activity types contact_profile, group, family, life_event                                                                              | Kept, except guardian links, which are not shown on an adult (ADR 0017), and family labels, shown only to `people.restricted.read`.                                                |
| Activity types membership, donation, volunteer_application, event_rsvp, email_notification, form_submission                            | Deferred to the modules that build them (not dropped).                                                                                                                             |
| Contacts CSV and print with address (Contacts.jsx:92, 104)                                                                             | Already dropped on purpose (All Contacts parity, owner decision 2026-11-20).                                                                                                       |
| Mobile family-member read and add with gender and address; public intake fills blanks                                                  | Deferred to the mobile and Forms rows.                                                                                                                                             |

## Owner decisions for the project owner (§12: changing a Laravel feature)

Answered 2026-12-06 by the project owner: **(a) on all six**, with these notes, which this spec follows:

- O1 and O5: `category` and `colour` are `internal`; the "no child's name" guidance sits on the group form; group minor inclusion comes strictly from `community_admin` (ADR 0017), never from request input or `people.restricted.read`.
- O4: `person_activity` records only changed field names or keys from an allow-list, never values, and `listPersonActivity` keeps refusing minors.
- O6: the colours are the existing ten `tone-*` tokens in `packages/tokens/src/tokens.json`; `gender` and `address` on `app.persons` are classified explicitly in architecture §12.1; the full spec and plan form is used (migration and personal-data columns); the Laravel gender mapping is added as a duty for the importer in `docs/roadmap.md` Phase 5 (deferred: on 2026-12-06 the importer was taken off the roadmap, so the duty is recorded in that section for when it is specced).

- **O1. Group category.** Laravel stores a group's category as text that matches a Website-module category row, and creates that row on save; renaming or deleting the category orphans the groups. Options: (a) free text on the group, suggestions from this community's groups, filter by it, no category table, no category colour; (b) a groups category table with a management screen and a colour. **Recommendation (a):** simplest, no orphaning, and the Website categories belong to lane C/A. A management screen can follow if staff ask.
- **O2. Inactive and delete become archive.** Laravel has an Active/Inactive switch that only dims the row, and a hard delete. Core already has archive (keeps members, blocks member changes) and restore, and revokes `DELETE` on groups. Options: (a) one Archive/Restore control, no delete; (b) add hard delete of archived groups with no members. **Recommendation (a).**
- **O3. Leader.** Laravel has a free-text leader column that no form writes. Options: (a) leader is a member with the `leader` role (already in core, feeds `group_leader_of`); (b) a free-text leader field. **Recommendation (a).**
- **O4. Activity shows field names, not values.** Laravel writes the new values of an edit into the log text. Options: (a) names of changed fields only; (b) values too, which would put encrypted personal data into an `internal` table in clear. **Recommendation (a)**, a privacy decision.

- **O5. A child's name in a group name** (a privacy decision, moved from D4 by the independent check). Options: (a) guidance text under the name field, residual recorded; (b) the server refuses a name that contains any child's given name in the community, as the family label check does. **Recommendation (a).** A check against every child in the community would decrypt every child's name under each household key on every group save, done for staff who may not see children at all, and a refusal would itself tell that staff member a child with that name exists: the check would leak what it protects. The family label check avoids both because it only compares against the children of that one family, and only a Community Admin may rename a family with a child.
- **O6. Colour and gender values.** Laravel's group colour is a free colour picker and its gender a free text of 50 characters behind a three-choice form. Options: (a) ten design-system tones and the three gender values plus None, the importer mapping other values to the nearest tone and to Other; (b) keep free values. **Recommendation (a):** the tones are the only colours with checked contrast in light and dark (WCAG 2.2 AA is a merge gate), and Laravel's own form only ever offered three genders.

## Chunk owner decisions (Adnan, agreed 2026-12-06)

- **D1. Who gets `groups.manage` and `groups.export`.** Recommendation: through the catalogue only (Community Admin, organisation owner and admin), assignable to custom roles. `staff` does not get them, as it does not hold `people.manage`.
- **D2. Who sees the activity log.** Laravel: admins only. Recommendation: `people.manage`.
- **D3. One chunk across three modules** (above). Recommendation: one chunk, recorded as a deviation from AGENTS.md §3 in the pull request.
- **D4. Child names in group names.** Moved to the project owner as O5 (a privacy decision, AGENTS.md §12).
- **D5. Group location is `confidential`.** Recommendation: encrypt, as a home address may be entered.

## Out-of-band

No legal sign-off, no new subprocessor, no new AWS resource, no cost. `architecture.md` §12.1 gains the new columns' classifications and the activity `detail` rule; no ADR (no decision changes). O1–O6 went to the project owner (§12) and were answered (a) on 2026-12-06.

## Size

Eleven tasks, one more than AGENTS.md §3's guide of 3–10, because the six design-system components are their own task; the chunk owner kept one chunk (D3). Large: roughly 2,000 non-test lines (routes and contracts about 600, admin Groups screen about 700, Contact Details about 200) and about 3,000 test lines. One pull request (AGENTS.md §3: line count is not a reason to split).

## Staging

Verified on the staging hostname by the next milestone proof in lane A (not run in this chunk). The pull request names it.
