# Plan: Event images

Spec: docs/specs/2026-12-25-event-images.md
Slug: event-images
Status: approved (2026-12-26, Abdus Salam)

Branch: `feat/2026-12-25-event-images`, from `origin/main`. Seven tasks, one commit each. No staging apply in this chunk: the content policy goes with the next one, and the phone proof covers the behaviour.

## Task 1: The table and the file purpose

- **Files:** the next free migration in `packages/db/drizzle` with its journal and snapshot, `modules/features/engagement/db/schema.ts` and `module.manifest.ts`, `modules/core/files/db/schema.ts` and `domain/purposes.ts`, their tests.
- **Test first:** RLS and FORCE RLS on `event_pictures`; another community reads nothing. A public key without a confirmation is refused. A second banner, a 13th position, a half-set confirmation and an empty or 201-character `alt` are refused. Deleting an event deletes its pictures' rows. A file of another community is refused by the foreign key. The purpose takes a JPEG up to 2 MB and refuses SVG, PNG and a JPEG with a location. The two checks on `app.files` are widened, and the other purposes still pass. For this purpose only, `completeUpload` reads the first 65,536 bytes, the most an EXIF block can hold, and looks for the location tag; a logo with a location is still accepted, as today.
- **Wave:** expand only.

## Task 2: Save, publish and remove pictures

- **Files:** `modules/features/engagement/infrastructure/events.ts`, a new `event-pictures.ts` beside it, `domain/events.ts`, their tests.
- Follow the bulletins' order: prepare the files and make public copies outside the transaction, then claim the files, confirm the copies, queue old ones for removal and write the rows inside it. A failed commit removes its own copies. After each commit that queues a removal, call `drainRemovals`. Duplicate copies each file with `copyFile` before its transaction, and discards them if it fails. Due scheduled events get their copies as `promoteDue` does for bulletins.
- **Test first:** draft, publish, schedule, change one picture, reorder, remove, move to drafts, publish again, duplicate, delete. A left-out key changes nothing. An unconfirmed picture stops a publish, a schedule and a change to a published event, and nothing is copied. A file of another community, another purpose or another event is refused with a field error, not a database error. The fake store shows each removed copy deleted and cleared from the CDN after the save, and a failed removal done by the next one. A store failure on the third of four copies saves nothing. Two saves at once leave one set of copies.

## Task 3: The routes

- **Files:** `packages/contracts/src/events.ts`, `apps/api/src/event-routes.ts`, their tests.
- **Test first:** the new keys and their refusals; private links in `get` and `view`; no public address in either for a draft or scheduled event; audit rows with a count and no address, name or description; 402 and 423 as now; a user without `events.manage` can't upload.

## Task 4: The website collection and the app

- **Files:** `modules/features/engagement/domain/events-projection.ts`, `infrastructure/public-reads.ts` and `events.ts`, `packages/contracts/src/events.ts`, `apps/api/src/events-public-routes.ts`, `apps/api/src/compat/content-routes.ts`, their tests.
- **Test first:** both keys, their order and their absence. A draft, a scheduled event and a removed picture give no address, and before its time a scheduled event has no public copy. The first read after it, by the website or the app, makes the copies; two at once leave one set; a read with four due events copies three; a failed copy gives the event without pictures; a suspended community copies nothing. The projection never returns a file id or who confirmed. With no https base address the pictures are left out. The app's `image` is the banner's address or null.

## Task 5: The Media step

- **Files:** `apps/admin/src/event-form.tsx`, new `event-pictures.tsx` and `picture-shrink.ts`, `events-api.ts`, their tests.
- **Test first:** add, describe, reorder and remove by keyboard, with focus kept. The 12 limit. A failed upload and "Try again". Publish waits for uploads. The box is unticked each time the form opens and after a new picture. The shrink gives a JPEG within the limits, and one made from a photo with a location carries none (run in a real browser). axe.

## Task 6: The event page and the admin's content policy

- **Files:** `apps/admin/src/event-view.tsx`, `infra/modules/aws-admin-static/main.tf`, its tests.
- **Test first:** banner and gallery with their descriptions; an expired link reloads once. The Terraform test pins the exact `img-src` list.

## Task 7: Documents

- **Files:** `architecture.md` §15.5, `docs/work-split.md`, `docs/roadmap.md` (done, snapshot). The Events spec stays as merged.

## Settings and the change that must fail each test

| Setting                                   | Weakened source                          | Test that must fail                     |
| ----------------------------------------- | ---------------------------------------- | --------------------------------------- |
| No public copy without a confirmation     | Drop the check in the migration          | A public key without a confirmation     |
| The server asks for the box               | Skip the test in `event-pictures.ts`     | Publish with an unconfirmed picture     |
| A new picture asks again                  | Carry the old confirmation to a new file | Change one picture on a published event |
| The box is never ticked in advance        | Default it to true in the form           | The box is unticked when the form opens |
| Another community's file is refused       | Attach without `claimForAttach`          | A file of another community             |
| Moving to drafts removes the copies       | Skip the queue on that path              | Move to drafts                          |
| Nothing is copied before the publish time | Copy when the event is scheduled         | A scheduled event has no public copy    |
| A removed picture leaves the CDN          | Skip `drainRemovals` after the commit    | The fake store shows the copy deleted   |
| No location in a picture                  | Skip the check when an upload completes  | A JPEG with a location is refused       |
| Only public fields in the projection      | Return the whole row                     | No file id or confirming user           |
| JPEG only                                 | Add SVG to the purpose                   | The purpose refuses SVG                 |
| The policy names one private bucket       | Use `https:` in `img-src`                | The exact `img-src` list                |

Each change is made once, seen to fail, and put back. The weakened tree is never committed.

## Checks

`pnpm gate`, the tenant-isolation and residency suites, the files, engagement and API integration suites, the website and app contract tests. Then the real admin against the local stack at 1440 and 390 pixels: the Media step, the box, the event page, and a photo with a location that comes out without one.

## Rollback

Revert the pull request. The table and the purpose can stay, because older code ignores them. Before the revert, move every event with a picture to drafts, which removes the public copies. A copy left behind stays at an address that nothing links to. If the policy was applied, the next apply puts the old one back.

## Amendments

- **A1 (task 3).** An event's audit row holds ids only, so it shows how many pictures there are but not whether they were confirmed. A second row, `engagement.event.pictures_confirmed`, is written with the save that newly confirms pictures. It names the event and those pictures, and stays after a picture is deleted.
- **A2 (task 6).** `infra/regions/au/tests/cell.tftest.hcl` also pins the admin's whole content policy, so it changes with the module's test.
- **A3 (review).** Support operators (ADR 0034) may open and edit events, a decision made before events had pictures. Under §1 rule 4 a support session gets no link to a picture nobody at the community has confirmed, and it can't give the confirmation. The community's own staff confirm and publish.
- **A4 (review).** `url` may be null: for A3, and when a link can't be made. A link that fails after a save doesn't make the save look failed.
- **A5 (review).** The server's location check covers coordinates in a file's EXIF, in each directory of its main chain (where cameras put them), and in its XMP. It does not look inside the directories nested in those, or for a place written in words, such as a city name. The browser's redraw drops those too, so only a file sent straight to the API could carry one.
- **A6 (review).** An event that has ended is still published, so its pictures keep their public address until the event is moved to drafts or deleted, though the website and app no longer list it.
- **A7 (task 6).** The proof tool's event steps and its policy test follow the new Media step and the picture address.
