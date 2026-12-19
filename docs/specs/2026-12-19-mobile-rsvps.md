# Spec: Mobile RSVPs (A10d3a)

Slug: mobile-rsvps
Status: approved (2026-12-19, Abdus Salam)
Architecture refs: §11.1 (member sessions), §12.1 (classification), §12.3 (minors), §13.3 (the member flow), §13.6 (compatibility), §17 (API); ADR 0039 (member sessions), ADR 0040 (member self-deletion), ADR 0041 (community hostnames); spec 2026-12-13-events (RSVP rules); owner decision 2026-12-19 (A10d3 split into A10d3a, A10d3b and A10d3c)

## Problem

A parishioner signed in to the installed Parish Hub app (`parish-hub-au`) cannot RSVP to an event, see their RSVPs, or see whether they have already RSVP'd. The app makes three calls Laravel answers and core does not:

- `POST /api/mobile-app/events/{id}/rsvp`;
- `GET /api/mobile-app/rsvps`;
- `GET /api/mobile-app/events/{id}/my-status`.

On core today the event screen shows no RSVP state, the RSVP button fails, and the side menu's My RSVPs is empty. A parish cannot move to core until these work. The cutover also waits for A10d3b, A10d3c, A10d4 and A3.

## Scope

In:

- The three calls above through the compatibility router (ADR 0041), on a community host, at both `/api/...` and `/api/v1/...`. Each needs a member token for that community (ADR 0039).
- The RSVP is always for the signed-in member's own contact. The member can change its status later.
- My RSVPs: the member's own RSVPs to published events.
- `my-status`: whether the member has an RSVP to one event, and its status.
- An RSVP source `member`, shown to staff as "App" in the event's RSVP report, alongside "Website".

Out:

- **Paid tickets** (`purchase-ticket`) and `has_ticket: true`. Core events have no price, so `has_ticket` is always false. Paid tickets come with Commerce.
- **Guest RSVP by email in the app.** The installed app asks a guest to log in and sends nothing. The project owner decided on 2026-12-19 that the next app release lets a guest RSVP with an email address through a guest route for the app, with its own bot protection, because a native app cannot solve Turnstile. It must keep the website RSVP's under-18 rule: a child gets an enquiry only. That route is a new roadmap row ("Guest RSVP in the app"), added by this chunk's last task. A guest RSVP by email matches an existing contact by email or creates one, the same as the website RSVP and form submissions do. A child still gets an enquiry only and no contact.
- **RSVPs for family members.** Laravel has none: the app RSVPs only for the signed-in person.
- **Push or email on RSVP.** Laravel sends neither. A3 owns notifications.
- **`/v1/member/*` routes on the API hostname for these calls.** They come when the app moves to core's own contracts. This chunk adds the member handlers the compat routes call, so those routes can reuse them.
- **Family members (A10d3b), Certifications (A10d3c) and donation history (A10d4).**

## Behaviour

**Who can call**

- Each call reads the bearer token as a member session for the host's community (`readSession` with `kinds: ["member"]`, community bound), then `memberAccess` for the contact.
- The target check is A10d1's: `resolvePublicTarget` on `mobile.listing`, in read mode for the two reads and write mode for the RSVP. Inside its `find`, `module.engagement` is checked with `entitledIn`, as the website RSVP does. A community without either is the router's 404, "This parish is not available in the app." The event itself is never read inside `find`.
- The community's time zone, for the open-for-RSVP check and the `M j, Y` date, comes from `readCommunityFacts` (Community Info). Without one, it is `Australia/Sydney`, as the router's other reads do.
- Answers:
  - No token, or a token that is not a live member session for this community: `401 {message: "Unauthenticated."}`. This is the body Laravel's `auth:sanctum` middleware sends for an expired token. The app shows the message in a toast and stays signed in, as it does with Laravel today.
  - A blocked member (`memberAccess` is `blocked`): `403 {success: false, message: "This account has been deactivated."}`.
  - No link, or a contact that is no longer a visible adult: 401, as for a dead session.

**`POST .../events/{id}/rsvp`**

- Body: `{name, status, email?, booking_type?}`. Only `status` is read. It is one of `Attending`, `Maybe`, `Pending` and `Declined`, case as sent. `name`, `email` and `booking_type` are ignored. The contact's name never changes from the app.
- A missing or unknown status: `422 {message: "The selected status is invalid.", errors: {status: ["The selected status is invalid."]}}`. Laravel also accepted `Going` and `Not Going`, which then failed on insert. The app never sends them, and core refuses them here.
- `{id}` is a core event id. The app takes it from the router's events list. An id that is not a UUID is the same 404 as an unknown event. It is checked before any read, the session included, so it answers 404 even with no token: it reveals nothing about any event.
- The event must be open for RSVP: `readOpenEventIn` (published, `publish_at` reached, dated, not ended in the community's time zone, `require_rsvp` on).
  - Anything else, an unknown id included: `404 {success: false, message: "Event not found"}`. Laravel accepted unpublished and past events; core does not.
- **First RSVP:** it is added for the member's contact with source `member` and no adding user, under the same rules as the website RSVP:
  - the event row lock;
  - the 5,000 RSVP limit;
  - capacity, where Attending, Maybe and Pending take a seat and Declined takes none;
  - the `event_rsvp` activity line on the contact.
- **Existing RSVP**, whatever its source (staff, website or app): only its status changes.
  - Moving from Declined to a seat-taking status checks capacity only. The 5,000 limit counts rows, and a change adds none.
  - A move between seat-taking statuses, and any move to Declined, checks nothing. Moving to Declined frees the seat.
  - The same status again is a no-op that still answers 200.
  - Its source and adding user never change. When the status changes, the contact's Activity Logs get an `event_rsvp` line with the action `changed` and the source `member`, worded "RSVP changed: {event title}".
- A full event: `422 {success: false, message: "Sorry, this event has reached full capacity."}`, as Laravel words it. The same answer covers the 5,000 limit.
- Success: `200 {success: true, message: "RSVP updated successfully"}`.
- Limit: `member.rsvp`, 20 a minute, keyed by the member's account id and the community, never by the client address. Over it: `429 {success: false, message: "Too many requests. Please try again shortly."}`.

**`GET .../rsvps` (My RSVPs)**

- The query string is ignored. The app sends `?email=`, which is never read, never logged, and never reaches the request line (the router logs the pattern only).
- Answer: `200 {success: true, data: [{id, event_id, event_title, status, date}]}`.
  - `status` is Title case (`Attending`, `Maybe`, `Pending`, `Declined`).
  - `date` is the RSVP's own date in the community's time zone, formatted `M j, Y` (for example `Dec 19, 2026`), as Laravel sends it.
  - Newest RSVP first. At most 200 rows.
- Only RSVPs to events that are published, with `publish_at` reached, are listed. Laravel listed deleted ones as "Deleted Event"; core shows no event that is not published.
- Empty: `{success: true, data: []}`. The app shows its own empty text.

**`GET .../events/{id}/my-status`**

- The event must be published and past `publish_at`. Otherwise `404 {success: false, message: "Event not found"}`.
- Answer: `200 {success: true, has_rsvp, has_ticket: false, rsvp_status}`. `rsvp_status` is Title case, or null when there is no RSVP.
- Ended events still answer, so the app can show "RSVP'd: Attending" on a past event.

**Errors and offline**

- Any unexpected failure: `503 {success: false, message: "The service is unavailable. Please try again."}`, the router's answer. The app shows its own fallback.
- Offline is the app's own state; core does nothing for it.

**Staff**

- The event's RSVP report shows an "App" badge for source `member`, next to the existing "Website" badge for `public`.
- Staff can delete app RSVPs as they do any RSVP. Core has no staff route that changes an RSVP's status; staff add and delete only. A staff delete of an app RSVP writes the `removed` activity line with the source `member`.
- The contact's Activity Logs show the app's RSVP lines like the website's: "RSVP added", "RSVP changed" and "RSVP removed".
- The export gains nothing new: it has no source column today.

## Data

Migration `0054_member_rsvp_source`, expand only:

- `app.event_rsvps.source` check widened from `('staff', 'public')` to `('staff', 'public', 'member')`.
- `event_rsvps_source_actor` is unchanged: `(source = 'staff') = (added_by_user_id is not null)` already holds for `member`, which has no adding user.
- No new column and no new table. `source` stays `internal`.

`RSVP_SOURCES` in `packages/contracts` gains `member`.

The `event_rsvp` activity detail, which is not a column change, widens:

- `action` becomes `added`, `removed` or `changed`;
- `source` becomes `staff`, `public` or `member`.

`person_activity.detail` is JSON checked in code (`activity.ts`), so this needs no migration.

**Deploy order.** The admin and the API ship in the same release, and the contract accepts `member` from task 1. Production has no `member` rows until a parish's cutover, because production community hosts stay unattached. So an admin bundle that is still open from before the release never meets one.

## Rules touched

- **Entitlements:** `mobile.listing` and `module.engagement`, read for the reads and write for the RSVP. No permission: an app member holds no role (ADR 0039).
- **Children:** `memberAccess` admits only a visible adult. The RSVP is the member's own. No minor's RSVP, name or link is read or written. A guardian cannot RSVP for a child here, because RSVPs for family members are out of scope.
- **Tenancy:** the community comes from the host only (ADR 0041). The token must be bound to that community, and every read and write runs in that community's scoped transaction.
- **Residency and logs:** nothing leaves the region. The router logs the route pattern, the status and the request id only. The `?email=` query is ignored and never logged.
- **Retention:** delete my account already deletes the member's RSVPs (`app.self_delete_member`, ADR 0040). This chunk changes nothing there.

## Contracts

- **Compat routes**, on community hosts only, `compat: true`, at both `/api/...` and `/api/v1/...`:
  - `POST /mobile-app/events/{id}/rsvp`;
  - `GET /mobile-app/rsvps`;
  - `GET /mobile-app/events/{id}/my-status`.

  The `{id}` parameter is a single path segment, held to the gate's parameter rule.

- **`MemberHandlers` gains three handlers:** `rsvp`, `myRsvps` and `rsvpStatus`. Each takes `{communityId, accessToken, address, ...}` and returns a result union, as A10d1's handlers do.
- **Engagement:**
  - `addPublicRsvpIn` takes the source as a parameter (`public` or `member`).
  - A new `setMemberRsvpStatusIn` changes the status of an existing RSVP under the event lock.
  - A new `listMemberRsvpsIn` and `readMemberRsvpIn` read by `person_id`.
  - All are exported through `public/`.
- **`RSVP_SOURCES`:** `["staff", "public", "member"]`.
- **Gate snapshot:** six new production routes.
- **No new event and no new manifest key.** The limit `member.rsvp` is declared where `member.auth` is.

## Risks

- **Another member's RSVP.** Mitigation: the person always comes from `memberAccess` for the session's user, never from the request. A test signs in two members and shows each sees and changes only their own RSVP.
- **Another community's RSVP.** Mitigation: the community-bound token and the host's community must agree. A test uses a member of two communities.
- **An RSVP to a closed or hidden event.** Mitigation: `readOpenEventIn` for the write; published and `publish_at` reached for `my-status`; published only for My RSVPs. Each has a test.
- **Capacity races between app, web and staff.** Mitigation: every writer that adds a row or takes a seat holds the event row lock. A staff delete only frees a seat, so it needs none. A test races two last-seat RSVPs.
- **Undoing a staff RSVP's source or adding user.** Mitigation: the status change touches `status` only. A test shows a staff RSVP keeps its source and adding user.
- **An email in the logs.** Mitigation: the query is never read, and the request line logs the pattern. A test checks the log line.

## Laravel parity

| Laravel                                                                                         | Core                                                                                                                                            |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| RSVP with `name`, `status`, `email`; `updateOrCreate` by event and email                        | **Kept**, changed: by the member's contact, not email; `name` and `email` ignored, so the contact's name is never overwritten                   |
| Statuses `Attending`, `Maybe`, `Pending`, `Declined`, plus `Going` and `Not Going` (which fail) | **Kept** for the four that work. `Going` and `Not Going` get a 422 instead of a SQL error                                                       |
| RSVP to any event, published or not, past or not                                                | **Changed**: only events open for RSVP (a fix, per the events spec)                                                                             |
| RSVP ignores `require_rsvp`                                                                     | **Changed**: an event with RSVPs turned off refuses one, as the website RSVP does (`readOpenEventIn`)                                           |
| No rate limit on RSVP                                                                           | **Changed**: 20 a minute per member and community                                                                                               |
| Expired token: the `auth:sanctum` middleware's `401 {message: "Unauthenticated."}`              | **Kept**. The controllers' own `{success: false, message: "Unauthenticated."}` is not used, because the middleware answers first in Laravel too |
| Capacity counted declined RSVPs and was never decremented                                       | **Changed**: Declined takes no seat, and moving to Declined frees one (a fix, per the events spec)                                              |
| Full event message "Sorry, this event has reached full capacity."                               | **Kept**                                                                                                                                        |
| Paid event: 422 "This event requires payment…"                                                  | **Not applicable**: core events have no price yet                                                                                               |
| My RSVPs: `{id, event_id, event_title, status, date}`, `date` as `M j, Y` of the RSVP           | **Kept**                                                                                                                                        |
| My RSVPs lists every RSVP, with no cap                                                          | **Changed**: the newest 200                                                                                                                     |
| My RSVPs lists deleted events as "Deleted Event" and unpublished events                         | **Changed**: published events only                                                                                                              |
| My RSVPs 500 leaks the exception text                                                           | **Changed**: the router's generic 503                                                                                                           |
| `my-status`: `{has_rsvp, has_ticket, rsvp_status}`; 404 "Event not found" for an unknown id     | **Kept**; `has_ticket` is always false until paid tickets exist                                                                                 |
| `my-status` answers 200 for an unpublished event                                                | **Changed**: 404, as for an unknown event (the event is not public)                                                                             |
| The app's `?email=` on My RSVPs and `my-status`                                                 | **Changed**: ignored, never read or logged (§1 rule 5)                                                                                          |
| Staff RSVP list has no source                                                                   | **Changed**: an "App" badge, next to core's existing "Website"                                                                                  |

No Laravel feature is dropped.

## Out-of-band

- **Legal sign-off:** none.
- **Architecture:** no decision changes. `architecture.md` §13.3 gets one line noting that RSVPs are served on community hosts.
- **Subprocessor:** none.
- **Cost:** none. No resource billed by the hour or the month.
- **Staging:** covered by the next milestone staging proof, which signs in a member on a community host, RSVPs, and reads My RSVPs and `my-status`.
