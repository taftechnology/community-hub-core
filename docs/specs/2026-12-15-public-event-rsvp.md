# Spec: Public event RSVP

Slug: public-event-rsvp
Status: approved (2026-12-15, Adnan Bin Hossen)
Architecture refs: §12.1, §12.3, §15.5, D4 and D5 of docs/specs/2026-12-13-events.md, docs/specs/2026-12-15-forms-enquiries.md (public-submit kit, rate limiting, origins, fail closed, Q5 deferral), ADR 0017, ADR 0035
Rows: Public event RSVP route (lane B, B9); Event RSVP contact history (Q6 follow-up, grouped here)
Sensitive: yes (tenancy: a signed-out public write; children's data: the under-18 answer and ADR 0035). Full spec and full plan; second review when the PR opens.

## Problem

A visitor on a parish website cannot RSVP to an event. Laravel lets them (`POST /public/events/{id}/rsvp`, with no captcha and no throttle), and the website island `engagement.rsvp` (C5, lane C) waits for this route. Staff also cannot see a contact's RSVPs in their Activity Logs, which Laravel writes for every RSVP (Q6, agreed 2026-12-13).

## Scope

In:

- `POST /v1/public/events/rsvps` on the API hostname. It is signed out and protected by Turnstile, the community's website-address allow-list, a keyed-hash rate limit and the community-state checks of the forms public route. It reuses `apps/api/src/public-submit-kit.ts` and the forms public exports (limiter, origins). It does not import forms internals.
- Contact link or create with the forms contact rules, then the RSVP under the event lock with the capacity, limit and duplicate rules of `addRsvp`.
- The enquiry record: a hidden system form "Event RSVP" per community, created on first use. Its submissions show in Enquiries. It is left out of the Forms builder, never served publicly and refused by every staff write.
- `event_rsvps.source` (`staff` or `public`). A public RSVP has no adding user. The RSVP list shows a "Website" tag on public rows.
- The `event_rsvp` Activity Logs kind for staff and public RSVPs, added and removed, shown in Contact Details.
- The CORS preflight for the new path in `gate.ts`, the production route snapshot, and `architecture.md` (the public routes list).
- Zod request and response contracts in `packages/contracts` for the C5 island.

Out:

- The `engagement.rsvp` island and its manifest declaration: C5, lane C.
- Paid RSVP and `ticket_type`: the paid RSVP row (Giving is on `main` since #133; that row is after launch).
- A confirmation email to the visitor or a notice to staff. Laravel sends neither (checked at d4ddcf41). A3 adds announcements.
- A public cancel, update or "my RSVP" page. Laravel has none. The mobile RSVP is A10.
- Gateway CORS for parish origins, `TURNSTILE_SECRET` and `PUBLIC_RATE_LIMIT_KEY`: lane A items already raised in the Forms spec (Q2). Until they exist the route answers 503, as the forms route does (project owner, 2026-12-15).

**Exception to the AGENTS.md §3 split rule (chunk owner, Adnan, 2026-12-15; repeated in the PR body).** The chunk changes three modules (engagement, forms, people) plus `apps/api`. It stays one chunk because it is one vertical slice, and none of the parts is usable alone. A route without the enquiry or the activity line would ship Laravel parity in a later "parity" chunk, which §4 asks us to avoid. It has one migration wave. The modules are touched only through new public exports, which `apps/api` wires together.

## Behaviour

### Request

JSON body, snake_case as the forms route: `community` (id), `event` (id), `name` (1–255), `email` (required, as Laravel), `phone` (optional), `status` (required: `attending`, `maybe`, `pending` or `declined`; the island preselects `attending`), `under_18` (required boolean, ADR 0035 item 1), `turnstile_token`. No personal data in the path or query.

### Checks before anything is written (the forms route's order)

1. Not the API hostname, or a malformed `Origin` header → bare 404. Not `application/json` → 415. Unreadable JSON or a body that fails the schema → 400 `{ "error": "invalid", "fields": [names] }`, field names only, never values.
2. `checkConfig`: `PUBLIC_RATE_LIMIT_KEY` missing or short, or no `x-community-hub-client-ip` → 503 `unavailable`, before anything is counted.
3. Turnstile refused → the kit's `turnstile_failed` answer. Verifier unavailable → 503.
4. `resolvePublicTarget` with entitlement `module.engagement` (the kit takes one key). Its `find` callback checks `module.forms` with the same entitlement reader and returns not-found without it, so the answer is the uniform 404. `module.forms` is required because that is which is where the enquiry and the website addresses live (M9: no silent drop). Then the rate limiter (scope `engagement.rsvp`, 10 a minute per address and community, counted whenever a community was found, as forms) → 429.
5. Uniform 404 for an unknown community, a suspended community, a billing read-only community, a community without `module.engagement` or `module.forms`, an `Origin` header not in the community's website addresses, or an event that is not open for RSVP.

Open for RSVP (project owner, 2026-12-15) means: the event belongs to that organisation and community, `status = 'published'`, `publish_at` has passed, it has start and end dates and has not ended (`eventLifecycle` in `events.ts`, in the community's time zone, is not `completed`), and `require_rsvp` is true. A new per-id read applies this rule. The read in step 4 only routes the request: the write transaction re-reads the event by organisation, community and id `FOR UPDATE` and checks the rule again (a 404 if it no longer holds).

### The write (one transaction, the event row locked)

The `people.directory` entitlement is read before the transaction opens.

1. **Capacity and limit first** (project owner, 2026-12-15). If the requested status takes a seat (anything but `declined`) and the event is full, or the event has reached the 5,000-RSVP limit → 409 `{ "error": "event_full", "message": "Sorry, this event has reached full capacity." }` (Laravel's message), and nothing is written. This happens before the under-18 answer and the contact are looked at, so a new visitor, a repeat and a no-link visitor get the same answer. Fullness depends only on the event and the requested status, and the public projection already shows capacity. So a repeat RSVP on a full event gets 409, not the repeat 200. This differs from the staff route, which answers a duplicate before capacity (pin 48); the staff order is not changed.
   **Then the daily ceiling:** if the community's system form already has 1,000 submissions in the last 24 hours → 503 `unavailable` for every caller, with an ids-only log line `engagement.rsvp.ceiling_reached`. Every written public RSVP and every RSVP enquiry counts, so the answer does not depend on the contact. This bounds no-link and child enquiries, which take no seat, against a distributed client that the per-address limit cannot stop.
2. **Under 18 = yes:** the enquiry is saved as a child's submission (ADR 0035: its own key, `is_minor`, no contact indexes, no contact). There is no RSVP, no activity line and no person in any audit row. Staff with the right to read a child's submission add the RSVP by hand (an adult contact, as D4). The answer is the same 200.
3. **Under 18 = no.** Decide the contact with the forms rules (`decide` in `apps/api/src/forms-contact-port.ts`, exported from there and run inside this transaction with the existing people ports):
   - **Link** the visible adult matched by the email blind index. When a phone is also given, it must match no one or the same adult; a phone matching a different adult means no link. With an email given, a phone-only match is not linked.
   - **Create** an adult contact when nothing matches, the name splits into given and family names, and `people.directory` is entitled. Its source is `event_rsvp` (already in `PERSON_SOURCES`). The create is done as the system, inside a savepoint, as forms does.
   - **No link**: an ambiguous match, a hidden (deleted) contact, a one-word name with no existing match (core needs a family name; Laravel defaulted to "Unknown"), or no `people.directory`.
   - A minor is never looked up: minors' indexes are household-scoped and `findAdultByContact` searches adults only. A typed address that belongs to a child therefore creates an adult contact, exactly as the public forms route does. No minor is ever linked, created or shown (residual, see Risks).
4. **Linked or created, and the contact already has an RSVP for this event** → the same 200. The stored RSVP is not changed or duplicated, and no enquiry, activity line or audit row is written (project owner, 2026-12-15, option a). When A3 adds mail, a repeat no-op sends nothing; A3's spec must keep that.
5. **Linked or created, new:** in this order, the RSVP row (`source = 'public'`, `added_by_user_id` null), the enquiry, an `event_rsvp` activity line (`added`, `public`), and an ids-only audit row `engagement.event.rsvp_added` with `actorKind = 'system'`.
6. **No link (adult):** no RSVP. The enquiry is saved so staff can add the RSVP by hand. The answer is the same 200 (chunk owner, 2026-12-15). An ids-only audit row `engagement.event.rsvp_unlinked` (event id, submission id, no person) records it.
7. The unique key `(org_id, event_id, person_id)` cannot race under the event lock. It is kept as a backstop: a violation is answered as the duplicate case.
8. Failures: `invalid_answers` from the forms answer validation → 400 `{ "error": "invalid", "fields" }`. The request schema is at least as strict as the forms validators (email and phone formats, lengths), so this is a backstop. A `FormsError` `unavailable` or a key-service failure → 503 `unavailable`. Anything else → 500 with no body detail. Nothing is written, because everything is one transaction. No database text, message, hostname or stack reaches the response or the logs.

Success is 200 `{ "ok": true }`, the same body for a new RSVP, a repeat, a child's enquiry and a no-link enquiry. Every answer carries `publicCors` for an allowed origin.

### Staff screens

- **RSVP list (Events → RSVPs):** the row type gains `source`, and a public row shows a "Website" tag. There is no Added-by column today and none is added.
- **Enquiries:** "Event RSVP" submissions appear like any form's, and the total includes them. The Enquiries form filter lists "Event RSVP": `forms/list` gains an `include_system` option that only the Enquiries filter passes. Opening one shows name, email, phone, status, under-18 answer, and the event title and date as submitted (a snapshot, as Laravel stored them). A child's RSVP enquiry follows ADR 0035 (`community_admin`, per-field View).
- **Forms builder:** the system form is left out of the list, both status counts and every per-form submission count the builder shows. `forms/get` and every staff write (save draft, publish, activate, deactivate, archive, restore, duplicate, delete) answer `not_found` for it, as if it did not exist. It does not count towards the 200-form cap.
- **Contact Details → Activity Logs:** "RSVP added: <event title>" and "RSVP removed: <event title>", for staff and public RSVPs. The title is joined live in the route, as group names are, and a deleted event shows "an event". Staff `addRsvp` and `deleteRsvp` write the line too: `deleteRsvp` returns the person and source it removed.

### The system form

- One per community: `system_key = 'event_rsvp'`, slug `system-event-rsvp`, title "Event RSVP", `status = 'inactive'`, `created_by` null. The public reader `findActiveFormIn` adds `system_key is null`, so the system form is never served even if its status changed.
- Staff slugs may not start with `system-`. That covers both a typed slug and a slug generated from a title: `insertForm`'s candidate loop skips the prefix, so a staff form titled "System event RSVP" gets a different slug (pin: that form exists, and then the first RSVP succeeds). Forms reached `main` today and has no production data. The migration asserts that no form holds `system-event-rsvp`, and fails if one does.
- One published version, with a fixed definition (fields: name as a text field mapped to `full_name`, so one-word names pass validation and reach `decide`; email; phone; status; event id; event title; event date as a date field with `dateKind` other. Each field's classification is the same as the matching contact field's. The under-18 answer is the request's `under_18` flag, as on every form, not a field) and settings with no confirmation, no staff notice and no contact mapping (the RSVP route links the contact itself).
- Created on first use inside the write transaction: `insert … on conflict (org_id, community_id, system_key) do nothing returning id` against a plain (not partial) unique index; NULLs are distinct, so staff forms are unaffected. Its version is inserted in the same savepoint, only when the form insert returned a row. Then re-read. A first-use integration test covers it, and so does a race test with two first RSVPs. That settles a first-creation race.
- Its submissions are exempt from the per-form 10,000 cap (which would otherwise turn every public RSVP into a 503 for good). They are bounded by the community's daily ceiling (1,000 in 24 hours, above), the per-address rate limit and Turnstile. `insertIn` gains an option that skips the per-form cap; only the system-form path passes it.

## Data

Migration `0046` (one expand-only wave; renumbered if another lane takes 0046 first, per docs/work-split.md):

| Change                                                                                                                                          | Classification       | Notes                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------- |
| `app.event_rsvps.source text NOT NULL DEFAULT 'staff' CHECK (source IN ('staff','public'))`                                                     | internal             | Not personal data.                                                        |
| `app.event_rsvps.added_by_user_id` drops `NOT NULL`; `CHECK ((source = 'staff') = (added_by_user_id IS NOT NULL))`                              | internal (unchanged) | Widening. Existing rows are all `staff` with a user.                      |
| `app.forms.system_key text NULL CHECK (system_key IN ('event_rsvp'))`; plain unique index `(org_id, community_id, system_key)` (NULLs distinct) | internal             | Marks the hidden system form.                                             |
| `app.forms.created_by` drops `NOT NULL`; `CHECK ((system_key IS NULL) = (created_by IS NOT NULL))`                                              | internal (unchanged) | Widening.                                                                 |
| `app.person_activity` CHECK gains `event_rsvp` (added `NOT VALID`, then `VALIDATE`)                                                             | —                    | `detail` = `{ eventId, action: 'added' or 'removed', source }`, ids only. |

There is no new personal-data column. The enquiry answers use the existing `form_submissions` columns and their classifications. Also updated: the drizzle schema files for engagement, forms and people, `packages/db/drizzle.schema.ts`, the journal and the snapshot, `module.manifest.ts` dataClasses for every new column with the manifest test, the people CHECK mirror and its schema test. No encrypted field is filtered or sorted.

Recovery note (AGENTS.md §7): to roll back, deploy the previous build; the columns stay and are ignored. `NOT NULL` cannot be re-added to `added_by_user_id` or `created_by` while public RSVPs or system forms exist; that is a contract step in a later PR, after deleting or re-owning those rows.

Retention: a linked RSVP goes with the RSVP's delete, the event's delete or the contact's purge (unchanged; `app.purge_deleted_persons` already removes `event_rsvps`, `person_activity` and the person's `form_submissions`). An RSVP enquiry follows the forms retention of all submissions. A no-link or child enquiry has no person, so a contact purge never removes it: it waits for the 24-month forms retention job (ADR 0035 item 5). That job is not built yet, and this gap is the same for every public form submission.

## Rules touched

- Entitlements: `module.engagement` and `module.forms` for the route; `people.directory` to link or create a contact.
- Permissions: none new. RSVP enquiries are read under the existing Enquiries permission, and a child's under ADR 0035.
- Rate limit scope `engagement.rsvp` (10 a minute), Turnstile, origin allow-list `app.public_site_origins` (owned by forms, edited in Forms → Website addresses).
- Children (§1 rule 4, ADR 0035): the under-18 question is required; a child's RSVP is a sealed child's submission with no contact and no RSVP; no minor is linked, created or returned.
- Audit: ids only, system actor.
- Billing and surface: the route is registered with the same surface and billing settings as the forms public submit route. A billing read-only community gets the uniform 404.

## Contracts

- `POST /v1/public/events/rsvps`: request `publicEventRsvpRequest`; responses 200 `{ ok: true }`, 400 `{ error: "invalid", fields }`, 404 bare, 409 `{ error: "event_full", message }`, 429, 503 `{ error: "unavailable" }`, and the kit's Turnstile answer. All of them are in `packages/contracts`.
- `gate.ts`: the new path joins the preflight set (`PUBLIC_FORMS_PATHS`, renamed `PUBLIC_SUBMIT_PATHS`) with the same CORS headers. `apps/api/src/__snapshots__/production-routes.txt` and `architecture.md` gain the route.
- The engagement public export gains `readOpenEventIn` and `addPublicRsvpIn`. `addPublicRsvpIn` has its own order (capacity, then duplicate) and reuses the lock, count and insert helpers that staff `addRsvp` uses. Staff `addRsvp` keeps its order (duplicate, then capacity; pin 48 unchanged). `deleteRsvp` returns the person and source.
- `EventRsvpPeoplePort` gains `recordRsvpActivity(tx, { personId, eventId, action, source, actorUserId })`, called by staff `addRsvp`, `deleteRsvp` and `addPublicRsvpIn`. Its `apps/api` implementation calls `recordPersonActivity`.
- `decide` stays in `apps/api/src/forms-contact-port.ts` and is exported there for the RSVP route, which is also in `apps/api`. The forms module gains no people dependency.
- The forms public export gains `ensureSystemFormIn`, the system-form submission insert (cap-exempt), the daily-ceiling count, and the `include_system` option on the list.
- People: `PERSON_ACTIVITY_KINDS` gains `event_rsvp`, plus a `detailFor` case and the detail type; `packages/contracts/src/people.ts` gains it, and also `guardian_linked` and `guardian_unlinked`, which it lacks today, so the two lists match. `personActivityDetail` gains `eventId`, `action`, `source` and `eventTitle`. The admin `activityLabels` gains the two lines.
- No OpenAPI artefact exists in the repository, so none is regenerated. The Dockerfile needs no change: engagement, forms and people are already in its build filter.
- No event is published. No website collection changes.

## Risks

- **Tenancy (public write).** The community comes from the body. `resolvePublicTarget` checks it, and the write re-reads the event by organisation, community and id under the lock. Mitigation: two-organisation tests (org B's event id sent with org A's community → 404, nothing written in either), and a must-fail pin for each filter.
- **Directory oracle by answer.** A new RSVP, a repeat, a no-link visitor and a child get the same status and body, and a full event gets the same 409 for all of them. Mitigation: two tests assert this.
- **Directory oracle by timing (residual, named).** A new contact costs a key-service call and more rows than a repeat. Forms avoided this by deferring contact work until after the answer (Q5). Here the RSVP needs the contact and the capacity answer before it replies, so the work stays synchronous. Limits: Turnstile on every request, 10 a minute per address and community, and every probe leaves a trace staff can see (an RSVP on the probed contact, or an enquiry). No test proves timing. Chunk owner's call, recorded here.
- **Children.** A child says yes to under 18 → no contact, no RSVP, a sealed child's submission (must-fail test). A child who answers no is treated as an adult, as on every public form. A typed address that belongs to a child creates an adult contact, as forms does (residual, the same as forms).
- **Abuse.** Turnstile, the per-address rate limit, the origin allow-list, capacity and the 5,000 limit under the lock. No-link and child enquiries take no seat: they are bounded by the community's daily ceiling of 1,000. Above it, public RSVPs answer 503 until the 24-hour window moves on, so an attacker can block public RSVPs for a day but cannot grow storage without limit. Staff can still add RSVPs. The log line lets operations see it.
- **The activity line.** `detail` carries ids only. The title is read live, under the staff reader's permissions.
- **The system form being reached.** It is excluded from the public reader and refused by every staff write, with tests for activate and the public schema read.
- **Origins live in forms.** The route requires `module.forms`, so a community without Forms cannot take public RSVPs. Day one parishes have Forms. Noted for A10, which may move the origins table.

## Laravel parity

| Laravel                                                                                                     | Core                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /public/events/{id}/rsvp`, by id or slug                                                              | **Changed**: one path, ids in the body (no slug or personal data in the path).                                                                                              |
| No captcha, no throttle, CSRF-exempt                                                                        | **Fixed** (project owner, 2026-12-15): Turnstile, keyed-hash rate limit, origin allow-list.                                                                                 |
| Fields name, email (required), phone, `rsvp_status`                                                         | **Kept**, plus the required under-18 question (ADR 0035, every public form).                                                                                                |
| `ticket_type`; paid events refused                                                                          | **Deferred** to paid RSVP. Core has no paid events yet.                                                                                                                     |
| Published events only; no end-date or require-RSVP check                                                    | **Changed**: published, publish time reached, not ended, `require_rsvp` on. **Agreed by the project owner, 2026-12-15.**                                                    |
| Duplicate by exact email → 422 "already submitted"                                                          | **Changed**: one RSVP per contact; a repeat gets the normal success and changes nothing; capacity is checked first. **Agreed by the project owner, 2026-12-15 (option a).** |
| Capacity counts every status                                                                                | **Fixed** in B8: Declined takes no seat.                                                                                                                                    |
| Full → 422 "Sorry, this event has reached full capacity."                                                   | **Changed**: 409 with the same message (a conflict, not a validation error).                                                                                                |
| Find or create a contact by email or phone; fill missing fields on a match; one-word name becomes "Unknown" | **Changed** (chunk owner, 2026-12-15, the B9 forms rules): links a visible adult and never changes it; ambiguous, deleted or one-word with no match → enquiry only.         |
| New contact source "Event RSVP"                                                                             | **Kept** if core records a contact source (the plan checks).                                                                                                                |
| System form `system-event-rsvp` response, shown in Enquiries                                                | **Kept**: hidden system form "Event RSVP".                                                                                                                                  |
| Contact activity on RSVP create, update and cancel                                                          | **Kept** for add and remove. Core has no RSVP update.                                                                                                                       |
| Race on the unique index → 422 with the raw error                                                           | **Fixed**: answered as a duplicate, no database text.                                                                                                                       |
| Contact and enquiry failures logged and swallowed                                                           | **Changed**: one transaction; a failure writes nothing and answers 503 or 500.                                                                                              |
| Feature toggle off → 403                                                                                    | **Changed**: the uniform 404 (no state disclosed).                                                                                                                          |
| Unpublished or unknown event → redirect                                                                     | **Changed**: the uniform 404.                                                                                                                                               |

## Out-of-band

- §12, answered by the project owner, 2026-12-15: duplicate → option (a); Turnstile, rate limit and no raw database error on a race are fixes, not changes; fail closed (503) until `TURNSTILE_SECRET`, `PUBLIC_RATE_LIMIT_KEY` and gateway CORS exist; capacity before the duplicate no-op; no mail on a repeat no-op once A3 adds mail; live events only (published, publish time reached, not ended, `require_rsvp` on). No §12 question is open.
- Lane A items already open from the Forms spec: gateway CORS for parish origins (Q2), `TURNSTILE_SECRET`, `PUBLIC_RATE_LIMIT_KEY`. Nothing new.
- No legal sign-off, no new subprocessor (Turnstile is already named), no billed resource. Staging stays parked. Covered by the next milestone proof.
- The roadmap commit also removes "guest RSVPs" from the public RSVP row (D4), and fixes the paid RSVP row and the work-split wait table, which still say they wait for A11.
