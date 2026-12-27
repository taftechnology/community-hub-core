# Spec: Event images

Slug: event-images
Status: approved (2026-12-26, Abdus Salam)
Architecture refs: §6.3, §12.1, §12.3, §15.5, D17
Sensitive: yes (children's data: photos)

## Problem

A parish can't put a picture on an event. In Laravel every published event has a banner and may have a gallery, and both show on the website. The mobile app has a place for the banner, and it's empty for a parish on Community Hub.

## Scope

In: one banner and up to 12 gallery pictures on an event; the "no children" confirmation; the pictures in the admin, on the public website collection and, for the banner, in the app's event answer; duplicate, move to drafts and delete.

Out: choosing from a media library (it comes with Gallery and Media, C3); pictures on notices, forms and life events; the banner in announcement emails; any change to the app itself.

## Decisions

Approved by the project owner on 2026-12-26.

- **E1. A banner is not required to publish.** Laravel requires one. With the rule that no child may be shown, a parish with only a photo of children would be stuck, or would tick the box anyway. The form suggests a banner and says how the event looks without one. This answers A-Q2 of the Events spec.
- **E2. At most 12 gallery pictures.** Laravel has no limit. Each is a separate file that the website loads.
- **E3. Pictures are uploaded, not picked from a library**, until C3 ships.
- **E4. No stock photo when an event has no banner.** Laravel shows one from Unsplash on the website and in the app. Core shows none, because it's a stranger's photo on the parish's page, loaded from another company's server.

## Behaviour

### The form

A new step, **Media**, between Capacity & RSVP and Publish settings, as in the design board.

- **Event banner** (optional): "Choose banner", a preview, "Change", "Remove". Hint: "A wide picture works best. Without one, your website shows the event's title and date."
- **Gallery** (optional): add several at once, up to 12, with a preview, "Remove", "Move earlier" and "Move later" on each. At 12, the button is off and says "You can add up to 12 pictures."
- **Describe this picture** (optional, 200 characters) under each picture. Hint: "Read aloud to people who can't see it. Do not name a child."
- Accepted: PNG, JPEG or WebP, up to 25 MB as chosen. **The browser redraws each picture before it is sent**: at most 2,000 pixels on its longer side, saved as JPEG, 2 MB or less. Redrawing also drops what a phone hides in a photo, such as where it was taken, and the server refuses a file that still carries a location. A picture the browser can't open says "This picture can't be opened. Use a PNG, JPEG or WebP." SVG, which Laravel took, is refused, because it can carry a script.
- A failed upload says so beside that picture, keeps the others and offers "Try again". Next, Save and Publish wait for uploads to finish.

### The confirmation

When the event will be published or scheduled and has a picture that nobody has confirmed, Publish settings shows a box, **never ticked for the user**:

> I confirm that no child can be seen in these pictures.

Under it: "Pictures on your website can be seen by anyone." Publishing without it shows "Confirm that no child can be seen in the pictures, or remove them." beside the box, and the server refuses the same way (422 on `noChildrenConfirmed`).

- Each picture keeps who confirmed it and when. A new picture on a published event asks again. Changing only the words, the order or other fields doesn't.
- A draft needs no confirmation. Moving an event to drafts, and duplicating it, clears it. A duplicate gets its own copies of the files.

### Where the pictures show

- **Event page in the admin:** the banner at the top and the gallery below the details.
- **Public website collection `engagement.events`:** two optional keys. `banner` is `{ url, alt }`. `gallery` is a list of the same, in order. `alt` is left out when nobody described the picture. An event with no pictures has neither key, so a design that ignores them keeps working.
- **App:** the event's `image` is the banner's address, or null as today. Laravel sends a stock photo when there is none; core doesn't.

A picture is public only while its event is published. Moving to drafts, deleting the event, or removing the picture takes the public copy away right after the save, and clears it from the CDN. If that step fails, the copy stays on the removal list and the next save or removal tries again. A browser that already loaded it may keep it for up to an hour (ADR 0025).

### Scheduled events

As with bulletins (ADR 0025), nothing is copied before the publish time. The first website or app read after it makes the copies, side by side, and then answers. One read does this for three events at most, soonest first; the others are answered without pictures and wait for the next read. If a copy fails, the event is answered without its pictures and the next read tries again. If two reads race, the loser removes its own copies. A read-only or suspended community's pictures wait, as its bulletins do. The confirmation is asked for when the event is scheduled.

### Errors and states

- Store unavailable: "The pictures could not be published. Try again." Nothing is saved, and copies already made are removed.
- Someone else changed the event: the existing 409 message. The uploaded pictures stay in the form.
- A read-only (402) or suspended (423) community: uploads and saves are refused by the existing guard.

## Data

New table `app.event_pictures`. RLS and FORCE RLS on `org_id` and `community_id`, as `app.events`.

| Column                                     | Class    | Note                                                                                       |
| ------------------------------------------ | -------- | ------------------------------------------------------------------------------------------ |
| `org_id`, `community_id`, `id`, `event_id` | internal | `event_id` cascades from `app.events`                                                      |
| `role`                                     | internal | `banner` or `gallery`; one banner per event (unique index)                                 |
| `position`                                 | internal | 0 to 11                                                                                    |
| `file_id`                                  | internal | composite foreign key with `org_id` and `community_id`, as Bulletins; one picture per file |
| `alt`                                      | public   | null, or 1 to 200 characters                                                               |
| `public_object_key`                        | internal | null until the event is live                                                               |
| `no_children_confirmed_at`, `…_by_user_id` | internal | set together or not at all                                                                 |
| `created_at`                               | internal |                                                                                            |

- **A check in the database:** `public_object_key` may be set only when `no_children_confirmed_at` is. So no code path can publish an unconfirmed picture.
- `app.files` gains the purpose `event_picture`: JPEG only (what the redraw makes), 2 MB, permission `events.manage`. A file with an EXIF location is refused when the upload completes. The table's two checks on purpose and type are widened.
- Nothing is encrypted, and nothing links a picture to a person.

## Rules touched

- **§1 rule 4 and A-Q1, children.** The box is never ticked in advance, the server requires it, and the database refuses a public copy without it. It's a person's promise, not a check of the picture. No picture is scanned.
- **§1 rule 1, residency.** Files are stored in the private Sydney bucket. The public copy uses ADR 0025's bucket and CDN. Drafts are never copied.
- **Permission** `events.manage` and the Events module, as now. No new entitlement key, permission or event type.
- **Audit:** the existing event audit rows carry the number of pictures and whether they were confirmed. Never an address, a file name or a description.
- **§1 rule 5:** no address or description in a log.

## Contracts

- `events/create` and `events/update`: optional `banner` (`{ fileId, alt }` or null), optional `gallery` (list, 12 at most), optional `noChildrenConfirmed` (true only). A key that is left out changes nothing, so an admin page opened before the release can't remove pictures.
- `events/get` and `events/view`: `banner` and `gallery`, each with `fileId`, `alt`, `confirmed` and a private link that works for 5 minutes. `events/list` is unchanged.
- `eventsCollectionItem`: optional `banner` and `gallery`. The test that pins "no image key" changes on purpose, as the Events spec says.
- Upload uses the existing routes with the new purpose.

## Infrastructure

The admin's content policy lets pictures load from the private bucket's Sydney address, which uploads already use. Without it a draft's saved picture doesn't show. It's one change in `infra/modules/aws-admin-static`, at no cost, and it goes with the next staging apply. No new resource.

## Risks

| Risk                                           | What limits it                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------- |
| A child in a published photo                   | The box, the server and database checks, who confirmed is kept, and removal at once         |
| A phone photo that says where it was taken     | The browser's redraw, and the server's own check for a location in the file                 |
| Another parish's file on an event              | `claimForAttach` checks organisation, community and purpose inside the save, and RLS holds  |
| A picture public after its event isn't         | Drafts, delete and remove queue the copy's removal in the same transaction; a test for each |
| Two saves at once                              | The event's lock and `expectedUpdatedAt`, as now; the loser's copies are removed            |
| A visitor waits while copies are made          | Once per event, side by side, three events at most in one read                              |
| A website that breaks when a banner is missing | Both keys are optional, and the contract says so                                            |

## Laravel parity

| Laravel                                                     | Core                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------- |
| Banner on the form, the event page, the website and the app | Kept                                                          |
| Banner required to publish                                  | Changed (E1)                                                  |
| Gallery on the form, the event page and the website         | Kept, 12 at most (E2)                                         |
| Pick from the media library                                 | Changed: upload now, library with C3 (E3)                     |
| Up to 50 MB each; SVG accepted                              | Changed: 25 MB as chosen, made smaller in the browser; no SVG |
| Stock photo when there is no banner                         | Dropped (E4)                                                  |
| Duplicate copies the banner                                 | Kept, gallery too, as a draft that needs a new confirmation   |
| No rule about children                                      | Added (A-Q1)                                                  |

## Out-of-band

No new vendor, AWS service or hourly cost. No legal sign-off beyond the client terms already listed for ADR 0025. `architecture.md` §15.5 gains the two keys.
