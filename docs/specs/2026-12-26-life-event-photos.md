# Spec: Life event photos

Slug: life-event-photos
Status: approved (2026-12-27, Abdus Salam)
Architecture refs: §1 rules 1, 2, 4 and 5 of AGENTS.md; §6.3, §12.1, §12.3 points 4 and 6, §12.4; ADR 0017, ADR 0021, ADR 0025, ADR 0034
Sensitive: yes (children's data, a religious record, encryption, a migration)

## Problem

Staff can't keep a photo with a life event. In Laravel a wedding or an anniversary can have photos, and the family's page shows the first one on the event's card.

## Scope

In: photos on an adult's event and on a family event; the "no children" confirmation; the photos on the Life Events tab; removal when a photo is taken off or its event is erased.

Out: photos on a child's event (O2 (a), 2026-12-23); choosing from a media library (it comes with Gallery and Media, C3); photos in the mobile app, on the website or in an export (life events are in none of them); copying Laravel's photos across (that belongs to the migration, see Out-of-band).

## Decisions

Already decided by the project owner on 2026-12-23: photos on adults' and family events only; photo files are erased with the event after 720 hours, not when it is hidden.

Approved by the project owner on 2026-12-27:

- **P1. The "no children" box is asked for on an adult's event too, not only a family event.** The 2026-12-23 answer named family events. But other staff than a Community Admin read adults' events, and rule 4 lets only the guardian and a Community Admin see a child. The effect: a wedding photo with a child in it can't be kept here until children's photos are built.
- **P2. At most 12 photos on an event.** Laravel has no limit. Twelve is the number approved for event galleries.
- **P3. No description under a photo.** Laravel has none, and it would be one more place to type somebody's details.

## Behaviour

### The form

Add and Edit life event, for an adult or the family, gain **Photos** (optional) below Notes.

- Add several at once, up to 12. Each has a preview, "Remove", "Move earlier" and "Move later". The first photo is the one on the card, and the hint says so. At 12, the button is off and says "You can add up to 12 photos."
- Files are accepted, redrawn and checked as event pictures are: PNG, JPEG or WebP up to 25 MB as chosen; the browser saves a JPEG of at most 2,000 pixels and 2 MB, which drops where the photo was taken; the server refuses one that still carries a location.
- A failed upload says so beside that photo, keeps the others and offers "Try again". Save waits for uploads to finish.
- When there is a photo that isn't saved on the event yet, a box appears, **never ticked for the user**: "I confirm that no child can be seen in these photos." Under it: "Children's photos can't be kept on life events." Saving without it shows "Confirm that no child can be seen in the photos, or remove them." beside the box, and the server refuses the same way.
- A child's Add form has no Photos part, and the server refuses photos on a child's event.

### The Life Events tab

- A card shows the event's first photo. With more than one, it also shows "3 photos", a button that opens them all in a dialog with "Photo 1 of 3", Previous and Next. With one photo, the photo itself opens the dialog.
- The photo's text for a screen reader is "Photo 1 of 3, " and the event's title.
- The browser loads a card's photo only when the card is near the screen. A link works for five minutes; an expired one is asked for again, once. A photo that still doesn't load says "This photo can't be shown."
- The Deleted filter shows how many photos an event has, and no photo. Restoring brings them back.

### Removing

- Taking a photo off an event erases the file right after the save.
- Deleting an event hides it and its photos. When the event is erased, its files go in the same sweep. The same holds when a contact or a family is erased, and when a parishioner deletes their own account.
- Erasing runs as it does today (ADR 0021): the first time someone opens or changes the community's families (or its contacts, for an erased contact) after 720 hours, not on a clock. A read-only community's sweep waits. So a hidden event's photos may stay longer than 720 hours, but nobody can see or restore them.
- If the file store fails, the file stays private and marked for removal, and the next upload or erasing in the community tries again. As with every private file, the store keeps an old version for up to 30 days after that.

### Errors and states

- File store unavailable: "The photos could not be loaded. Try again." The event's other details still show.
- Someone else changed the event: the existing 409 message. The photos stay in the form.
- A read-only (402) or suspended (423) community: uploads and saves are refused by the existing guard.

## Data

New table `app.life_event_photos`. RLS and FORCE RLS on `org_id` and `community_id`.

| Column                                     | Class    | Note                                                                                  |
| ------------------------------------------ | -------- | ------------------------------------------------------------------------------------- |
| `org_id`, `community_id`, `id`, `event_id` | internal | `event_id` cascades from `app.life_events`                                            |
| `position`                                 | internal | 0 to 11                                                                               |
| `file_id`                                  | internal | foreign key with `org_id` and `community_id`, as `event_pictures`; one photo per file |
| `no_children_confirmed_at`, `…_by_user_id` | internal | never null, so the database holds no unconfirmed photo                                |
| `created_at`                               | internal |                                                                                       |

- **A trigger refuses a row whose event belongs to a minor**, whatever the code does.
- **A trigger marks the file for removal when a photo's row is deleted**, whichever way it goes: a save, or one of the four existing erasing functions (life events, contacts, families, a member's own account). Those functions keep their bodies.
- `app.files` gains the purpose `life_event_photo`: JPEG only, 2 MB, no location, restricted, never a public copy. The two checks on purpose and type are widened.
- **The photo itself is `restricted`.** It is encrypted by the private Sydney bucket's key (ADR 0025), as every stored file is, certificate PDFs included. It is not under the family's key, which seals a family event's words. That is a choice: a browser can't open a file sealed by the service, so the service would have to pass every photo through itself. So erasing a family's key doesn't erase its photos; the sweep does. Rule 4's family key is for a child's details, and no child's photo is accepted.
- No encrypted column is added, so there is no blind index decision.

## Rules touched

- **§1 rule 4, children.** No photo on a child's event, in the form, the service and the database. The box on every other event, required by the server and recorded. It is a person's promise, not a check of the picture. No photo is scanned.
- **§1 rule 1, residency.** Private Sydney bucket only. The purpose refuses a public copy before any store call.
- **Permissions**, all existing: seeing photos needs `people.restricted.read`; adding or removing needs `people.manage` as well, as editing the event does. Uploading asks for both.
- **Module.** `people.households`. The upload routes check the Engagement module for every purpose today, both to start and to complete an upload. For this purpose they ask for Family Records instead; to complete, they read the purpose from the stored upload: a parish without Engagement can still add a life event photo, and one without Family Records can't.
- **Support sessions** (ADR 0034) reach no life event route and hold no `people.restricted.read`. They can reach the upload routes, which refuse them this purpose: neither of its permissions is one a support session holds.
- **Audit**, ids only: opening an event's photos writes `people.life_event.photos_viewed`; a save that confirms photos writes `people.life_event.photos_confirmed`. The list's existing row covers the photo on each card. Never an address or a file name.
- **§1 rule 5.** No address in a log. The link is a signed address on the file store and holds opaque ids only.

## Contracts

- `life-events/create` and `/update`: optional `photos`, a list of file ids in order, 12 at most, and optional `noChildrenConfirmed` (true only). Left out, `photos` changes nothing, so an admin page opened before the release can't remove any. An unconfirmed new photo answers 422 `no_children_confirmation`; a file that isn't usable (unknown, not finished, another community's, another purpose's, already on another event, or named twice) answers 422 `photo_unusable`. Photos on a child's event answer 422 `photo_not_allowed` to a Community Admin, and 404 to anyone else, as every write to a child's event does. An empty list on a child's event is the same as none.
- **The order of checks on a save:** the caller's permissions, then the event or person (a child's and an unknown one give the same 404 to anyone but a Community Admin), then photos on a child's event, then the box, then the files. So no answer about a photo tells a caller that a child's event exists.
- `life-events/list`: an adult's or family event gains `photoCount` and `firstPhotoUrl`, null when there is none or no link can be made. A child's item is unchanged. Deleted events get the count only.
- New `POST /v1/people/life-events/photos`, `{ communitySlug, eventId }`: the photos in order, each with `fileId` and a link. A child's, hidden or unknown event answers 404.
- Answers that hold links are sent `no-store`, and so are the photos.
- Upload uses the existing routes with the new purpose.

## Risks

| Risk                                           | What limits it                                                                                      |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| A child in a photo that other staff can see    | The box, the server and database checks, and who confirmed is kept                                  |
| A photo that outlives its event                | One trigger for every way a row can go, and a files sweep after every erasing, with a test for each |
| Another parish's file, or another file purpose | `claimForAttach` checks organisation, community and purpose inside the save, and RLS holds          |
| A link passed on by a staff member             | Five minutes, private bucket. Someone who can see a photo can always save it                        |
| A long tab that loads many photos              | One photo a card, loaded near the screen; the list already stops at 200 events                      |
| The upload guard's change weakens another file | The other purposes keep the Engagement check they have today, with a test for each                  |

## Laravel parity

| Laravel                                           | Core                                                              |
| ------------------------------------------------- | ----------------------------------------------------------------- |
| Photos on the add and edit forms                  | Kept, except on a child's event (decided 2026-12-23)              |
| No limit                                          | Changed: 12 (P2)                                                  |
| Pick from the media library, or upload            | Changed: upload now, library with C3                              |
| First photo on the event's card                   | Kept, and the others can be opened (Laravel shows only the first) |
| Photos deleted at once with the event             | Changed: erased after 720 hours, so a restore brings them back    |
| Photos on a public address that anyone could open | Changed: private, with a five-minute link                         |
| No rule about children                            | Added (P1)                                                        |

## Out-of-band

- No new vendor, AWS service or hourly cost. Storage is the existing bucket.
- The admin's content policy already allows private pictures (`event-images`). It reaches staging with the next apply, and photos don't show there until then.
- **Migration from Laravel.** Laravel's photos were never confirmed, so the migration can't simply copy them. That is a decision for the migration chunk.
- ADR 0017 gains a status note, and `architecture.md` §12.3 point 4 and §12.4 gain a line each.
