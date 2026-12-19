# Plan: Mobile RSVPs (A10d3a)

Spec: docs/specs/2026-12-19-mobile-rsvps.md
Status: approved (2026-12-19, Abdus Salam)

Sensitive chunk (authentication). Full plan. One commit per task, test first. Every commit ends with `Refs: docs/plans/2026-12-19-mobile-rsvps.md task N`.

Migration wave: expand only (task 1). There is no migrate step and no contract step.

## Task 1: the `member` RSVP source

- **Files:**
  - `packages/db/drizzle/0054_member_rsvp_source.sql`, with its snapshot and journal entry;
  - `modules/features/engagement/db/schema.ts` (the `event_rsvps_source` check);
  - `packages/contracts/src/events.ts` (`RSVP_SOURCES`) and `events.test.ts`;
  - a new `packages/db/test/member-rsvp-source-migration.integration.test.ts`.
- **Change:**
  - Drop and re-add `event_rsvps_source` with `('staff', 'public', 'member')`.
  - Leave `event_rsvps_source_actor` as it is.
  - The migration ends with a recovery note: expand only; to undo, delete the `member` rows, then narrow the check. Setting them to `public` would hide where they came from.
- **Tests first:**
  - A `member` row with no adding user inserts.
  - A `member` row with an adding user is refused by `event_rsvps_source_actor`.
  - An unknown source is refused.
  - The contract accepts `member` and refuses `app`.
- **Must not break:** rule 2. The table keeps RLS and FORCE RLS; the migration only touches the check.

## Task 2: engagement and people for a member RSVP

- **Files:**
  - `modules/features/engagement/infrastructure/events.ts`;
  - `modules/features/engagement/infrastructure/event-rsvp-people.ts` (the port type);
  - `modules/features/engagement/public/index.ts`;
  - `modules/core/people/infrastructure/activity.ts`, and the `event_rsvp` detail type it exports, with new `changed` and `member` cases in `activity.integration.test.ts`;
  - `packages/contracts/src/people.ts` (`personActivityDetail`: the `action` and `source` enums) and `apps/api/src/people-routes.ts` if its types need it;
  - `apps/api/src/event-rsvp-people.ts` (the port adapter);
  - `apps/admin/src/all-contacts.tsx` and `all-contacts.test.tsx` (the Activity Logs wording);
  - a new `modules/features/engagement/infrastructure/member-rsvps.integration.test.ts`.
- **Change, activity:**
  - The `event_rsvp` detail accepts the action `added`, `removed` or `changed`, and the source `staff`, `public` or `member`.
  - The port's `recordRsvpActivity` takes the same.
  - Activity Logs show `changed` as "RSVP changed: {event title}", with the type "RSVP" and the action "Changed".
- **Change, writes:**
  - `RsvpSource` in `events.ts` (used by `insertRsvpRow`) becomes `"staff" | "public" | "member"`.
  - `addPublicRsvpIn` takes `source: "public" | "member"`. The website caller passes `public`, so its behaviour is unchanged. The source goes through to the activity line.
  - New `setMemberRsvpStatusIn(tx, scope, {event, personId, status, rsvpLimit, now, people, contact})`.
    - `event` is the row `readOpenEventIn` returned with `forUpdate: true`, so the caller already holds the event lock.
    - `contact` is the same callback `addPublicRsvpIn` takes. It returns the member's own `personId`.
  - What `setMemberRsvpStatusIn` does:
    - It finds the person's RSVP for the event.
    - With none, it adds one through `addPublicRsvpIn` with source `member`, which applies the 5,000 limit and capacity.
    - With one in the same status, it does nothing.
    - With one moving from `declined` to a seat-taking status, it checks capacity only, with `wouldExceedCapacity` and the event's seat count, never `publicRsvpHasRoomIn` (which also applies the 5,000 limit). Then it updates `status`.
    - With any other move, it updates `status` with no check.
    - On a change, it writes the `changed` activity line with source `member`.
    - It returns `added`, `changed`, `unchanged` or `full`.
- **Change, reads:**
  - New `listMemberRsvpsIn(tx, {personId, now, limit})`. It joins events that are `published` with `publish_at <= now`, newest RSVP first, and returns `{id, eventId, eventTitle, status, createdAt}`.
  - New `readMemberRsvpIn(tx, {personId, eventId})`.
  - New `readPublishedEventIn(tx, scope, {eventId, now})`: the event's id when it is `published` with `publish_at <= now`, else null. Its dates and `require_rsvp` don't matter. `my-status` uses it.
  - All four are exported through `public/`.
- **Tests first:**
  - The first RSVP is added with source `member` and an `added` activity line with source `member`.
  - A staff delete of a `member` RSVP writes `removed` with source `member` and does not throw.
  - A second call changes the status. A staff RSVP keeps source `staff` and its adding user, and gets a `changed` line.
  - The same status is a no-op, with no activity line.
  - Declined to attending on a full event gives `full`, and the row is unchanged.
  - Attending to maybe on a full event succeeds.
  - Moving to declined frees the seat.
  - Two members race for the last seat: exactly one gets it.
  - `listMemberRsvpsIn` hides draft and not-yet-published events.
  - `readPublishedEventIn` returns null for a draft and for a future `publish_at`, and returns the id for an ended event.
  - `readMemberRsvpIn` returns another person's RSVP as null.
  - A minor fixture's RSVP never appears in either read.
  - The Activity Logs show "RSVP changed: …".
- **Must not break:**
  - the website RSVP and staff RSVP tests;
  - rule 4: only the caller's `personId` is read or written.

## Task 3: the member handlers

- **Files:**
  - `apps/api/src/member-routes.ts`, where `MemberHandlers` gains `rsvp`, `myRsvps` and `rsvpStatus`;
  - `apps/api/src/member-routes.integration.test.ts`.
- **Change.** Each handler does the following, in order:
  1. For an event id, it refuses an id that is not a UUID as `not_found`, before any read.
  2. It reads the member session (`kinds: ["member"]`) and refuses as `unauthenticated` unless `session.member.communityId === input.communityId`.
  3. It runs `resolvePublicTarget` on `mobile.listing`: read mode for the reads, write mode for the RSVP.
     - Inside its `find`, it checks `module.engagement` with `entitledIn`, following `events-public-routes.ts`.
     - It reads the time zone with `readCommunityFacts`, with the fallback `Australia/Sydney`.
     - `find` returns `{timeZone}` when entitled and null when not. It never reads the event.
  4. In the community, it runs `memberAccess`: `blocked` gives `blocked`, and `none` gives `unauthenticated`.
  5. For the RSVP only, in one community transaction, it runs `readOpenEventIn` with `forUpdate: true` and the time zone (null gives `not_found`), then `setMemberRsvpStatusIn` with the `personId` from `memberAccess`. The lock is held until that transaction commits.
  6. `rsvpStatus` reads the event with `readPublishedEventIn` (null gives `not_found`), then `readMemberRsvpIn`. `myRsvps` calls `listMemberRsvpsIn` with a limit of 200.
- **The limit.**
  - `member.rsvp` is 20 a minute, on the RSVP only.
  - It is keyed with `limiterHash(key, communityId, userId)`, using the session's account id in place of the address, so it works with no client address.
  - Without a limiter key, the answer is `unavailable`, as A10d1's handlers answer.
- **Results:**
  - `rsvp`: `done`, `full`, `not_found`, `invalid_status`, `unauthenticated`, `blocked`, plus `MemberRefusal`.
  - `myRsvps`: `{kind: "list", items, timeZone}`, plus the refusals.
  - `rsvpStatus`: `{kind: "status", rsvp: status | null}`, `not_found`, plus the refusals.
- **Tests first:**
  - Two members in one community each see and change only their own RSVP.
  - A member of two communities, holding the token for A, gets `unauthenticated` in B.
  - A blocked member gets `blocked`.
  - A staff (tenant) token gets `unauthenticated`.
  - A community without `module.engagement` gets `not_available`.
  - The 21st RSVP in a minute gets `rate_limited`, with and without a client address.
  - An RSVP to a closed event, an event with `require_rsvp` off, an unknown event and a non-UUID id each get `not_found`.
  - `rsvpStatus` on a draft event and on a future `publish_at` gets `not_found`. On an ended event it answers.
- **Must not break:** A10d1's handlers and their tests.

## Task 4: the compat routes

- **Files:**
  - a new `apps/api/src/compat/rsvp-routes.ts`;
  - `apps/api/src/index.ts` (wiring);
  - `apps/api/src/__snapshots__/production-routes.txt`;
  - a new `apps/api/src/compat/rsvp-routes.integration.test.ts`.
- **Change:**
  - The specs `POST /mobile-app/events/{id}/rsvp`, `GET /mobile-app/rsvps` and `GET /mobile-app/events/{id}/my-status`, built with `compatRoutes`.
  - They map the handlers' results to the spec's answers.
  - Status mapping: Title case to and from core's lowercase.
  - `date` is `M j, Y` in the community's time zone.
  - The 401 body is `{message: "Unauthenticated."}`.
  - The query string is never read.
- **Tests first:**
  - Each answer in the spec, with status code and body:
    - 200 for each call;
    - 401 with no token, with a dead token and with a token for another community;
    - 403 for a blocked member;
    - 404 for an unknown or closed event;
    - 422 for a bad status, `Going` included;
    - 422 when the event is full;
    - 429 over the limit.
  - The same calls on the API hostname get the gate's 404.
  - `?email=` is ignored, and the request log line carries the pattern only.
- **Must not break:**
  - the gate rules: compat on community hosts only, and parameters single-segment;
  - rule 5: no email or name in a log or a path.

## Task 5: the "App" badge for staff

- **Files:**
  - `apps/admin/src/event-rsvps.tsx` and `apps/admin/src/event-rsvps.test.tsx`;
  - `apps/admin/src/events-api.ts` (`isRsvp` and the RSVP row type accept `member`). Without this, one `member` row makes the whole RSVP list fail to parse.
- **Change:** source `member` shows `<StatusBadge tone="neutral">App</StatusBadge>`, as `public` shows "Website".
- **Tests first:**
  - A list holding a `member` row parses (`events-api` test), and that row shows "App" and no "Website".
  - The axe check passes on the list with the badge.
- **Must not break:** WCAG 2.2 AA (axe).

## Task 6: documentation and catalogue

- **Files:**
  - `architecture.md` §13.3: one line saying RSVPs, My RSVPs and `my-status` are served on community hosts for a member token.
  - `docs/roadmap.md`: A10d3a done, plus the snapshot. Add a lane A row, not started, after A10d3c: "Guest RSVP in the app". It covers a guest route for the next app release, where a guest RSVPs with name and email, under its own bot protection in place of Turnstile, keeping the website RSVP's under-18 rule (a child gets an enquiry only), with the app's Log in or RSVP with email choice.
  - `docs/work-split.md`: the same row in lane A, sensitive (children's data; a public write).
  - `docs/work-split.md`: A10d3a done.
- **Test:** `pnpm gate` (Prettier).

## Must-fails

The implementer makes each change once, runs the named test, sees it fail, restores the source, and reports the result. No weakened tree is committed.

| Setting the spec names                         | Change that weakens it                                                                          | Test that must fail                                 |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| The person comes from `memberAccess` only      | The handler takes `personId` from an input field, filled with the other member's id in the test | task 3, "each sees and changes only their own RSVP" |
| Token bound to the host's community            | Drop `session.member.communityId === input.communityId`                                         | task 3, the member of two communities               |
| Only events open for RSVP                      | Replace `readOpenEventIn` with a plain lookup by id                                             | task 2 or 3, the closed-event test                  |
| Status change keeps the source and adding user | Write `source = 'member'` on the update                                                         | task 2, the staff RSVP stays `staff`                |
| Capacity on declined to attending              | Skip the capacity check on a change                                                             | task 2, the full-event change test                  |
| My RSVPs lists published events only           | Drop `status = 'published'` from `listMemberRsvpsIn`                                            | task 2, the draft-event test                        |
| `module.engagement` entitlement                | Drop the `entitledIn` check from `find`                                                         | task 3, `not_available`                             |
| `my-status` only for published events          | Drop `publish_at <= now` from `readPublishedEventIn`                                            | task 2, the future `publish_at` test                |
| No minor in the reads                          | Drop the person filter from `listMemberRsvpsIn`                                                 | task 2, the minor fixture never appears             |
| No email in the request log                    | Log the request URL in place of the pattern in `compatRoutes`                                   | task 4, the log line carries the pattern only       |
| The `member` source check                      | Widen the check to accept any text                                                              | task 1, the unknown source refused                  |

## Rollback

- Revert the merge. The compat routes go, and the app's three calls get the router's 404 again.
- The `member` rows stay valid under the wider check. To narrow it again, first delete or re-source those rows (the recovery note).
- No data is lost: an RSVP made from the app is an ordinary RSVP row.
