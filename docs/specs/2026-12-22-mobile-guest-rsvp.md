# Spec: Guest RSVP in the app

Slug: mobile-guest-rsvp
Status: approved (2026-12-22, Abdus Salam)
Architecture refs: §1 rules 1, 4 and 5, §12.3, §13.6, D17; ADR 0035 (child form submissions), ADR 0039 (member sessions), ADR 0041 (community hostnames)
Roadmap row: A10d3d "Guest RSVP in the app" (lane A)

## Problem

A visitor who opens an event in the installed Parish Hub app and is not signed in cannot RSVP. The app shows "Login required" and sends nothing. On the parish website the same visitor can RSVP with a name and an email address. The project owner decided on 2026-12-19 that the next app release offers both: Log in, or RSVP with email.

The roadmap row assumed a native app cannot run Turnstile, so it asked for some other bot protection. Cloudflare supports Turnstile inside an in-app web view, and the installed app already ships `react-native-webview`. The project owner decided on 2026-12-22 to use Turnstile in the app.

## Scope

In:

- A guest RSVP route on community hosts, for the next app release. Its rules are the website RSVP's, with the community taken from the host.
- A small page on community hosts that shows the Turnstile check and hands the token to the app.
- A new RSVP source `app_guest`, shown to staff as an "App guest" tag.
- The Turnstile site key as a setting of the service.

Out:

- The app release itself. The changes it needs are listed under "For the next app release".
- Seeing a guest's RSVP later in the app. My RSVPs and `my-status` stay for signed-in members (A10d3a). A guest who wants to see or change their RSVP signs in.
- Changing an RSVP as a guest. A repeat from the same email answers as the website's does and changes nothing.
- RSVPs for family members, paid tickets, and email or push on RSVP (A3).
- Binding a Turnstile token to the page that issued it (checking the hostname Turnstile reports). One widget serves the websites and the app, and every token is single use. See Risks.

## Behaviour

### The check page

`GET /mobile-app/guest-check`, on community hosts only, at `/api/...` and `/api/v1/...`.

- The answer is a small HTML page with the Turnstile widget, in managed mode, using the service's site key. When the visitor passes, the page sends `{"type":"turnstile","token":"<token>"}` to the app with `window.ReactNativeWebView.postMessage`, and nothing else. When the widget errors or the token expires, it sends `{"type":"turnstile_error"}` or `{"type":"turnstile_expired"}`, and the app shows its own message.
- The page holds no personal data, no community data and no event data. Its URL carries no query. Before serving it, the route checks the community's listing through the app's shared public read (`servePublicRead`), which also applies the app's read limit (`mobile_home.read`, 120 a minute per address and community). It reads nothing else.
- Headers: `Content-Type: text/html; charset=utf-8`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and exactly this Content Security Policy, using Cloudflare's recommended nonce form with a fresh nonce on every request:

  `default-src 'none'; script-src 'nonce-<n>' 'strict-dynamic' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; style-src 'nonce-<n>'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`

  The page carries the nonce on the Turnstile script tag, its one inline script and its one style block. The widget itself runs in Cloudflare's own frame under Cloudflare's policy. Whether this policy lets the widget solve inside an iOS and an Android web view is proved on staging with the app (see Out-of-band); if it does not, the fix is a change to this policy in a follow-up, not a looser one in this chunk.

- Answers: see the table below.

### The guest RSVP

`POST /mobile-app/events/{id}/guest-rsvp`, on community hosts only, at `/api/...` and `/api/v1/...`. Body limit 8 KiB.

**Request.** JSON only: `name` (1 to 255 characters), `email` (required, the website's email rule), `phone` (optional, the website's phone rule), `status` (exactly one of the app's four labels `Attending`, `Maybe`, `Pending`, `Declined`, mapped as A10d3a maps them; nothing else is accepted), `under_18` (required boolean, never defaulted), `turnstile_token` (required, 1 to 2,048 characters). The event is the path's `{id}`; the community is the host. Nothing personal is in the path or the query. A bearer token, if sent, is ignored: this route never reads a session.

The website route's hostname, Origin and CORS checks are not used here: the app is not a browser page, and the community comes from the host.

**Order of checks.** Each step runs only if the one before passed:

1. The router's platform lookup of the host (every compat route does this first).
2. The body: media type, size, JSON, schema.
3. `checkConfig`: the rate-limit key and the client address.
4. Turnstile. Nothing about the community or the event is read before this passes.
5. The community's listing, through `servePublicRead` (suspended, or no `mobile.listing`), with the app's read limit.
6. The target, through `resolvePublicTarget` in write mode: `module.engagement`, `module.forms`, billing not read-only, and the event open for RSVP (the website rule: published, `publish_at` passed, not ended, `require_rsvp` true).
7. The limits, counted whenever step 6 found the community, whatever else was wrong: `engagement.rsvp` (10 a minute per address and community, shared with the website) and `engagement.app_guest_rsvp` (6 a minute per address and community).
8. The write, below.

**The write** is the website RSVP's write, in one transaction under the event row lock, with the source `app_guest`. The shared writer returns an outcome and each route turns it into its own answer:

- Room first (capacity and the 5,000 limit), before the contact or the under-18 answer is looked at → `full`.
- The community's daily ceiling, 1,000 RSVP enquiries in 24 hours shared with the website → `ceiling`. As on the website, this is checked before the contact, so a repeat at the ceiling also gets the 503.
- **Under 18 = yes:** the enquiry is saved as a child's submission (ADR 0035). No RSVP, no contact, no activity line, and no person in any audit row → `done`.
- **Under 18 = no:** the forms contact rules decide: link the visible adult matched by email, create an adult contact (source `event_rsvp`) when nothing matches, or no link. A new RSVP writes the RSVP row (`source = 'app_guest'`), the enquiry, an `event_rsvp` activity line (`added`, `app_guest`) and an ids-only audit row `engagement.event.rsvp_added` → `done`. A no-link adult writes the enquiry and `engagement.event.rsvp_unlinked` → `done`. A contact that already has an RSVP for the event changes nothing → `done`.

### Answers

Every answer carries `Cache-Control: no-store`. The legacy bodies are the compat router's own (`apps/api/src/compat/router.ts`).

| Case                                                                                                       | Check page                                                                             | Guest RSVP                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host names no community                                                                                    | 404 `{ "success": false, "message": "This parish is not available in the app." }`      | the same                                                                                                                                                                          |
| Community suspended or without `mobile.listing`                                                            | the same                                                                               | the same, at step 5                                                                                                                                                               |
| No site key set                                                                                            | 503 `{ "success": false, "message": "The service is unavailable. Please try again." }` | —                                                                                                                                                                                 |
| Body over 8 KiB                                                                                            | —                                                                                      | 400 with an empty body, the server's own answer before the route runs, as for every compat route                                                                                  |
| Not JSON, unreadable, or fails the schema                                                                  | —                                                                                      | 422 `{ "message": "Please check your answers.", "errors": { "<field>": ["Please check your answers."] } }`, naming each failed field (`errors` is `{}` when the body is not JSON) |
| No rate-limit key or client address (the route answers this itself, not with `checkConfig`'s website body) | 503, legacy unavailable body                                                           | 503, legacy unavailable body                                                                                                                                                      |
| Turnstile failed                                                                                           | —                                                                                      | 403 `{ "success": false, "message": "Please complete the check and try again." }`                                                                                                 |
| Turnstile could not run (no secret, Cloudflare unreachable)                                                | —                                                                                      | 503, legacy unavailable body                                                                                                                                                      |
| A limit reached                                                                                            | 429 `{ "success": false, "message": "Too many requests. Please try again shortly." }`  | the same                                                                                                                                                                          |
| Target wrong (no Engagement or Forms, billing read-only, event not open, unknown or another community's)   | —                                                                                      | 404 `{ "success": false, "message": "Event not found" }`, the same whatever is wrong                                                                                              |
| `full`                                                                                                     | —                                                                                      | 422 `{ "success": false, "message": "Sorry, this event has reached full capacity." }` (A10d3a's status and message)                                                               |
| `ceiling`, or any other failure                                                                            | 503, legacy unavailable body                                                           | 503, legacy unavailable body; nothing written                                                                                                                                     |
| `done`                                                                                                     | 200, the page                                                                          | 200 `{ "success": true, "message": "RSVP updated successfully" }` (A10d3a's and Laravel's success body)                                                                           |

The `done` body is byte-identical for a new RSVP, a repeat, a child's enquiry and a no-link enquiry, so the answer never says whether the email is known or whether the person is a child. No database text, value or stack reaches an answer or a log. The log line has the route pattern, the status and the request id.

The step-1 lookup runs before Turnstile, as on every compat route, so an unknown host answers differently from a known one. Community hostnames are public, so this reveals nothing.

### Staff screens

- **Events → RSVPs:** a row with source `app_guest` shows an "App guest" tag, next to the existing "Website" and "App" tags.
- **Contact Details → Activity Logs:** the existing "RSVP added" line, unchanged.
- **Enquiries:** the RSVP enquiry is the same "Event RSVP" submission the website writes.

## Data

Migration `0059_app_guest_rsvp_source`, expand only, renumbered if another lane takes 0059 first (docs/work-split.md):

| Change                                                                                                       | Classification | Notes              |
| ------------------------------------------------------------------------------------------------------------ | -------------- | ------------------ |
| `app.event_rsvps` check `event_rsvps_source` gains `app_guest`: `('staff', 'public', 'member', 'app_guest')` | internal       | Not personal data. |

`event_rsvps_source_actor` is unchanged: an `app_guest` row has no adding user, as a `public` row has none. The activity detail allow-list gains `app_guest` as a source value. No new personal-data column, no encrypted field, nothing filtered or sorted on an encrypted value.

Recovery note: the deployed service never writes `app_guest`, so the wider check changes nothing it does.

Rollback, in order, once a guest has RSVPed:

1. Turn the feature off without a deploy: unset `turnstile_site_key`. The page and the route answer 503 and no new `app_guest` row is written.
2. If code must be reverted, revert the route tasks only and keep the `app_guest` source support (the migration, the contract's `RSVP_SOURCES`, the activity allow-list and the staff tag), so the staff RSVP list and Activity Logs still read the rows already written.
3. Removing the source entirely means deleting those real RSVPs. That is a permanent deletion and needs the project owner's confirmation first. Only then re-add `event_rsvps_source` without `app_guest`.

The Turnstile site key is a public value, not a secret: a new optional setting `TURNSTILE_SITE_KEY`, passed to the service as a plain environment variable from a Terraform variable that defaults to null. Without it, the page and the route answer 503.

## Rules touched

- **Children (§1 rule 4):** a child's RSVP is an enquiry only, under that submission's own key (ADR 0035), with no contact, RSVP or activity line. The answer is the same as for an adult. A typed address that happens to be a child's is never matched (minors' indexes are household-scoped), so with `under_18` false it creates an adult contact from what the visitor typed. This is the website RSVP's and every public form's existing behaviour, kept unchanged here; the chunk owner accepts it on approval. Changing it would change the website too and is a separate chunk.
- **No personal data in URLs, logs or analytics (§1 rules 5 and 6):** the page has no query and no data; the route logs the pattern, status and request id. Turnstile is already the website's bot check and is not analytics.
- **Residency (§1 rule 1):** the Turnstile check sends the secret and the token only, from the Sydney service, as it does for the website.
- **Tenancy:** the community comes from the host only (ADR 0041); the event is read and written in that community's scoped transaction.
- **Entitlements:** `mobile.listing` (step 5, through `servePublicRead`), `module.engagement` and `module.forms` in write mode, so billing read-only refuses the write (step 6); `people.directory` decides whether a contact can be created, as on the website.
- **Abuse:** Turnstile, 10 and 6 a minute per address and community, and the 1,000-a-day ceiling per community.
- **Retention:** unchanged. A linked RSVP goes with the contact; a child or no-link enquiry waits for the forms retention job, as on the website.

## Contracts

- **Compat routes,** community hosts only, `compat: true`, at `/api/...` and `/api/v1/...`: `GET /mobile-app/guest-check` and `POST /mobile-app/events/{id}/guest-rsvp`. Gate snapshot: four new production routes.
- **`RSVP_SOURCES`:** `["staff", "public", "member", "app_guest"]`.
- **The website RSVP's write** is moved into one shared function that both routes call, with the source as a parameter. The website route's behaviour does not change; its tests stay as they are.
- **Settings:** `TURNSTILE_SITE_KEY` in `apps/api/src/env.ts`; a Terraform variable `turnstile_site_key` (default null) passed as a plain container environment variable.
- **No new event, permission or manifest key.** The limit `engagement.app_guest_rsvp` is declared next to `engagement.rsvp`.

## Risks

- **A child becomes a contact or is shown.** Mitigation: the website's write, unchanged; a must-fail test sends `under_18: true` and checks there is no RSVP, contact, activity line or person in any audit row, and that the answer equals an adult's.
- **The answer says whether an email is known.** Mitigation: one success body for every outcome; a test compares the bodies of a new contact, a linked contact, a repeat, a child and a no-link enquiry.
- **Bots create contacts with other people's addresses.** Mitigation: Turnstile, the two per-address limits and the daily ceiling. Residual, as on the website: someone who solves the check can RSVP under an address that is not theirs; the parish sees the enquiry.
- **A token solved on a parish website is used here.** One widget serves both, and a token is single use and short-lived, so this gains nothing a bot does not already have. Checking the hostname Turnstile reports is left out (see Scope).
- **The page becomes a way to run other code in the app.** Mitigation: the strict Content Security Policy, no query, nothing from the request in the page, `frame-ancestors 'none'`. A test pins the headers and that the page is the same for every request.
- **Another community's event.** Mitigation: the community from the host, the event read in its scope; a test RSVPs to another community's event id and gets the 404.
- **Capacity races between app guests, members, the website and staff.** Mitigation: the same event row lock; the existing race tests cover the shared write.

## Laravel parity

None to keep. Laravel's `POST /mobile-app/events/{id}/rsvp` needs a signed-in user (`auth:sanctum`), and the installed app shows "Login required" to a guest. A guest RSVP in the app is new, decided by the project owner on 2026-12-19.

## For the next app release

- On an event a guest sees two choices: Log in, or RSVP with email.
- RSVP with email asks for name, email, an optional phone, the status and "Is this about someone under 18?" with no answer chosen in advance. It then opens the check page in a web view on the community's own host, takes the token from the page's message, and sends the RSVP with it.
- The web view keeps its default user agent, cookies and storage, as Cloudflare's mobile guidance asks.
- The app shows the server's message on every refusal, and asks for a new check after a 403 or an expired token.

## Cost

None. Turnstile is free and already used by the website. No new AWS resource, vendor or billed service.

## Out-of-band

- **Turnstile set-up (project owner, before the route is used):** `turnstile_site_key` stays unset in every environment until the milestone proof has shown the widget solves in an iOS and an Android web view; until then the page and the route answer 503. Then: add the community-host zone to the Turnstile widget's hostnames (a hostname covers its subdomains), and set the site key in each environment's variables. The secret is the website's existing `TURNSTILE_SECRET`, still to be created.
- **Staging:** covered by the next milestone proof, with Cloudflare's published Turnstile test keys on staging only. The proof also opens the check page in an iOS and an Android web view (the app's development build or a small test harness) and shows the widget solves under the page's policy.
- **Architecture:** §13.3 and §13.6 gain one line each: the guest RSVP route on community hosts, and the API serving one HTML page there (the Turnstile check page, no data, strict policy). This changes no recorded decision and is reversible by unsetting the site key, so it gets no ADR. The roadmap and work-split rows for A10d3d, which say "its own bot protection in place of Turnstile", are updated to the 2026-12-22 decision.
- No legal sign-off and no new subprocessor.
