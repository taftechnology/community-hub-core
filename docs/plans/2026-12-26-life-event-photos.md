# Plan: Life event photos

Spec: docs/specs/2026-12-26-life-event-photos.md
Slug: life-event-photos
Status: approved (2026-12-27, Abdus Salam)

Branch: `feat/2026-12-26-life-event-photos`, from `origin/main`. Six tasks, one commit each. No staging apply in this chunk; the next milestone proof covers it.

## Task 1: The table, the triggers and the file purpose

- **Files:** the next free migration in `packages/db/drizzle` with its journal and snapshot (0069), `modules/core/people/db/schema.ts` and `module.manifest.ts`, `modules/core/files/db/schema.ts` and `domain/purposes.ts`, their tests.
- **Test first:** RLS and FORCE RLS; another community and another organisation read nothing. A row without a confirmation, a position of 12 and a file of another community are refused. A photo on a minor's event is refused by the database. The file is marked `discarded` when a photo's row is deleted directly, and by each of `purge_deleted_life_events`, `purge_deleted_persons`, `purge_deleted_households` and `self_delete_member`. The purpose takes a JPEG up to 2 MB and refuses PNG, SVG, a location and a public copy. `app` can't change `file_id`, `event_id` or the confirmation.
- **Wave:** expand only. New tables give `app` full UPDATE by default, so the migration revokes it and grants UPDATE of `position` only. The foreign keys are validated under a nil scope, as in 0067, and the widened checks list every purpose there is.
- The delete trigger's shape was proved in a scratch Postgres on 2026-12-26: under FORCE RLS it marks the file for a direct delete and for a cascade inside a definer function.

## Task 2: Save, list, open and erase photos

- **Files:** `modules/core/people/infrastructure/life-event.ts`, new `life-event-photos.ts` beside it, `domain/error.ts`, `public/index.ts`; `apps/api/src/family-sweep.ts`, `household-routes.ts` and `index.ts` (the household routes have no files service today; their type must name it, so that leaving it out fails the typecheck), a small files port in `apps/api/src` as `forms-files-port.ts` has; `modules/core/files/infrastructure/files-service.ts`; their tests.
- `core/people` depends on a port and never imports `core/files`. Prepare files outside the transaction and claim them inside it, as events do. After a commit that removes a photo, purge its file. After a family or life event purge that erased anything, run the files sweep, as `contact-sweep.ts` does; `family-sweep.ts` never does today. In the files service, `no-store` and the need to name the purpose follow the purpose's `restricted` flag, not the form attachment's name, and the purpose fixes its download name.
- **Test first:** create, update, reorder, remove, and a left-out key. An unconfirmed new photo is refused; reordering or removing asks for nothing. A child's event refuses photos and shows none. A file of another community or purpose, one already on another event, one named twice and one not finished each answer `photo_unusable`; the database's own refusals are mapped too, so none is a 500. A hidden event has a count and no link; a restore brings its photos back. Two saves at once leave one set. After each of the four ways of erasing, through its real route, the fake store holds no object; a failed delete is done by the next sweep. A read-only community's sweep waits. A photo's link is `no-store` even when the caller asks for something else, and a certificate's and a form attachment's links are as before.

## Task 3: The routes

- **Files:** `packages/contracts/src/life-events.ts`, `apps/api/src/life-event-routes.ts`, `files-routes.ts`, `index.ts`, `modules/core/files/domain/purposes.ts` and `files-service.ts` (a purpose may name several permissions, all of them needed, and its module), the production routes snapshot, their tests.
- **Test first:** the new keys and the three 422 codes. The order of checks: a caller who isn't a Community Admin and sends an unusable file, or no confirmation, to a child's event gets the same 404 as for an unknown event, on create and on update. Photos need `people.restricted.read` to see and `people.manage` too to add. A child's, hidden, unknown or foreign event answers 404 on the photos route. An answer with links is `no-store`. Audit rows hold ids only. A store failure still answers the list. Upload, both to start and to complete: this purpose needs `people.households` and both permissions, and works with Engagement off; one permission alone is refused; every other purpose keeps the Engagement check; a support session is refused, and no permission of this purpose is in the support set. A refused photo upload is audited as `people.permission.denied`, which exists; every other purpose keeps `engagement.permission.denied`. The two new audit names are declared in `core/people`. An upload id that isn't there answers as today.

## Task 4: The form

- **Files:** `apps/admin/src/life-events.tsx`, `event-pictures.tsx`, a new shared file for the upload list, `api.ts`, their tests.
- Move the parts of the event gallery that photos also need into the shared file. Event pictures behave exactly as before, and their tests stay as they are.
- **Test first:** add, reorder and remove by keyboard with focus kept; the 12 limit; a failed upload and "Try again"; Save waits. The box is unticked each time the form opens and after a new photo, and isn't shown when nothing is new. A child's form has no Photos part. axe.

## Task 5: The card and the photo dialog

- **Files:** `apps/admin/src/life-events.tsx`, a new `life-event-photos.tsx`, their tests.
- **Test first:** the first photo, the count, the dialog's Previous and Next by keyboard, focus back to the card when it closes, the text for a screen reader. An expired link reloads once. The Deleted filter shows a count and no photo. axe.

## Task 6: Documents

- **Files:** `architecture.md`, a status note in ADR 0017, `docs/work-split.md`, `docs/roadmap.md` (done, snapshot).

## Settings and the change that must fail each test

| Setting                               | Weakened source                           | Test that must fail                      |
| ------------------------------------- | ----------------------------------------- | ---------------------------------------- |
| No photo without a confirmation       | Allow null in the migration               | A row without a confirmation             |
| The server asks for the box           | Skip the test in `life-event-photos.ts`   | An unconfirmed new photo                 |
| The box is never ticked in advance    | Default it to true in the form            | The box is unticked when the form opens  |
| No photo on a child's event           | Drop the trigger, then the service's test | A minor's event, in each layer           |
| Erasing an event erases its files     | Drop the delete trigger                   | Each of the four erasing functions       |
| The sweep removes the objects         | Skip the files sweep in `family-sweep.ts` | A family's and an event's erasing        |
| An unusable file is refused           | Attach without `claimForAttach`           | A file that isn't checked and ready      |
| Never a public copy                   | Remove `publicCopy: false`                | The purpose refuses a public copy        |
| No location in a photo                | Remove `noLocation`                       | A JPEG with a location                   |
| Only readers of sensitive records see | Ask for `people.view` on the photos route | A caller without the permission          |
| The upload asks for Family Records    | Keep the Engagement check for it          | Start and complete with Engagement off   |
| The upload asks for both permissions  | Accept any one of them                    | A caller with only one                   |
| A support session can't upload one    | Skip the permission check                 | A support session's upload               |
| Links and photos aren't stored        | Drop `no-store`                           | The answer's and the link's cache header |

Each change is made once, seen to fail, and put back. The weakened tree is never committed.

## Changed while building

None of these changes what the spec promises.

- The table's foreign key to its event needs a key on `(org_id, community_id, id)`, so the migration adds `life_events_org_community_id_unique`.
- Without `claimForAttach`, a file of another community is still refused, by the foreign key. The row above now names what that call alone protects: the file's status.
- The household routes now have the files service, so the contact sweep they already ran also deletes a purged contact's certificate PDFs. Before, those waited for the next sweep from the contact routes.
- To complete an upload, the route reads the upload's stored purpose first, inside the caller's community, because the purpose decides which module is checked.
- The form's part of the photos is in `life-event-photos.tsx` from task 4, not task 5. The shared file is `private-uploads.tsx`.

## Checks

`pnpm gate`, the tenant-isolation and residency suites, the files, people and API integration suites. Then the real admin against the local stack at 1440 and 390 pixels: the form, the box, the card, the dialog, a child's form, delete and restore. Event pictures are looked at again, because their code moves.

## Rollback

Revert the pull request. The table, the triggers and the purpose can stay, because older code ignores them, and the delete trigger still marks files when an event is erased. After a revert the photos can't be seen but are still erased with their events.
