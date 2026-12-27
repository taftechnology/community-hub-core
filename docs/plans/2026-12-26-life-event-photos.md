# Plan: Life event photos

Spec: docs/specs/2026-12-26-life-event-photos.md
Slug: life-event-photos
Status: draft

Branch: `feat/2026-12-26-life-event-photos`, from `origin/main`. Six tasks, one commit each. No staging apply in this chunk; the next milestone proof covers it.

## Task 1: The table, the triggers and the file purpose

- **Files:** the next free migration in `packages/db/drizzle` with its journal and snapshot (0068, or 0069 if set-up codes merges first), `modules/core/people/db/schema.ts` and `module.manifest.ts`, `modules/core/files/db/schema.ts` and `domain/purposes.ts`, their tests.
- **Test first:** RLS and FORCE RLS; another community and another organisation read nothing. A row without a confirmation, a position of 12 and a file of another community are refused. A photo on a minor's event is refused by the database. The file is marked `discarded` when a photo's row is deleted directly, and by each of `purge_deleted_life_events`, `purge_deleted_persons`, `purge_deleted_households` and `self_delete_member`. The purpose takes a JPEG up to 2 MB and refuses PNG, SVG, a location and a public copy.
- **Wave:** expand only. `app` gets SELECT, INSERT, DELETE and UPDATE of `position` only.

## Task 2: Save, list, open and erase photos

- **Files:** `modules/core/people/infrastructure/life-event.ts`, new `life-event-photos.ts` beside it, `domain/error.ts`, `public/index.ts`; `apps/api/src/family-sweep.ts`, a small files port in `apps/api/src` as `forms-files-port.ts` has; `modules/core/files/infrastructure/files-service.ts` for `no-store`; their tests.
- `core/people` depends on a port and never imports `core/files`. Prepare files outside the transaction and claim them inside it, as events do. After a commit that removes a photo, purge its file. After a purge that erased anything, run the files sweep, as `contact-sweep.ts` does.
- **Test first:** create, update, reorder, remove, and a left-out key. An unconfirmed new photo is refused; reordering or removing asks for nothing. A child's event refuses photos and shows none. A file of another community, another purpose or another event answers `photo_unusable`, not a database error. A hidden event has a count and no link; a restore brings its photos back. Two saves at once leave one set. After each of the four ways of erasing, the fake store holds no object; a failed delete is done by the next sweep.

## Task 3: The routes

- **Files:** `packages/contracts/src/life-events.ts`, `apps/api/src/life-event-routes.ts`, `files-routes.ts`, `index.ts`, the production routes snapshot, their tests.
- **Test first:** the new keys and both 422 codes. Photos need `people.restricted.read` to see and `people.manage` too to add. A child's, hidden, unknown or foreign event answers 404 on the photos route. An answer with links is `no-store`. Audit rows hold ids only. A store failure still answers the list. Upload: this purpose needs `people.households` and both permissions; every other purpose keeps the Engagement check; a support session is refused.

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
| The sweep removes the objects         | Skip the files sweep after a purge        | The fake store holds no object           |
| Another community's file is refused   | Attach without `claimForAttach`           | A file of another community              |
| Never a public copy                   | Remove `publicCopy: false`                | The purpose refuses a public copy        |
| No location in a photo                | Remove `noLocation`                       | A JPEG with a location                   |
| Only readers of sensitive records see | Ask for `people.view` on the photos route | A caller without the permission          |
| The upload asks for Family Records    | Keep the Engagement check for it          | A parish without Family Records          |
| A support session can't upload one    | Skip the permission check                 | A support session's upload               |
| Links and photos aren't stored        | Drop `no-store`                           | The answer's and the link's cache header |

Each change is made once, seen to fail, and put back. The weakened tree is never committed.

## Checks

`pnpm gate`, the tenant-isolation and residency suites, the files, people and API integration suites. Then the real admin against the local stack at 1440 and 390 pixels: the form, the box, the card, the dialog, a child's form, delete and restore. Event pictures are looked at again, because their code moves.

## Rollback

Revert the pull request. The table, the triggers and the purpose can stay, because older code ignores them, and the delete trigger still marks files when an event is erased. After a revert the photos can't be seen but are still erased with their events.
