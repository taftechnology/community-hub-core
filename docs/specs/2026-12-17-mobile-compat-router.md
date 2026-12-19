# Spec: Mobile compatibility router and App Store review account (A10d2)

Slug: mobile-compat-router
Status: approved (2026-12-18, Abdus Salam)
Architecture refs: §11.1 (identity, review accounts), §12.1 (classification), §12.3 (minors), §13.3 (the member flow), §13.6 (compatibility), §15 (public content), §17 (API), §19.2 (audit); ADR 0009 (personal data on AWS), ADR 0026 (definer functions), ADR 0035 (child form submissions), ADR 0038 (App Registry), ADR 0039 (member sessions), ADR 0040 (member self-deletion); owner decisions 2026-12-15 (keep the Expo app) and 2026-12-17 (A10d split; register stays adult-only)

## Problem

The installed Parish Hub app (`parish-hub-au`, v1.2.1) cannot talk to core.

- It calls each parish at `https://{slug}.communityhub.one/api/...`. It takes that address from the `site_url` in the directory, which core already returns (A10b).
- The paths have no version prefix, and the community is never in the request: each Laravel install serves one parish, picked by hostname.
- Core serves only its four regional hostnames, wants the community's id in the body or query, and answers in its own shapes.

So a parish cannot move to core without breaking the app, and the app cannot be resubmitted to the stores against core without a review account.

## Scope

In:

- **Community hostnames.**
  - `{slug}.<zone>` for every community, through one wildcard custom domain on the existing regional API Gateway, a wildcard and apex certificate, and Route 53 records. `<zone>` is `communityhub.one` in production and `communityhub-staging.net` in staging.
  - The apex `<zone>`, which serves only the directory path the installed app calls (`/api/v1/communities`).
- **A compatibility router:** the legacy paths below, on a community hostname only. Each one resolves the slug to the community and maps onto core's existing routes and readers, answering in Laravel's shapes.
- **The App Store review account:** server-side, for one mobile app and one demo community, set by a one-off, audited. A sign-in with its address uses a fixed code and sends no email.

Out:

- **Moving a live parish's DNS to core.** Every parish keeps its explicit Laravel record until its own cutover. Cutover is an owner production step with its own runbook. It waits for:
  - A10d3, for RSVPs and the member features;
  - A3, for push;
  - giving from the app (`campaigns`, `donation`), which has no chunk yet. The plan adds it as a lane A row (Abdus).
- **A10d3:** RSVPs, My RSVPs, `my-status`, family members, donation history, certificate requests, ticket purchase.
- **A3:** push registration (`notification-choice`) and the notifications inbox.
- **Giving from the app** (`campaigns`, `donation`).
- **Articles (Blog).** There is no Blog module until C3.
- **Changes to the app.** The app is unchanged. A later build may move to core's `/v1` routes.

## Behaviour

### Hostnames and the gate

- A **community host** is exactly one DNS label in front of the zone (`{label}.<zone>`). The label is a valid community slug and not a reserved word. Multi-label names such as `au.api.<zone>` are never community hosts.
- The **directory host** is the apex `<zone>`.
- The gate gets a new environment value, `COMMUNITY_HOST_ZONE`.
  - A community host serves only the compatibility paths below, and a directory host serves only `GET /api/v1/communities`.
  - Any other path on those hosts answers a bare 404.
  - The compatibility paths answer a bare 404 on the four regional hostnames.
- The router finds the community by slug through the tenancy reader. It then hands the community id to the mapped handler, which runs its own target checks exactly as the `/v1` route does: entitlement, suspension and billing mode. The router never runs those checks a second time.
- Every refusal about the community answers the same `404 {success:false, message:"This parish is not available in the app."}`, so the answer does not reveal which case it was. The cases are:
  - an unknown, empty or reserved slug;
  - a suspended community;
  - a community without the route's entitlement.

  On the delete call the app then offers its emailed request. That is the right fallback for a community core does not serve. A path the router does not serve gets the gate's bare 404.

- Three legacy paths carry a value in the path: `custom-card/{id}`, `form/{id}` and `forms/{slug}/submit`.
  - The gate matches single-segment parameters on `compat` routes only, and no other route may have one.
  - The value is a card key or a form slug, never personal data.
  - The form submit route gets the forms body limit (65,536 bytes) on a community host, as the web submit has on the API hostname.
- Both versions of each path are served: `/api/<path>` and `/api/v1/<path>`. Laravel serves both, and the app uses the unversioned one.
- **Rate limits:** each mapped call keeps the limit of the route it maps onto, keyed by the client address and the community. The new reads use `mobile_home.read`, 120 a minute.
- **Logs:** the request line logs the route pattern, never the path with the slug. The slug is not personal data, but the rule is kept simple: no host, path value or body in logs.

### The legacy paths

Every answer is `no-store` except the public reads, which keep A10c's `public, max-age=60`.

| Legacy call                                                              | Core                                           | Answer the app reads                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/mobile/auth/send-otp` `{email}`                               | A10d1 start                                    | `200 {success:true, message:"If that email is registered, a verification code has been sent."}` for every address, as Laravel. A bad body is `422 {success:false, message}`.                                                                                                                                                                                                                                                                      |
| `POST /api/mobile/auth/verify-otp` `{email, code}`                       | A10d1 verify                                   | `200 {success:true, message:"Login successful", token, user:{id, name, email, avatar:null}}`. A wrong, used or locked-out code is `422 {success:false, message:"Invalid or expired verification code."}`. A10d1 does not say which, so a lockout has no message of its own. A block is `403 {success:false, message:"This account has been deactivated."}`. `user.id` is core's UUID string; the app stores it and shows only the name and email. |
| `POST /api/mobile-app/register` `{name, email, phone?, community_slug?}` | A10d1 register                                 | `200 {status:"success", message:"Registration successful."}`. The router checks Laravel's body itself. A missing name, a missing or bad email, or a name over 120 characters (core's limit) is `422 {message, errors}`. `community_slug` is dropped before the call, because the host decides the community. A phone over 30 characters is dropped too, so the contact is still made, without the phone.                                          |
| `DELETE /api/mobile/account`, bearer, no body                            | A10d1 delete, with the community from the host | `200 {success:true, message:"Your account has been deleted."}`. A missing, expired or wrong-community token is `401 {success:false, message:"Session expired."}`. Staff get `403 {success:false, message:<Laravel's staff text>}`. A sole guardian gets `409 {success:false, message:"You are the only guardian of a child in this parish. Please contact the parish office to delete your account."}`.                                           |
| `GET /api/community/info`                                                | Community facts                                | `200 {success:true, name, full_name, address, website}`, from the community's own published facts (A10a).                                                                                                                                                                                                                                                                                                                                         |
| `GET /api/mobile-app/settings`                                           | A10c app home                                  | `200 {success:true, data:{...}}` in Laravel's shape (see "Mapping the home").                                                                                                                                                                                                                                                                                                                                                                     |
| `GET /api/mobile-app/custom-card/{id}`                                   | A10c screen                                    | `200 {success:true, data:{cards, form_id, emergency_ext}}`. An unknown screen is `404 {success:false, message:"Card not found"}`.                                                                                                                                                                                                                                                                                                                 |
| `GET /api/mobile-app/form/{id}`                                          | Forms public schema                            | `200 {success:true, data:{id, title, slug, description, fields}}`. An unknown or unpublished form is `404 {success:false, message:"Form not found"}`.                                                                                                                                                                                                                                                                                             |
| `POST /api/forms/{slug}/submit`                                          | Forms submission                               | `200 {success:true}` (see "Form submissions from the app").                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /api/mobile-app/events`                                             | Public events projection                       | `200 {success:true, data:[...]}`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET /api/mobile-app/bulletins`                                          | Public bulletins projection                    | `200 {success:true, data:[...]}`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET /api/mobile-app/notices`                                            | Public notices projection                      | `200 {success:true, data:[...]}`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET /api/mobile-app/mass-timings`                                       | Public Mass Times projection                   | `200 {success:true, data:"<html>"}`, one string, as Laravel                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /api/mobile-app/articles`                                           | none yet                                       | `200 {success:true, data:[]}` until Blog (C3)                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GET /api/mobile-app/notifications`                                      | none yet                                       | `200 {success:true, data:[]}` until A3                                                                                                                                                                                                                                                                                                                                                                                                            |

- **Sign-in by host.** The router calls A10d1's handlers with the community id from the host, so A10d1's rules hold unchanged. That covers eligibility, limits, lockout, the deferred work, the block after a correct code, self-enrolment, the re-check, and delete's refusals. A member token is bound to its community: one made on `stmary.<zone>` is refused for delete on `stjohn.<zone>`.
- **Bodies.** The router parses the legacy body itself: JSON, or none for delete. It then calls the extracted handler with typed input. It never goes through the `/v1` route's JSON, 415 and 400 steps, so every refusal has a Laravel body.
- **Errors.** Core's `{error:code}` becomes `{success:false, message}`, with Laravel's words where Laravel had them. A 429 is `{success:false, message:"Too many requests. Please try again shortly."}`. A 503 is `{success:false, message:"The service is unavailable. Please try again."}`.

### Mapping the home

`settings.data` is built from A10c's public home:

- `logo` comes from `logoUrl`.
- `welcome_title`, `welcome_description`, `show_welcome` and `show_welcome_tag` come from `welcome`.
- `welcome_image` is `welcome.pictureUrl` when the style is a picture, else null.
- `navigation[]` maps `{key→id, label, icon, action, enabled}`.
- `cards[]` maps `{key→id, title, subtitle, icon, type, link, enabled, is_custom}`.
  - `type` is the tile kind, and a built-in tile's type is `"cards"`. The app routes built-in tiles by id.
  - `is_custom` is true for a tile that is not built in.
  - `content` is `null`, because the app opens a tile's screen by its own call.
- Defaults come from A10c, as Laravel's did:
  - an empty saved navigation becomes A10c's default navigation;
  - the default tiles include `contact_info`;
  - the `contact_info` screen already carries the community's contact details.
- `posts[]` maps `{id, title, text, image←pictureUrl, timestamp←createdAt}`.
- `push_notifications` is `false` until A3.

`custom-card` maps A10c's screen:

- `cards` comes from `items`: `{id, title, subtitle, icon, value, subtext, description←descriptionHtml}`.
- `form_id` is the screen's form slug. The app passes `form_id` back to the form call, so the form call accepts a slug.
- `emergency_ext` comes from `emergencyPhone`.

### The public reads

- Each read uses the module's existing public projection, an allow-list of `public`-class columns (§15.5). It lists only published, current items, exactly what the website collection would publish.
- No person record, RSVP or guardian link is ever read. For each read, a must-fail fixture holds a minor's contact and RSVP, and the test shows neither appears.
- The reads add no public surface beyond the website collections: the same projections, the same published items. Nothing from a person record, a household or an RSVP is read.
- **Fields mapped:**
  - **events:** `{id, title, date, time, location, description, badge, image, require_rsvp, is_free, external_ticketing_url, price, startDate, endDate}`, from the event projection. A field the projection lacks is null. `require_rsvp` is true when the event takes public RSVPs. `price` is in dollars as Laravel shows it, from integer cents.
  - **bulletins:** `{id, title, date, description, pages, badge, pdf_url}`. `pdf_url` is the published file's public URL.
  - **notices:** `{id, title, description, category, date, is_pinned, link}`.
  - **mass-timings:** the stored, sanitised Mass Times HTML.
- Each read is limited to what the app showed in Laravel: upcoming events, the 20 latest bulletins, and current notices with pinned ones first. The plan fixes the exact orders from Laravel's controller.

### Form submissions from the app

- The app sends `{data:{field_<key>: value}}` as JSON, or the same fields flat as multipart.
- The router reads the form's current published version itself. It maps the app's answer keys to core's answers:
  - `field_<key>` → the answer for `<key>`;
  - `field_<key>_first` and `field_<key>_last` → one name answer, `{first, last}`;
  - `field_<key>[]`, or a JSON array → a checkbox answer's list of options;
  - `field_<key>[i][<col>]`, or a JSON array of objects → a repeater's rows, keyed by column key;
  - `1`/`0` and `true`/`false` → a consent or single-checkbox boolean.

  The plan tests each core field type through this mapping.

- It submits through the same post-Turnstile path the web submit uses: one shared function, not a copy. It passes:
  - `under_18` from the app's own box. The form schema the router sends ends with the web form's under-18 question as one extra `consent` field. The installed app already renders that field type as an unticked checkbox. Its key is one no core field can take, and it is not required. A ticked box makes `under_18` true; anything else is false, as an unticked box on the web form is. `under_18` is never read from anywhere else in the body. A date of birth under 18 in the answers still makes it a child submission (ADR 0035), exactly as on the web: it is sealed under its own key, read only by a Community Admin, creates no contact and sends no confirmation. (Amended 2026-12-19 after the second review: the app now asks the same question the web form asks.)
  - no Turnstile token. A native app cannot solve one, so the call is held to the forms submission rate limit, per client address and community, plus a stricter app limit of 6 a minute.
- The submit uses the forms submission's own target rule: `module.forms`, in write mode. The reads use `mobile.listing`, in read mode.
- **Answers:**
  - A form with a file field cannot exist in core, so multipart is accepted only for plain fields. A file part is `422 {success:false, message:"Files can't be sent from the app. Please use the parish website."}`.
  - Invalid answers are `422 {success:false, message:"Please check your answers."}`.
  - An unknown, unpublished or closed form is `404 {success:false, message:"Form not found"}`.
- A form that changes between the router's read and the submit (core's `409 form_changed`) gets `422 {success:false, message:"This form has changed. Please open it again."}`.

### The App Store review account

- One row per mobile app in `identity.review_accounts`: the app's registry key, the demo community's id, the address index, the code hash and `enabled`. The router serves one app, so it uses the fixed key `parish-hub-au`.
- **Bound to the demo community.** The one-off takes the community's id and its slug. It refuses unless both name the same community, so a mistyped id cannot point the review account at a real parish. The runbook names the demo community the owner creates for this purpose, which holds synthetic data only.
- The address and the code never sit in the repo, an environment file or a log. The one-off `review-account.ts` takes them from its task environment, stores only the index and an HMAC of the code, and prints fixed words only.
- **Start** for the review address in that community, while enabled:
  - the router checks that a visible adult contact with that address exists in the demo community, and recreates one named "App Reviewer" when it does not, so a deleted review account comes back;
  - it stores a challenge with the fixed code's hash and sends no email.
  - The answer is the same 200 as any address.
- **Verify** is A10d1's, unchanged. The normal tries, limits and lockout apply.
- **Delete** works for the review account as for anyone, but sends no confirmation email.
- The review address works only on the demo community's host. Anywhere else it is an ordinary address.
- **Audit:** each review sign-in start writes `identity.review_account.used` with ids only. The one-off writes `identity.review_account.set` or `identity.review_account.disabled`.

## Data

- **New table `identity.review_accounts`** (identity schema, no `org_id`, region-scoped like every identity table):
  - `app_key text` (internal, primary key; the registry key such as `parish-hub-au`);
  - `community_id uuid` (internal);
  - `email_bidx bytea` (confidential-blind, as `users.email_bidx`; 32 bytes);
  - `code_hash bytea` (internal, an HMAC, as `otp_challenges.code_hash`; 32 bytes);
  - `enabled boolean` (internal);
  - `updated_at timestamptz` (internal).

  The identity role may select, insert and update it, never delete. No clear address and no clear code is stored.

- No new personal-data column in `app`. The public reads use existing `public` columns only.
- **Migration** `0053_review_accounts`, expand only, with a recovery note.

## Rules touched

- **Residency (§1 rule 1, ADR 0009).** The new hostnames are Route 53 records on the regional API Gateway. TLS ends in `ap-southeast-2`. No Cloudflare proxy and no CDN sits in front of any of them. The plan pins this with Terraform asserts.
- **Minors (§1 rule 4).**
  - The public reads publish only the projections' `public` columns, and each has a must-fail minor fixture.
  - Sign-in and register keep A10d1's adult-only rules.
  - A form submitted from the app goes through the web's child rules (ADR 0035): a date of birth under 18 seals it.
- **No personal data in URLs or logs (§1 rule 5).** Legacy request bodies stay bodies. The form slug and the card id in the path are not personal data. Logs carry the route pattern, the status and the request id.
- **Tenancy (§1 rule 2).** The community comes only from the hostname, resolved through the tenancy reader, then every call runs in that community's scope as A10c and A10d1 do.
- **Entitlement:** the reads and the sign-in calls use `mobile.listing` in read mode, as A10c and A10d1 do. The form submit uses `module.forms` in write mode, as the web submit does. All are billing exempt.
- **Security settings named for must-fails:**
  - the community-host class refusing core routes;
  - the regional hostnames refusing compatibility paths;
  - the slug resolution refusing an unentitled community;
  - the review address working only on the demo host;
  - no email sent for the review address;
  - the form route's app limit;
  - the minor tests on each read.

## Contracts

- **Routes:** the legacy paths in the table, each in its unversioned and `/api/v1` form, on community hosts only. `GET /api/v1/communities` is also served on the directory host. No new core `/v1` route.
- **Gate:**
  - a new host class and the `COMMUNITY_HOST_ZONE` environment value;
  - `compat: true` on router routes, refused on regional hostnames, and allowed single-segment path parameters;
  - `apiOnly` routes stay refused on community hosts;
  - the legacy directory path `GET /api/v1/communities` is also served on the directory host. That amends ADR 0038 point 9, and ADR 0041 records it.
- **Infrastructure (`infra/modules/aws-ingress`):**
  - the certificate gains `*.<zone>` and `<zone>`;
  - a wildcard custom domain and an apex custom domain map to the tenant API;
  - Route 53 alias records for `*.<zone>` and `<zone>`, behind `attach_public_dns` as today.

  Adding names to a certificate replaces it, so the certificate gets `create_before_destroy`: the new one is issued and validated, the custom domains move to it in place, and only then is the old one deleted. Staging's next apply shows that replacement; the API hostnames keep serving throughout.

  The wildcard shares the apex's validation record, so it is left out of the validation records. The existing records keep their keys, so nothing moves in staging's state.

  Explicit records always win over the wildcard, so `admin`, `www`, `mail` and each Laravel parish's record keep working.

- **Module readers:** engagement gains a published-items reader for events, bulletins, notices and Mass Times, if C2 has not added one by then. Each is built on the existing projection and column allow-lists. Forms gains a version-and-key read for the router's submit.
- **One-off:** `apps/api/src/review-account.ts`, with a runbook `docs/runbooks/app-review-account.md`.

## Risks

- **A wildcard catching a live parish.** If a Laravel parish's record is missing in the zone, the wildcard sends its site to core and its website breaks. Mitigations:
  - production keeps `attach_public_dns = false` in this chunk;
  - the cutover runbook lists every Laravel record first;
  - the zone question goes to the owner (Out-of-band).
- **`$context.domainName` on a wildcard domain.** The gate trusts the overwritten host header. API Gateway documents that it carries the requested host for a wildcard custom domain. The milestone proof checks it on staging, and a unit test pins the gate's handling.
- **Forms without Turnstile.** A script could post spam through the app path. Mitigation: the per-address limit, the stricter app limit, and the forms module's own size limits. Staff can close a form.
- **The review account pointed at a real parish.** The one-off refuses unless the id and the slug name the same community, and the runbook names the demo community.
- **The review account as a back door.** It works only for one address, in one demo community that holds only synthetic data, while enabled. It uses the normal tries and lockout and is audited, and the owner can disable it with the one-off.
- **Enumeration.** Send-otp and register answer the same for every address. The review branch runs in the same deferred step as A10d1's start, so its timing matches.

## Laravel parity

| Laravel                                                               | Core                                                                             | Why                                                                                       |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| send-otp, verify-otp, delete account: shapes and messages             | **Kept**                                                                         | The installed app reads them                                                              |
| register returns `contact_id` and `user`                              | **Changed**: `{status, message}` only                                            | The app reads neither. A10d1 never says whether a contact exists                          |
| register `phone` up to 255 characters                                 | **Changed**: a phone over 30 characters is dropped and the contact is still made | Core holds up to 30 (A10d1); the router drops a longer one rather than refuse the sign-up |
| register `name` up to 255 characters                                  | **Changed**: up to 120 characters; longer is a 422                               | A10d1's limit                                                                             |
| verify after 5 wrong tries says "Too many failed attempts"            | **Changed**: the same "Invalid or expired verification code."                    | A10d1 does not reveal a lockout                                                           |
| `user.id` is a number                                                 | **Changed**: a UUID string                                                       | The app stores it and never shows it                                                      |
| `community/info`                                                      | **Kept**, from the published community facts                                     |                                                                                           |
| settings, custom-card, form                                           | **Kept**, mapped from A10c and Forms                                             |                                                                                           |
| events, bulletins, notices, mass-timings                              | **Kept**, from the public projections                                            |                                                                                           |
| articles                                                              | **Changed**: an empty list until Blog (C3)                                       | Core has no Blog yet                                                                      |
| notifications                                                         | **Changed**: an empty list until A3                                              | Push is A3                                                                                |
| forms submit: saves, links a contact, emails staff and a confirmation | **Kept** through the forms module                                                |                                                                                           |
| forms submit with a file                                              | **Changed**: refused with a message pointing to the website                      | Core forms have no file field                                                             |
| forms module switched off: 403                                        | **Changed**: 404 "Form not found"                                                | Core has no module switch per parish; a closed form is the equivalent                     |
| Review account set in each install's environment                      | **Changed**: one row per mobile app, demo community only, set by a one-off       | §11.1: server-side, per mobile app, audited                                               |
| Deleting the review account emails a confirmation                     | **Changed**: no email for the review address                                     | The address is the owner's, not a parishioner's                                           |

## Out-of-band

- **Owner question (AGENTS §12, production):**
  - Where is the `communityhub.one` zone hosted today?
  - What value of `EXPO_PUBLIC_API_BASE_URL` is in the store build?

  Neither blocks this chunk, because production DNS stays unattached. Both are needed before the cutover runbook.

- **No new paid service:**
  - API Gateway custom domains and ACM certificates have no monthly charge;
  - the wildcard and apex records add only query charges to the existing zone, estimated under US$1 a month;
  - no NAT gateway, no load balancer, no new endpoint.
- **Staging:** covered by the next milestone proof, which unparks staging, checks the wildcard host, a sign-in and the public reads, then re-parks.
- No legal sign-off. No new subprocessor.
