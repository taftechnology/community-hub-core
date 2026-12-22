# Plan: Guest RSVP in the app

Spec: docs/specs/2026-12-22-mobile-guest-rsvp.md
Status: approved (2026-12-22, Abdus Salam)
Branch: feat/2026-12-22-mobile-guest-rsvp

Sensitive chunk (children's data, a public write): full plan, independent check at each gate, and a second fresh review when the pull request opens (AGENTS §2).

Migration wave: one expand-only migration, `0059_app_guest_rsvp_source`. Adnan's `0057_form_submission_files` is still unmerged; whichever lands second renumbers (docs/work-split.md).

## Task 1: the `app_guest` source

**Files:** `packages/db/drizzle/0059_app_guest_rsvp_source.sql` and its journal and snapshot; the Drizzle schema for `event_rsvps`; `packages/contracts/src/events.ts` (`RSVP_SOURCES`); `modules/features/engagement/infrastructure/events.ts` (the source type `addPublicRsvpIn` takes); `modules/core/people/infrastructure/activity.ts` and `modules/core/people/domain/person.ts` (the `event_rsvp` detail allow-list); `apps/admin/src/event-rsvps.tsx` (the "App guest" tag); their tests.

**Tests first:**

- DB integration: an `event_rsvps` row with `source = 'app_guest'` and no adding user is accepted; `'guest'` and `'app'` are refused by `event_rsvps_source`; an `app_guest` row with an adding user is refused by `event_rsvps_source_actor` (unchanged rule).
- Activity: `{ eventId, action: "added", source: "app_guest" }` passes the allow-list; `source: "app"` does not.
- Contracts: `RSVP_SOURCES` is `["staff", "public", "member", "app_guest"]`; the staff RSVP list response accepts `app_guest`.
- Admin: an `app_guest` row shows an "App guest" tag with real text; `public` and `member` rows keep "Website" and "App"; a `staff` row has no tag.

**Must not break:** `event_rsvps_source_actor`; the existing tags; the recovery note in the migration says how to undo it (delete `app_guest` rows, re-add the check without it).

## Task 2: one RSVP write for the website and the app

**Files:** `apps/api/src/events-public-routes.ts` (move `write` into an exported `createPublicRsvpWriter(deps)`); `apps/api/src/events-public-routes.integration.test.ts`.

The writer takes a narrowed input, not the website body: `{ scope, eventId, name, email, phone?, status, under18, source: "public" | "app_guest", at, directory }`. It returns an outcome, `{ kind: "done" } | { kind: "full" } | { kind: "ceiling" } | { kind: "not_found" }`, and never builds an HTTP answer. The website route maps the outcomes to its existing answers (409 `event_full`, 503, 404, 200 `{ ok: true }`) and stays byte-for-byte the same. Task 5 maps them to the app's answers.

**Tests first:**

- Every existing website RSVP test passes unchanged.
- New: the writer with `source: "app_guest"` writes the RSVP row with that source, an activity line with `source: "app_guest"`, the same enquiry on the same hidden system form, and the same ids-only audit row as the website write, and returns `done`.
- New: the writer returns `full` with nothing written when the event is full, and `ceiling` when 999 website enquiries plus one app guest enquiry have reached the daily ceiling (the ceiling is shared).
- New: for `under18: true` it returns `done` and writes only the child's enquiry.

**Must not break:** the website route's order, answers and CORS; the event row lock; the child's path (ADR 0035). The moved body changes only where it reads the input and where it returns the outcome.

## Task 3: the Turnstile site key setting

**Files:** `apps/api/src/env.ts` and its test; `infra/modules/aws-ingress/variables.tf`, `main.tf`, `tests/ingress.tftest.hcl`; `infra/regions/au/variables.tf`, `main.tf`. No var file sets it in this chunk, so staging and production stay as they are.

**Tests first:**

- `env.ts`: `TURNSTILE_SITE_KEY` is read when set, left undefined when unset or empty, and refused at start-up when it has characters other than letters, digits, `_` and `-`, or is longer than 64.
- Terraform (`ingress.tftest.hcl`, the three runs below were probed in a scratch copy before this plan was sent: all pass, with the 34 existing runs):
  - `turnstile_site_key_into_task`: with `turnstile_site_key = "1x00000000000000000000AA"`, `output.service_environment["TURNSTILE_SITE_KEY"]` equals it.
  - `turnstile_site_key_unset_absent`: with no value, `TURNSTILE_SITE_KEY` is not in `keys(output.service_environment)`.
  - `turnstile_site_key_bad_fails`: `"bad key<script>"` fails `var.turnstile_site_key`'s validation (`expect_failures`).
- The environment-list contract run (`ingress.tftest.hcl` near line 680) passes unchanged, because a null key adds nothing.

**Must not break:** the key is a plain environment variable, never a secret ARN; the secret stays `TURNSTILE_SECRET`; parked staging (no tfvars change).

## Task 4: the check page

**Files:** `apps/api/src/compat/guest-rsvp-routes.ts` (new, the page spec); `apps/api/src/compat/guest-check-page.ts` (new, the HTML, built from fixed text, the site key and the nonce only); `apps/api/src/compat/guest-rsvp-routes.integration.test.ts` (new).

**Tests first:**

- `GET /api/mobile-app/guest-check` and `/api/v1/mobile-app/guest-check` on a community host answer 200 `text/html; charset=utf-8` with the site key, the Turnstile script from `https://challenges.cloudflare.com`, and a `postMessage` of `{"type":"turnstile","token":...}`, `turnstile_error` and `turnstile_expired`.
- Headers: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and the spec's Content Security Policy string exactly, with the nonce substituted. The nonce is at least 128 random bits, fresh on each request, and appears on the Turnstile script tag, the one inline script and the one style block and nowhere else.
- A query string, a cookie or any header value never appears in the page (send a canary in each and search the body).
- The listing check goes through `servePublicRead`: the 121st page load in a minute from one address and community is 429; a suspended community, or one without `mobile.listing`, gets the not-available answer; no site key gives the legacy 503; an unknown host gets the not-available answer.

**Must not break:** the page reads nothing but the community's listing; it is the same for every request apart from the nonce.

## Task 5: the guest RSVP route

**Files:** `apps/api/src/compat/guest-rsvp-routes.ts` (the RSVP spec, `bodyMaxBytes` 8 KiB); `packages/contracts/src/events-public.ts` (an `appGuestRsvpRequest` schema: name, email and phone with the website's rules, the four title-case statuses only, `under_18` required, `turnstile_token` 1 to 2,048 characters, no `community` or `event`); `apps/api/src/compat/guest-rsvp-routes.integration.test.ts`; the contracts test.

The route follows the spec's order of checks and answer table exactly. It does not use the website's hostname, Origin or CORS checks. A missing rate-limit key or client address answers `serviceUnavailable()` (the legacy body), not `checkConfig`'s website body; Turnstile unavailable also answers the legacy body.

**Tests first (integration, real database):**

- Every row of the spec's answer table, with the exact status and body, including a 9 KiB body (413, empty, from the server) and an 8 KiB body that fails the schema (422).
- Order: a body that fails the schema is 422 before Turnstile is called; `Going`, `Not Going` and `attending` are 422 on `status`; with no rate-limit key or no client address, 503 before Turnstile or a limiter is called; a failed Turnstile is 403 and neither `servePublicRead` nor the target read ran (spies); Turnstile unavailable is 503.
- Target: an event that is a draft, not yet published, ended, without `require_rsvp`, deleted, of another community, or unknown, and a community without `module.forms` or in billing read-only, each answers the same 404 body; a suspended community or one without `mobile.listing` answers not-available.
- Limits: the 11th website-or-app RSVP in a minute from one address and community is 429 (shared `engagement.rsvp`); the 7th app guest RSVP is 429 (`engagement.app_guest_rsvp`); a refused target still counts.
- Write: a new adult with an unknown email creates a contact (source `event_rsvp`), an `app_guest` RSVP, the enquiry, an activity line and an ids-only audit row; a known visible adult is linked and gets no new contact; a repeat changes nothing; full → 422 with the capacity message and nothing written; the ceiling → 503, also for a repeat.
- **Child (must fail if broken):** `under_18: true` writes only the child's sealed enquiry: no RSVP row, no person, no activity line, and no audit row naming a person; the answer body equals an adult's.
- **One body:** the success bodies of a new contact, a linked contact, a repeat, a child and a no-link enquiry are byte-identical.
- **Logs:** the request log line holds the route pattern, status and request id only; a canary name, email and phone never appear in any log line or response.
- A bearer token for a signed-in member is ignored: the RSVP is still `app_guest` and is matched by email, not by the token's person.

**Must not break:** no personal data in the path or query; the community only from the host.

**Security pins** (the implementer makes each change once, sees the named test fail, restores the source, and reports; the weakened tree is never committed):

| Setting                                       | Test that pins it                    | Change that must make it fail                                    |
| --------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------- |
| Turnstile before the listing and target reads | "failed Turnstile reads nothing"     | Move the target read above the Turnstile check                   |
| A child gets an enquiry only                  | "child: no RSVP, person or activity" | Pass `under_18: false` to the writer whatever the body says      |
| One success body                              | "success bodies are byte-identical"  | Answer `{ success: true, message: "RSVP updated" }` for a repeat |
| Community from the host only                  | "another community's event is 404"   | Read the event without the host community's scope                |
| The app limit                                 | "7th app guest RSVP is 429"          | Skip the `engagement.app_guest_rsvp` hit                         |
| The page's CSP                                | "CSP header is exact"                | Drop `frame-ancestors 'none'`                                    |
| Billing read-only refuses the write           | "billing read-only is 404"           | Resolve the target in read mode                                  |

## Task 6: wire the routes in

**Files:** `apps/api/src/index.ts` (add `compatGuestRsvpRoutes` next to `compatRsvpRoutes`, with the Turnstile verifier, the writer from task 2 and the site key); `apps/api/src/__snapshots__/production-routes.txt` (four new routes); `apps/api/src/index.test.ts`.

**Tests first:** the production route snapshot lists `GET /api/mobile-app/guest-check`, `GET /api/v1/mobile-app/guest-check`, `POST /api/mobile-app/events/{id}/guest-rsvp` and `POST /api/v1/mobile-app/events/{id}/guest-rsvp`, each `tenant`, `compat`, `billing: exempt`; the gate refuses them on the API, auth, webhooks and ops hostnames.

**Must not break:** the gate's parameter rule for `{id}`; every other route in the snapshot.

## Task 7: documents and the catalogue

**Files:** `architecture.md` §13.3 (one line: guest RSVPs on community hosts, Turnstile in a web view, source `app_guest`, spec link), §13.6 (one line: the API serves one HTML page on community hosts, the check page, no data, strict policy) and §12.1 if the RSVP source list is named there; `docs/runbooks/turnstile-setup.md` (new or extended: add the community-host zone to the widget's hostnames, set `turnstile_site_key` per environment, Cloudflare's published test keys on staging only); `docs/roadmap.md` (A10d3d done, snapshot); `docs/work-split.md` (A10d3d done, and its text changed from "its own bot protection in place of Turnstile" to Turnstile in a web view, decided 2026-12-22).

**Tests:** `pnpm gate`; the traceability check finds this spec and plan.

## Rollback

In this order, once a guest has RSVPed (the spec's Data section):

1. Unset `turnstile_site_key`: the page and the route answer 503 and no new `app_guest` row is written. No code deploy.
2. If code must go, revert tasks 4 to 6 only. Keep task 1 (the source in the database check, the contract, the activity allow-list and the staff tag), so the rows already written still read in the staff RSVP list and Activity Logs. Task 2 can stay: the website behaves the same with it.
3. Removing `app_guest` entirely deletes real RSVPs. That needs the project owner's confirmation first, then the migration's recovery note.

## Staging

Covered by the next milestone proof (A10d3a, A10d3b, A10d3c and this chunk), with Cloudflare's Turnstile test keys on staging only. The proof opens the check page in an iOS and an Android web view and shows the widget solves under the page's policy.
