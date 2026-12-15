# Spec: Forms and Enquiries (form builder, public submit, enquiry inbox)

Slug: forms-enquiries
Status: approved (2026-12-15, Adnan Bin Hossen)
Architecture refs: §1 rules 1 to 5 and 8, §6 (Tenancy, Public website, API), §9 (forms row), §12.1 to §12.4, §15.2, §15.4, §15.5, §17, D8; ADR 0005, 0006, 0009, 0012, 0013, 0017, 0020, 0021, 0031, 0032, 0033
Base: `main` at `e6c64c78`. Next migration number: `0044` (lane rule: renumber if another lane merges first, `docs/work-split.md` "Migrations").
Branch (after approval only): `feat/2026-12-15-forms-enquiries`. Plan: `docs/plans/2026-12-15-forms-enquiries.md`.

This is a sensitive chunk (tenancy: a signed-out public write; children's data; encryption; personal data). The full spec and the full plan apply, and the owner's assistant runs the second review when the pull request opens (AGENTS.md §2).

## Problem

A parish cannot yet collect anything from its website through Community Hub. Staff cannot build a form, a visitor cannot send one, and nobody can read, filter, count, export or print what came in. The Laravel app does all of this, but with gaps that a rebuild must not copy:

- The public submit route has no server-side validation, no captcha, no throttle and no CSRF check. Any key is stored. A confirmation email goes to the first email-looking value in the body, so anyone can aim it at a stranger.
- A submission about a child is stored like any other, in logs, in email and in front of every staff member who may open forms.
- Filters, search and export in the Enquiries list work on the 15 rows of the current page only.
- The "save to contact list" setting is ignored: a contact is always created.
- Editing a form changes how old submissions display, and a copy of a form goes live as soon as it is made.

The roadmap row (`docs/roadmap.md:232`) and the work split (B9, Day one, lane B) ask for the builder, field classification, the public submit route in core and the enquiry inbox. The website embed is C5, and the public event RSVP is the next chunk.

## Scope

In:

- A new module `forms` (`modules/features/forms`, package `@community-hub/forms`): forms, versions of a form's questions, submissions, per-submission keys, recipients, website addresses and a public-write rate limiter.
- The form builder and Forms list (admin), with the field types below, duplicate, the Active switch, archive, delete, the two ready-made forms (Contact Us, Prayer and Mass request) and per-form staff recipients.
- The public schema read and the public submit route in core, with Turnstile, a keyed-hash rate limit, an origin check, strict server validation against the stored published version, and one uniform answer for every cause of "not available".
- The under-18 rule and a child's submission: sealed under its own key, never in a list, count text, export, print or email, opened only by a Community Admin one field at a time with a fresh second factor.
- Adult contact saving that honours the form's switch (default on), links to an existing contact and never changes it.
- The Enquiries inbox: server-side filter, counts and CSV export over all rows, detail, print, delete, and a "recent enquiries" read for the Dashboard row (B9b).
- Staff notice email and submitter confirmation email through SES, both off in production until A3.
- Three permissions, navigation, capabilities, local stack changes, the ADR for child submissions, architecture, roadmap and work-split updates.
- A reusable public-submit kit in `apps/api` and `forms/public`, so the public event RSVP chunk plugs in without copying.

Out (explicitly):

- File fields and uploaded files (D1). No file field in the builder, no upload route, no change to `core/files`. A roadmap row for uploads follows directly, and Q1a (attachments on a child's submission open for `community_admin` only) is recorded in that row.
- Conditional logic (Q3): its own roadmap row after launch.
- The public event RSVP route. This chunk does not deliver it and only leaves the kit it will use. Task 16 records it as its own "not started" lane B row on the roadmap and work split, so it is not lost.
- The website island itself (`forms.embed`, C5) and any list or page markup. Core serves data and one write.
- The mobile card and the legacy `/api/forms/{slug}/submit` twin (A10, roadmap row "Mobile home CMS"). The submit code is written so a second, legacy-shaped route can call it.
- The retention job. Staff delete works now; the 24-month sweep waits for the job (Q6).
- Any AWS, Terraform, secret or gateway change (Q2: the project owner schedules them). Local stack and tests cover the behaviour meanwhile.
- Community Info (A10), Broadcast Messages (A3), production SES (A3), the community time zone setting (A10).
- Membership purchase, volunteer application and event RSVP records in Enquiries (see Laravel parity rows 52 and 59).

## Behaviour

### Who can do what

Three new permissions (D2, confirmed by the chunk owner 2026-12-15): `forms.manage` (build and run forms), `enquiries.view` (read the inbox and delete an enquiry), `enquiries.export` (download the CSV).

| Role                                        | `forms.manage`                                | `enquiries.view` | `enquiries.export` |
| ------------------------------------------- | --------------------------------------------- | ---------------- | ------------------ |
| `org_owner`, `org_admin`, `community_admin` | yes (catalogue)                               | yes (catalogue)  | yes (catalogue)    |
| `content_editor`                            | yes (explicit)                                | no               | no                 |
| `staff` and every other built-in role       | no                                            | no               | no                 |
| Custom role                                 | any of the three, chosen by the role's editor |                  |                    |

(`packages/policy/src/decide.ts`: `CATALOGUE` and `BUNDLES`. The first three roles take the whole catalogue automatically, `content_editor` is an explicit list, `staff` lists three read permissions and none of these.)

Rules on top of the permissions:

- Every staff route needs the entitlement `module.forms` first, then the permission, as the Events routes do. One entitlement serves both nav items. A community without it sees an upgrade prompt, never a control that answers 403.
- Reading an adult submission's `restricted` fields also needs `people.restricted.read` (ADR 0017 point 3: that permission means adults only). Without it the value shows as "Restricted".
- Opening a field of a child's submission needs the `community_admin` role in that community (checked with `isCommunityAdmin`, as the people View does), `enquiries.view`, and a fresh second factor for each field. `org_owner` and `org_admin` do not read one unless they also hold `community_admin` there (ADR 0017 implementation note).
- Deleting a form that has submissions needs `forms.manage` and `enquiries.view` (so a content editor cannot destroy what they cannot read). They can archive it instead.
- Contact details linked to a submission open only for a holder of `people.view` (the Events D5 precedent). The submission's own answers do not need it.

### A form

A form has a slug (set from the title at creation, then fixed; a rename never changes the public address), a title, a description and a status.

Status (one model, replacing Laravel's status plus `is_active` pair, fix of B2, B13):

| Status     | Meaning                                                                          | Public read and submit |
| ---------- | -------------------------------------------------------------------------------- | ---------------------- |
| `draft`    | Never published. Has a draft version only.                                       | no                     |
| `active`   | Published and switched on.                                                       | yes                    |
| `inactive` | Published at least once and switched off. The Active switch on the list.         | no                     |
| `archived` | Retired. Kept with its submissions, read-only. Restore returns it to `inactive`. | no                     |

Publish takes a draft to `active` (first time) or replaces the live version (later). The Active switch moves `active` and `inactive` only. Saving a form never changes the switch. A duplicate is always `draft` and never public (fix of B1).

Versions (D4, confirmed): a form has at most one `draft` version and one `published` version at a time, plus `retired` ones that older submissions still point to. Publishing freezes the draft, retires the previous published one and creates no new draft until staff edit again. Every submission stores the version it answered, so the inbox shows the questions as they were asked (fix of B9). A retired version is kept while any submission points to it. A version is deleted only with its form.

A field's `key` is a server-generated UUID, never reused and never chosen by a client. The same key in two versions is the same question. Duplicating a form or a field gives new keys. Submissions are keyed by field key only (fix of B3).

### Field types

Thirteen types are kept from Laravel. The file type is deferred (D1).

| Type       | Answer shape                                                                                        | Server checks (all fail with 422 `invalid_answers`)                                                                                                           | Classes the builder may set  | Contact mapping it may carry          |
| ---------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------- |
| `title`    | none (heading text, size h1 to h6, align)                                                           | any answer for it is an unknown key                                                                                                                           | none (public text)           | none                                  |
| `section`  | none (columns 1 to 4, tablet and mobile columns, direction; holds fields; no nesting)               | any answer for it is an unknown key; a nested section is refused when the form is saved                                                                       | none                         | none                                  |
| `name`     | `{ first, last }`, each 1 to 100 characters                                                         | both present when required; trimmed; Unicode NFKC                                                                                                             | `confidential`, `restricted` | `given_name`+`family_name` (implicit) |
| `text`     | string up to 500 (the field may lower it)                                                           | length; no control characters                                                                                                                                 | both                         | `full_name`, `address`                |
| `email`    | string up to 254                                                                                    | a syntactic address check; lower-cased copy only for the index                                                                                                | both                         | `email`                               |
| `phone`    | string up to 32 characters of digits, space, `+`, `(`, `)`, `-`                                     | after removing spaces, `(`, `)`, `-` and one leading `+`, 8 to 15 digits (the range of `normalisePhone`, `modules/core/people/domain/person.ts:133-139`)      | both                         | `phone`                               |
| `textarea` | string up to 5,000                                                                                  | length                                                                                                                                                        | both                         | none                                  |
| `date`     | `YYYY-MM-DD`                                                                                        | a real calendar date, year 1900 to 2100 (no check against today: the server's clock is used only for the age rule); the field must carry a `dateKind` (below) | both                         | none                                  |
| `dropdown` | one option value                                                                                    | value is one of the stored options                                                                                                                            | both                         | none                                  |
| `radio`    | one option value                                                                                    | as `dropdown`                                                                                                                                                 | both                         | none                                  |
| `checkbox` | with options: array of option values; without options: boolean                                      | no duplicates; every value is an option                                                                                                                       | both                         | none                                  |
| `consent`  | boolean                                                                                             | `true` when required                                                                                                                                          | `confidential`               | none                                  |
| `repeater` | array of up to 20 rows; a row is an object of the repeater's columns (text, number, dropdown, date) | up to 8 columns; every cell checked as its column type; every `date` column carries a `dateKind`                                                              | both                         | none                                  |

**`dateKind`.** Every `date` field and every `date` column of a repeater carries a required `dateKind`: `date_of_birth` or `other`. The builder asks for it, offers no default, and says "Choose Date of birth for any person's birthday". Saving a draft or publishing a version with a date field or column that lacks it is refused with 422 `date_kind_required` (the field keys). A `dateKind` is not in the public projection. The age rule below runs only on `date_of_birth` values, so wedding, event and Mass dates (recent or future) never turn a submission into a child's. The contact mapping `date_of_birth` of rev 1 is removed: a date is never stored in a contact.

Every answerable field also has: label (1 to 200), optional help (up to 300) and placeholder (up to 100), `required`, `width` (`full` or `half`), and the `classification` (default `confidential`). `restricted` is for health, safeguarding, sacramental and similar details. A field carrying a contact mapping must be `confidential` (a mapped value goes to a contact, so it cannot be restricted: 422 `mapping_restricted` when the form is saved). A mapping is used at most once per form. A `name` field carries the given and family name mapping implicitly.

Form limits (checked when the form is saved, `422 form_limit`): 60 answerable fields in all, 100 options per choice field (option label up to 100), 200 forms per community, 10,000 stored submissions per form (the 10,001st public submit answers 503 `unavailable`; staff see the count and can delete). The whole `answers` object may not exceed 48 KiB, and the request body 64 KiB.

Form settings: `saveContacts` (default on), the confirmation message shown after submit (up to 500 characters, default "Thank you. We have received your message."), the confirmation email field (optional: the key of one `email` field) and the staff recipients.

### Who gets the staff notice (D3, confirmed)

Staff recipients are chosen per form, only from that community's members who hold `enquiries.view`. The form stores user ids (`app.form_recipients`), never addresses. At send time core re-checks, for each id, that the user is still an active member of the community and still holds `enquiries.view` (`holdsPermission` inside a community-scoped transaction), and reads the address from identity (`readUserEmails`) only then. A form with no recipients sends no staff email: the inbox is the record. The builder says so in an Alert.

### The two ready-made forms

"Install ready-made forms" (one button, shown on the empty Forms list and in the list's row menu) creates each form that does not exist yet, with a published version, in status `inactive` (staff switch them on when the website is ready). Both are plain data, editable like any form.

- Contact Us (slug `contact`, the slug the Laravel website templates fetch): full name (`name`), email (mapped, confirmation field), phone (mapped), subject (`text`), message (`textarea`, required).
- Prayer and Mass request (slug `prayer-mass-request`, the Laravel command's slug): request type (`radio`: Prayer request or Mass intention; it stays a radio because the mobile app renders nothing for a dropdown), your name (`text`, mapped `full_name`, first so the contact takes it), your email (mapped), your phone (mapped), who is this for (`text`), details (`textarea`), all required. The mobile card is A10's.

### Public read: `GET /v1/public/forms/schema?community=<uuid>&form=<slug>`

Answers with an allow-list projection of the published version, or the uniform not-available answer. Steps, in order: hostname (bare 404); query shape, a uuid and a slug (bare 400); configuration (the limiter key present, else 503 `unavailable`); resolve the target as in submit step 7; **the `forms.read` limit, 60 per minute per address and community (429 with `retry-after: 60`), counted only when a community was found**; the projection. A read of an unknown community skips the limiter because there is no community to count under; it costs one platform lookup and no KMS call, and the community uuid is 128 random bits.

```
{ "form": { "slug", "title", "description" },
  "version": <integer>,
  "asks_under_18": true,
  "confirmation_message": "...",
  "fields": [ { "key", "type", "label", "help", "placeholder", "required", "width",
                "options": [{ "value", "label" }], "max_length", "columns": [...], "layout": {...} } ] }
```

It never carries the classification, the contact mapping, the `dateKind`, the recipients, the settings object, the confirmation email field, status, ids other than field keys, or the website addresses. A must-fail test puts a `restricted` field, a mapping and a recipient in the stored form and checks none appears (AGENTS.md §6 public website rule). `Cache-Control: no-store`.

### Public submit: `POST /v1/public/forms/submissions`

Body (strict Zod, snake_case like giving):

```
{ "community": <uuid>, "form": <slug>, "version": <integer>, "token": <uuid>,
  "turnstile_token": <1..2048 characters>, "under_18": <boolean>,
  "answers": { "<field key>": <answer>, ... } }
```

Order of steps. The order is the behaviour; a test pins each step by showing nothing after it ran (pin 28):

1. Hostname header must be the API hostname, else bare 404.
2. `content-type` must be `application/json`, else bare 415.
3. Body parse or strict schema failure, else bare 400. (The 64 KiB cap is the gate's: a `largeBody: "forms"` kind. Over it is 413.)
4. Configuration: the Turnstile secret and the limiter key must both be present, else 503 `{"error":"unavailable"}`. Nothing else has happened, nothing is counted, Cloudflare is not called.
5. Origin syntax: if an `Origin` header is present it must be a well-formed origin, else bare 404.
6. Turnstile: `failed` is 403 `{"error":"turnstile_failed"}`, `unavailable` is 503 `{"error":"unavailable"}`. Nothing is counted or written before it passes. (Turnstile runs first so that nothing in the database is read for a caller who has not solved a challenge.)
7. Resolve the target: community by the opaque uuid, `module.forms` entitlement, community writable (not suspended, not billing read-only), the Origin (if present) in that community's website addresses, the form by slug with status `active` and a published version. Every failure gives the same bare 404. The steps always run in the same order and the same count, and a failed step does not skip the rest (see "Answer uniformity").
8. Rate limit: 10 per minute per address and community (see "Rate limiting"), else 429 `{"error":"rate_limited"}` with `retry-after: 60`. It runs only when step 7 found a community. A submit to an unknown target skips the limiter, because there is no community to count under: each such request costs one Turnstile call (which needs a fresh token) and no KMS call, and answers 404. Named residual in Risks.
9. `version` must equal the published version number, else 409 `{"error":"form_changed"}` (the island reloads the schema and keeps the typed values).
10. Validate `under_18` and `answers` against that version: unknown key, missing required answer, wrong type or option, over-length: 422 `{"error":"invalid_answers","fields":[<field keys that failed>]}`. The field list holds public keys only, never a value.
11. One tenant transaction, opened only now: the Decrypt in the next sentence happens after Turnstile, the limiter, the version check and the answer validation have all passed, never before. Open the community keys once for the whole transaction (see "KMS calls"), seal the answers, compute the email and phone blind indexes, insert the submission with the client token (`on conflict (org_id, form_id, token) do nothing`; on conflict return the first submission's reference and stop: no second write, no second email), apply the child or adult storage below, record the usage fact, commit. No contact is looked up, created or linked in this transaction, and no mail is sent.
12. Return the answer. The handler does not wait for anything after the commit.
13. After the answer, and not awaited by the handler: the deferred work (contact saving, then both mails) runs through the deferred tracker (see "Work after the answer"). Its outcome never reaches the visitor.

Success is `201` with `{"reference":"20261215-K7QX2M"}` and `cache-control: no-store`, and it is the same shape for an adult, a child and a replayed token. Because the contact work and the mail run after the answer, the answer and the time to it cannot depend on whether a contact was linked, created, deleted or absent, or whether mail is on.

### Public answer uniformity (and timing)

The caller sees only these outcomes, and each has one fixed body and header set: 201, 400, 403 `turnstile_failed`, 404 (bare), 409 `form_changed`, 413, 415, 422 `invalid_answers`, 429, 503 `unavailable`. Nothing in the answer depends on: whether the community exists, is entitled, suspended or read-only; whether the form exists, is draft, inactive or archived; whether the origin is allowed (all bare 404); whether a contact matched, was created, was deleted or is a child; whether the email is already held; whether a child's flag was set; whether mail was sent.

Timing: an exact timing match cannot be proven and no test measures it. What the code guarantees, and tests pin, is that the target resolution (step 7) runs the same ordered steps with the same number of database statements for every cause of failure: it looks up the community, the entitlement, the writable state, the origin and the form in that order, always, using a nil scope when the community is unknown, and decides only at the end. A tracer injected into the resolver records the step names and statement counts and the test compares them across all eleven causes (pin 31). The contact lookup, the contact creation and both mails happen after the answer is returned, in their own transaction, so their very different costs (link, create, deleted contact, no match) are not in the time to the answer at all (Q5: a match is never revealed to the public caller). The residual, named in Risks, is that cache effects can still make the unknown-community case a little faster than the others.

The public GET (schema) answers the same bare 404 for every cause, with the same steps.

### Rate limiting, with no client address stored or logged

- The address comes from `x-community-hub-client-ip`, written by API Gateway from `$context.identity.sourceIp` (`infra/modules/aws-ingress/main.tf:157-165`). The access log format lists no address and no path (`main.tf:145-155`), and the gate's own log line carries the route pattern, status and request id only.
- In memory the address goes into `HMAC-SHA-256(limiter key, community id NUL address)`. Only the 32-byte hash is stored, in `app.public_rate_limits` (org, community, scope, key hash, window start, count). The address is not stored, logged, returned, put in an error or sent to Cloudflare by core (the Turnstile verifier sends the secret and token only, `turnstile.ts`).
- Scopes and limits: `forms.submit` 10 per minute per address and community; `forms.read` 60 per minute; `forms.confirm` 3 per hour per recipient and community (the key hash of the typed address, so a stranger's address cannot be mail-bombed). Windows are aligned to the window length, and rows older than two windows of their scope are deleted in the same transaction (as `createRateLimiter` does for giving).
- A request with no `x-community-hub-client-ip` header did not come through the gateway: it is refused 503 `unavailable`, not counted in a shared "unknown" bucket (giving uses that bucket; forms fail closed).
- The scope key is generic (`scope` text) so the RSVP chunk adds `engagement.rsvp` without a migration. Giving's table and limiter are not touched.

### Secrets absent: fail closed

- `TURNSTILE_SECRET` absent: verifier returns `unavailable`, answer 503, before anything is counted. (Provisioned nowhere today: `turnstile_secret_arn = null` in both tfvars files.)
- `PUBLIC_RATE_LIMIT_KEY` (new env, an ECS secret lane A injects, at least 32 bytes after decoding) absent or too short: 503 `unavailable`, before Turnstile is called.
- The key is read once at start into the route's dependencies; a missing key never degrades to an unkeyed or shared bucket.
- `FORM_MAIL_ENABLED` (new env, default off) off: no staff notice, no confirmation, and the submission still succeeds.

### Origin handling (Q2: core checks, the project owner opens the gateway)

- Each community keeps its website addresses in `app.public_site_origins` (exact `https://` origins, no path, no wildcard, up to 20). Staff with `forms.manage` edit them in Forms, "Website addresses". The table is owned by `forms` for now and is the home the RSVP chunk and A10's Community Info reuse (A10 may adopt it).
- A request that carries an `Origin` header must match one of the community's addresses, else the uniform 404 and nothing is written. A request with no `Origin` (the mobile app, a server) is not refused for that reason: Turnstile and the limiter still apply.
- CORS: `createGate` already answers every `OPTIONS` on the API or auth hostname with an empty 204 (the `request.method === "OPTIONS"` branch of the returned handler in `gate.ts`). The gate change is exactly this: in that branch, when the hostname is the API hostname and the path is one of the two public paths, return the 204 with the CORS headers below instead of the bare one; every other path is unchanged. For those two paths the gate answers a preflight with `access-control-allow-origin` echoing the request's `Origin`, `allow-methods: GET, POST, OPTIONS`, `allow-headers: content-type`, `max-age: 600` and `vary: origin`. A preflight cannot carry the community, so it cannot be checked per community; the real request is checked before anything is written, so a disallowed origin writes nothing. Responses to the two public paths carry `access-control-allow-origin` only when the origin is allowed. No credentials are ever allowed. The gateway may answer a preflight itself before core sees it (Not verified; lane A).
- The gateway CORS today allows only the admin origin and is shared by the API, auth and webhooks hostnames (`main.tf:189-199`). Until the project owner changes it (Q2 a), a parish site's browser is refused before it reaches core. ADMIN_ORIGIN and OPS_ORIGIN stay strict on authenticated cookie routes; the public paths never read or set cookies.

### Community states

- Suspended, billing read-only, or without `module.forms`: the public read and submit answer the uniform 404. (Giving's checkout does not check suspension; forms do, because a suspended community must not collect data.) The resolver does not call `assertCommunityWritable`, which throws at the first refusal (`billing-guard.ts`): it makes the two checks itself, always both, in the same order: `assertWritable` (billing read-only, its `BillingReadOnly` caught and recorded as a flag) and then `isCommunitySuspended`, so a read-only community and a suspended one cost the same steps.
- Staff routes: reads work in every state the Events routes allow; writes go through `guardWrite` (402 read-only, 423 suspended). The public routes are marked `billing: "exempt"` (as giving's are) because the guard needs a session; the writable check is made inside the route instead.
- A community that loses `module.forms` keeps its data. Nothing is deleted.

### The under-18 rule

Every public form asks "Is this about someone under 18?" (the island renders it because `asks_under_18` is always true). The server decides, never the client:

- `under_18` is required (true or false). Missing or non-boolean is 422.
- A submission is a child's submission when `under_18` is true, or when any `date_of_birth` value holds a date that makes the person under 18 on the server's date (`ageOn`, a pure function with the date injected). "Any `date_of_birth` value" means every `date` field of that kind and every cell of a `date_of_birth` column in every row of a repeater: one row under 18 is enough. A `date_of_birth` after the community's day (the injected `now` in the community's zone, never the real clock) is refused with 422 `invalid_answers` (pin 112); a date equal to that day counts as under 18.
- A `date_of_birth` value that is not a real date is 422. An adult's date of birth can never turn a "yes" into a "no": the flag only moves toward child.
- Residuals, named in Risks and in the ADR: a date wrongly marked `other` by whoever built the form, and a child's details typed in free text by a visitor who answered No. Neither can be detected.
- Any failure while deciding (a thrown error, a missing version) is closed: 500 bare, nothing saved.

### An adult's submission

- `is_minor = false`. The confidential answers are sealed as one JSON object under the community key (label `forms.submission_answers`, row id the submission id); the restricted answers, only when a restricted field was answered, as a second object (label `forms.submission_restricted`). Both use the one open of the community keys the transaction already made.
- **Contact indexes (for matching only).** The submission's own indexes below use the `forms.submission_*` purposes, which can never equal a person's index. So, in the same transaction and from the same single community key session, the submit also computes the indexes `createPerson` uses, with its own normalisers: `normaliseEmail` (`modules/core/people/domain/person.ts:115`) and `normalisePhone` (`person.ts:133`, which strips only spaces and one leading `+` and refuses the rest), purposes `people.email` and `people.phone`. **Phone rule, once.** The submit first removes `(`, `)` and `-` from the typed phone; that same stripped value then goes to `normalisePhone`, and its result goes to all four uses: the people index, the submission phone index, the search index and `createPerson`. A number typed with brackets therefore both matches an existing contact and can be stored as a new one (pin 111). A value `normalisePhone` still refuses gives `null` everywhere. The sealed answer keeps exactly what the visitor typed. A new `contactIndexes({ email, phone })` method on the session (exported through `people/public`) returns `{ emailBidx, phoneBidx }`; a value the normaliser refuses gives `null`, never an error, and cannot change the answer. They are carried in memory to the deferred contact work and are never stored or logged. None is computed for a child's submission. The KMS count does not change (same session).
- Two blind indexes of the mapped values are stored so staff can find an enquiry by an exact address or number: `submitter_email_bidx` (purpose `forms.submission_email`, value trimmed and lower-cased) and `submitter_phone_bidx` (purpose `forms.submission_phone`, value the `normalisePhone` result of the stripped phone, as in "Phone rule, once"). Both are adults only and community-scoped. Search over the other encrypted answers is not possible (§1 rule 3). See Laravel parity row 46.

#### Work after the answer (contact saving, then mail)

This work runs after the 201 has been returned, and only for a new (not replayed) adult submission. It is handed to the deferred tracker (`apps/api/src/deferred.ts`, new): a set of in-flight promises with `run(fn)` and `drain(limitMs)`. The handler calls `run` after the commit and returns the answer without awaiting it. **Bounds.** At most 2 jobs run at once and at most 100 wait; a job beyond that is dropped and logged by class only (`deferred_dropped`), never by value, and the submission stays safe (see Risks, "A dropped job", and the Residual after the numbered steps). A job never holds a database connection while it sends mail: contact saving commits its own transaction first, then mail runs with no connection held. **Shutdown.** `server.ts` today closes the server on SIGTERM and exits when the connections end (`server.ts:227-235`) and has no knowledge of background work. The drain starts at SIGTERM, in parallel with `server.close`, inside the existing limits (`acceptForMs` and `forceCloseMs`), and `exit(0)` waits for both; the drain's own limit is injected, so a test resolves it by hand. There is no queue beyond the 100 waiting (none exists in the repo).

1. **Contact saving** runs in its own `withAppTransaction`, only when the form's `saveContacts` is on and the community holds `people.directory`. It receives, in memory only, the mapped values and the two contact indexes the request already computed (next paragraph). Those two are never stored and never logged.
   1. Take the mapped given name, family name (from a `name` field, or `full_name` split at the first space), email, phone, address. Do nothing if there is no given name, no family name, or neither an email nor a phone (parity rows 39 and 51). The phone is the stripped value of "Phone rule, once"; one `normalisePhone` still refuses is dropped from the contact (the submission keeps what was typed in its sealed answers).
   2. Look the email index up with `findAdultByContact` (new, adults only, community-scoped, takes index bytes and needs no key). Found and visible: link (`update form_submissions set person_id = $person` where the row is an adult's, `person_id is null`, and the person exists in the same organisation and community, adult, checked in the update's own `where` clause, not only by row level security), change nothing about the contact (Q5). Found and hidden (a deleted contact): do not link, do not create (Q5). Not found and no email was given: look the phone up the same way and link a visible match. Not found, an email was given, and the phone matches a contact: do not link or create. Email and phone matching two different contacts: do not link or create.
   3. Only when nothing matched: `createPerson` with `declaredAdult: true`, no household, `source: "form"` (allowed by `persons_source_check`, `modules/core/people/db/schema.ts:221`), `actorUserId: null` (system; the input type is `string | null` at `person.ts:42` and `actor()` maps null to the system actor at `person.ts:83-90`); it writes the person's `created` activity and audit row as every create does. Then link.
   4. **Two simultaneous submissions with the same new email (or phone).** Both look up, both find nothing, both call `createPerson`; the unique index on the adult email (or, for a phone, on the adult phone) makes the second fail: `duplicateError` turns a `23505` whose constraint name contains `email` or `phone` into `PeopleError("duplicate_email")` or `PeopleError("duplicate_phone")` (`person.ts:93-115`), and `createPerson` throws `duplicate_deleted` instead when the holder is hidden (`person.ts:326-337`). The `createPerson` call runs inside a savepoint (`tx.savepoint`), because the unique violation would otherwise abort the transaction; the savepoint is rolled back, and the loser runs the lookup once more and links the winner's contact (or does nothing when the winner is hidden or the error is `duplicate_deleted`). A phone race behaves as an email race. It does not retry again.
   5. A minor is never matched or created: minors' blind indexes are household-scoped and are not searched, and the child path skips this work.
   6. Any error: the transaction rolls back, the error class is logged (never a value), the submission stays with `person_id` null.
2. **Mail** runs after contact saving, per the Mail section.

**Residual, stated plainly.** The submission is committed before this work starts. If the process dies after the answer and before the work finishes, the bound above drops the job, or the drain limit passes at shutdown, the submission is safe and visible in the inbox, and only the contact link and the two emails are lost. Staff can still read the enquiry; no contact exists for it. There is no retry. This is accepted so the public answer carries no signal about contacts.

### A child's submission (Q1, Q1a, Q1b, Q1c; ADR text in Appendix A)

- `is_minor = true`. All answers, confidential and restricted, are sealed as one JSON object under a new key made for this submission alone (label `forms.child_answers`). `answers`, `answers_restricted`, `submitter_email_bidx`, `submitter_phone_bidx` and `person_id` are all null (a database check pins this).
- No contact is created or linked. No email index. No confirmation email (Q1c). The staff notice is sent in the same wording as for an adult, so it cannot reveal the flag.
- Staff holding `enquiries.view` see the form name, the date, the reference and "Child's submission". Every other cell reads "Withheld". The row is counted in the totals like any other.
- A Community Admin opens it one field at a time (see "Per-field View"). It is never in the CSV, the print view, any email, any log, the Dashboard recent card (which shows "Child's submission" only) or a count of anything but rows.
- Staff delete of the submission deletes the row and its key in one statement set (the key's foreign key is `on delete cascade`), which destroys the key.

### The per-submission key, concretely

Existing functions, all read from the source:

- `packages/crypto`: `generateAndWrap(parentWrapKey, wrapAad)` makes a random 32-byte root, seals it under the parent's wrap key with AES-256-GCM (envelope version `0x01`, the key id bound as authenticated data), zeroes the root in a `finally` block and returns the blob and a non-extractable HKDF key (`wrap.ts`). `unwrapKey` is the reverse. `deriveKeys(hkdfKey)` gives the `enc`, `bidx` and `wrap` keys (HKDF-SHA-256, infos `chub/v1/enc`, `chub/v1/bidx`, `chub/v1/wrap`). `encrypt` and `decrypt` seal a field with `chub/field/v1` authenticated data (label, row id, community id).
- `modules/core/people/infrastructure/household.ts` already does this for a household: `ensureCommunityKey`, `communityWrapKey` (one KMS `Decrypt` of the organisation root, then HKDF to the community wrap key), `generateAndWrap` with `childKind: "household"`, store the blob in `app.household_keys`.

What must be added:

1. `packages/crypto/src/aad.ts`: widen `WrapAad.childKind` from `"community" | "household"` to include `"submission"`. `encodeAad` writes the kind as text into the authenticated data (`aad.ts`, the `chub/wrap/v1` branch), so a key wrapped as `submission` cannot be unwrapped as `household` or `community` (pin 10). No new crypto function.
2. **One open of the community keys per transaction.** Checked first: no equivalent exists. `sealCommunityField`, `openCommunityField` and `blindCommunityField` (`community-field.ts:29-76`) each call `communityFieldKeys` or `existingCommunityFieldKeys`, and each of those calls `openCommunityHkdf` or `openExistingCommunityHkdf` (`person-keys.ts:24-41`, `keys.ts`), which makes one KMS `Decrypt` through `unwrapKmsRoot`; the adapter in `apps/api/src/kms/` has no cache. `list-persons.ts:387-393` and `roster-contacts.ts:78` open once per call, but privately and without seal, blind or wrap functions. So this chunk adds, in `modules/core/people/infrastructure/community-key-session.ts` (new, exported from `people/public`):
   - `openCommunityKeySession(tx, kms, keyArn, { create: boolean })` makes one `openCommunityHkdf` (`create: true`, may create the key on first ever use) or `openExistingCommunityHkdf` call, derives `enc`, `bidx` and `wrap` from that one HKDF key with `deriveKeys`, reads the community id once, and returns an object bound to that transaction with:
     - `seal({ label, rowId, value })`, `open({ label, rowId, bytes })` and `blind({ purpose, value })`, the same operations as the three existing functions (same tag, label, row id and community id in the authenticated data, so what it seals the existing functions open and the reverse);
     - `sealUnderNewSubmissionKey({ submissionId, label, value })` returning `{ keyId, parentKeyId, wrapped, ciphertext }` (makes a key id, `generateAndWrap` with `childKind: "submission"`, `childId` = submission id, `childKeyId` = the new id, `parentKeyId` = the community key id, `deriveKeys`, `seal`; writes nothing);
     - `openUnderSubmissionKey({ submissionId, keyId, parentKeyId, wrapped, label, bytes })` (`unwrapKey` with the session's `wrap` key, then `openField`).
   - The session refuses to be used after its transaction ends, and the forms module may not import crypto: it receives the session through its sealer port (implemented in `apps/api`).
   - The three existing functions are left as they are (groups, support and giving use them).
3. `modules/core/people/infrastructure/find-adult.ts` (new, exported): `findAdultByContact(tx, { emailBidx?, phoneBidx? })` takes index bytes from the session's `contactIndexes` (so it makes no KMS call and needs no key) and returns `{ personId, hidden } | null` for adults only (`is_minor = false`, community-scoped, as `findDuplicateHolder` queries). It returns no personal data. `contactIndexes` uses purposes `people.email` and `people.phone` and the same bytes as `indexOf` in `person.ts:153-163` (`blindIndex(bidx, purpose, new TextEncoder().encode(value))`). A forms-purpose index would never match a person: pin 96 matches a real contact through the real route with the real sealer.

Key lifecycle: made in the submit transaction, wrapped locally (no `GenerateDataKey` or `Encrypt` call per submission), held only as a wrapped blob in `form_submission_keys`, unwrapped only inside the per-field View, never cached, never logged. Destroyed when the submission row is deleted (cascade). The 32-byte root exists in memory only inside `generateAndWrap` and is zeroed in its `finally`.

#### KMS calls (the true count, replacing Q1b's reading)

Q1b says each submission's key is wrapped locally, with no KMS call per public submit. "Wrapped locally" is met: the per-submission key is made with `generateAndWrap` and wrapped under the community wrap key, so there is no `GenerateDataKey` and no `Encrypt` per submission. "No KMS call at all" is not met, because the community wrap key itself comes from one KMS `Decrypt` of the organisation root (`unwrapKmsRoot`, `keys.ts`), and nothing caches it. So the count per request is one, provided each request opens the community keys once through the session above. The counts below are what the pins in the plan assert with a counter on the test KMS port (`decrypt` calls, and `generateDataKey` calls, which are zero after the first use of a community):

| Route                                                                                          | KMS `Decrypt` calls                                                                                                |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| public submit, adult or child, before the answer                                               | 1 (0 for every refusal before step 11)                                                                             |
| public schema read, summary, delete, and every Forms staff route                               | 0 (definitions are `public` or `internal` columns)                                                                 |
| deferred contact work                                                                          | 0 when an existing contact is matched; 1 when `createPerson` runs (`person.ts` calls `derivePersonFieldKeys` once) |
| deferred mail                                                                                  | none from the community key; `readUserEmails` is identity-side and its count was not read, so none is claimed      |
| enquiries list (25 rows), with or without an email or phone search                             | 1 when the page holds an adult row or a search is typed, otherwise 0                                               |
| enquiries recent, get (adult)                                                                  | 1                                                                                                                  |
| enquiries get (a child's row, viewer not a Community Admin), and a child's row alone in a list | 0                                                                                                                  |
| enquiries export, any number of rows up to 5,000                                               | 1                                                                                                                  |
| child View                                                                                     | 1 (one session: community HKDF, wrap key, submission key unwrap, field open)                                       |

The inbox does one `Decrypt` per request, not one per row. A literal "no KMS call per submit" would need an in-process cache of the unwrapped organisation root, which is a key-handling change this spec does not make; the project owner is asked in O1 whether one `Decrypt` per request is acceptable.

### Per-field View: `POST /v1/enquiries/child-field/view`

Same shape as `minor-view-routes.ts`: session (401), body (400), community (403), `module.forms` (403), transaction A (permission and role, then the submission exists and is a child's: else 404; nothing used up), `consumeFreshFactor` (403 with a code for `recovery_session` or `fresh_required`), transaction B (role and permission again, open the key, return the one field, one audit row), 200 `{ value }`. Every answer carries `no-store`. A refusal before the check never uses it up. A field key that is not in the submission's version is 404. Audit: action `forms.child_field.viewed`, purpose `forms.child_view.field`, target ids `[submission id, field key]` (both UUIDs; no value). A refused View writes a denial row `forms.permission.denied`.

### Enquiries screens (Enquiries, pinned item under Dashboard)

- List (`POST /v1/enquiries/list`): FilterBar and DataTable, cursor pagination, 25 rows. Filters, all server-side over every row and sent in the body, never in the address bar: form, date range from and to (inclusive, in the community's day), and search. Search matches the reference (prefix, case-insensitive), one exact email address or one exact phone number (each through its blind index, adult submissions only; the server tries each reading the typed text allows: an `@` means email, 8 to 15 digits after stripping spaces, brackets, hyphens and a leading `+` means phone, a reference-shaped text means reference). A typed email or number costs the one KMS `Decrypt` of the request, to make the index. The result text shows the real matching count. Columns: Reference, Form, Submitted (`5 Jan 2026, 9:15 am`), Name, Email, Phone, and a row menu (View, Print, Delete). Name, email and phone come from the mapped confidential fields of the row's version; a child's row shows "Child's submission" and "Withheld". Newest first. No sort controls (Laravel had none).
- Counts (`POST /v1/enquiries/summary`): three StatCards, Total, This week, Today, over all rows the person may see, in the community's time zone. The zone is `Australia/Sydney` until Community Info (A10) stores one (the Events precedent, `DEFAULT_TIME_ZONE`). A week starts on Monday. The boundaries are computed by a pure function from an injected `now` and passed to SQL as parameters.
- Detail (`POST /v1/enquiries/get`): back arrow, Print, Delete. Details panel (Reference, Submitted, Form, version number, linked contact if the viewer holds `people.view`). Answers panel: the version's own questions in order (titles as headings, sections as groups, repeaters as tables, checkboxes as lists, consent as Yes or No, "No answer provided" for empty), confidential values, and `restricted` values only for a holder of `people.restricted.read` (else "Restricted"). A child's submission shows the Community Admin the question labels with a View control each; everyone else sees only "Child's submission. The details are held securely and can be opened only by a Community Admin."
- Print: the detail's own data in a print stylesheet (`print:hidden` on the shell, A4 layout, community name, "Printed" timestamp). It carries what the screen shows to that viewer, so it never prints restricted values they cannot see or any child field. A child's submission has no print button.
- Export (`POST /v1/enquiries/export`, needs `enquiries.export`): CSV through `toCsv` (formula-injection guard, every cell quoted), `text/csv; charset=utf-8`, `content-disposition: attachment`, up to 5,000 rows, over the whole filtered set. "All forms": Reference, Form, Submitted, Name, Email, Phone. One form chosen: Reference, Submitted, then one column per confidential field of that form (latest label by field key; `name` split into First and Last; checkbox lists joined with `; `). Restricted fields are never exported. Child rows are never exported; the screen says how many were left out. Audited with ids only.
- Delete (`POST /v1/enquiries/delete`, needs `enquiries.view`): confirm dialog "Delete this enquiry? This cannot be undone." Deletes the submission, and for a child's submission its key. Audited.
- Recent (`POST /v1/enquiries/recent`, for the Dashboard row B9b): the three newest, with form title, time, and the first two non-restricted answers by label; a child's row shows "Child's submission" only. Same permission filter.
- Empty: EmptyState "No enquiries yet." with one sentence and no button. Errors: ErrorSummary plus inline messages, "what happened and what to do". Loading: Skeleton in the final shape. A community-switch generation counter drops stale responses (Events precedent).

### Forms screens (Forms, under Outreach)

- List (`POST /v1/forms/list`): FilterBar (search by title, status filter with Draft, Active, Inactive, Archived), DataTable: Name, Status badge (word plus colour), Submissions (real count per form), Updated, the Active switch, and a row menu (Edit, Duplicate, Archive or Restore, Delete). Cards: Total forms, Active, Inactive and draft, Total submissions, over all forms (fix of Laravel's page-only cards). "Create form" button. Empty list: EmptyState with "Install ready-made forms". Public address: the form's slug and a "Copy form key" control (the address a parish embeds is the island's, C5; core serves data only).
- Builder (create and edit): title, description, field palette (the thirteen types), canvas with Move up, Move down, Duplicate and Delete buttons on every field (no drag library; keyboard accessible; Delete asks for confirmation, Duplicate copies the field with a new key and "(copy)" label), a properties panel per field (label, help, placeholder, required, width, options with add, remove and reorder, classification, contact mapping, section columns, repeater columns), a form settings panel (save to contacts, confirmation message, confirmation email field, staff recipients, website addresses link), Save draft and Publish buttons with a StickySaveBar and an unsaved-changes guard, and a Preview that renders the draft in the admin (authenticated, in memory, never a public route: fix of S5). Publish shows what will change for new submissions.
- "Website addresses": a small panel listing the community's allowed origins with add and remove (needs `forms.manage`), each validated as an `https://` origin.

### Delete, duplicate and archive

- Duplicate: "<title> (Copy)" (numbered if needed), draft, new keys, copies fields and settings including the contact switch (fix), not recipients.
- Archive hides a form from the Active views and refuses new submissions; submissions stay readable.
- Delete a form: the dialog names the number of submissions that will be deleted with it. In one transaction it deletes the submissions (and every child's key), the versions, the recipients and the form. Audited with ids only.

### Mail (off in production until A3)

Both emails are plain text through SES in `ap-southeast-2`, new ports in `forms`, adapters in `apps/api/src/mail/`. They are sent after the answer has been returned, by the deferred work (after contact saving), for new adult submissions and for the staff notice of a child's too; failure is caught and logged by error class only, and neither changes the submission or the answer. Both are behind `FORM_MAIL_ENABLED` (default off; on in the local stack and the staging var file once lane A adds the variable; not set for production until A3 gives production SES).

- Staff notice to each current recipient: subject "New enquiry: <form title>", body "A new enquiry arrived for <form title>. Sign in to Community Hub to read it." plus the admin address. No answers, no name, no reply-to, no submission id.
- Confirmation to the form's chosen email field only (never "the first email-like value"), only for an adult submission, only when the form has one: fixed wording "Thank you for contacting <community name>. We have received your message." and no answers. Limited to 3 per hour per recipient and community (`forms.confirm`). A child's submission sends none (Q1c).
- Neither email, nor any log line, nor any error text carries an answer, a name, an address or a token.

## Data

All tables are in `app`, each with `org_id` and `community_id`, a primary key `(org_id, id)`, `unique (org_id, community_id, id)` for composite foreign keys, `ENABLE` and `FORCE ROW LEVEL SECURITY`, and the `community_isolation` policy (`org_id` and `community_id` equal the transaction's settings). Foreign keys are composite and community-scoped. Migration `0044`, one wave, expand only.

Classification key: P public, I internal, C confidential (sealed under the community key), CB confidential-blind, R restricted.

`app.forms`

| Column                                   | Class | Note                                                                             |
| ---------------------------------------- | ----- | -------------------------------------------------------------------------------- |
| `org_id`, `community_id`, `id`           | I     |                                                                                  |
| `slug`                                   | P     | text, `^[a-z0-9]+(-[a-z0-9]+)*$`, 1 to 80; `unique (org_id, community_id, slug)` |
| `title`                                  | P     | 1 to 120                                                                         |
| `description`                            | P     | up to 1,000, null allowed                                                        |
| `status`                                 | I     | check in (`draft`,`active`,`inactive`,`archived`)                                |
| `created_by`, `created_at`, `updated_at` | I     | user id uuid (no foreign key to identity), timestamps                            |
| `row_version`                            | I     | integer, optimistic lock (409 `stale`)                                           |

`app.form_versions`

| Column                                    | Class | Note                                                                                                                                                                                                                                                                               |
| ----------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org_id`, `community_id`, `id`, `form_id` | I     | `form_id` foreign key restrict                                                                                                                                                                                                                                                     |
| `number`                                  | I     | integer, `unique (org_id, form_id, number)`                                                                                                                                                                                                                                        |
| `state`                                   | I     | check in (`draft`,`published`,`retired`); partial unique index: one `draft` and one `published` per form                                                                                                                                                                           |
| `definition`                              | P     | jsonb: fields (with keys, types, labels, options, layout), confirmation message. The only column the public projection reads. Classification and mapping live here too but the projection drops them (they are not copied; the projection builds a new object from an allow-list). |
| `settings`                                | I     | jsonb: `saveContacts`, `confirmationFieldKey`                                                                                                                                                                                                                                      |
| `published_at`, `created_at`              | I     |                                                                                                                                                                                                                                                                                    |

Why `definition` is `public` although it holds classification and mapping: those keys are per field metadata about a public question, not a person's data, and the projection never emits them. A schema test (pin 12) fails if a projection ever emits a key outside the allow-list.

`app.form_submissions`

| Column                                                  | Class | Note                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org_id`, `community_id`, `id`, `form_id`, `version_id` | I     | foreign keys restrict (version and form)                                                                                                                                                                                                                                                  |
| `reference`                                             | I     | `YYYYMMDD-` plus six characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`; `unique (org_id, community_id, reference)`; retried on conflict inside a savepoint (`tx.savepoint`, as `guardian.ts:119` does), because a unique violation aborts the enclosing transaction (fix of D36)         |
| `token`                                                 | I     | uuid from the client, `unique (org_id, form_id, token)`; random, not personal                                                                                                                                                                                                             |
| `is_minor`                                              | I     | boolean                                                                                                                                                                                                                                                                                   |
| `submitted_at`                                          | I     | timestamptz, from the injected clock                                                                                                                                                                                                                                                      |
| `person_id`                                             | I     | uuid null, foreign key `(org_id, person_id)` to `app.persons`, `on delete restrict`, `not valid`, as `event_rsvps_person_fk` (ADR 0020)                                                                                                                                                   |
| `answers`                                               | C     | bytea null, sealed JSON of the confidential answers (label `forms.submission_answers`)                                                                                                                                                                                                    |
| `answers_restricted`                                    | R     | bytea null, sealed JSON of the restricted answers (label `forms.submission_restricted`)                                                                                                                                                                                                   |
| `child_answers`                                         | R     | bytea null, sealed JSON of every answer of a child, under the submission key (label `forms.child_answers`)                                                                                                                                                                                |
| `submitter_email_bidx`                                  | CB    | bytea null, not unique; community blind index, purpose `forms.submission_email`; index `(org_id, community_id, submitter_email_bidx)`                                                                                                                                                     |
| `submitter_phone_bidx`                                  | CB    | bytea null, not unique; community blind index, purpose `forms.submission_phone`, over the digits after removing spaces, `(`, `)`, `-` and a leading `+` (an exact match only: `+61491570101` and `0491570101` are different values); index `(org_id, community_id, submitter_phone_bidx)` |

Checks: `is_minor = (child_answers is not null)`; when `is_minor`, `answers`, `answers_restricted`, `submitter_email_bidx`, `submitter_phone_bidx` and `person_id` are all null; when not, `answers` is not null (an adult's confidential object is always sealed, even when it is empty), and `answers_restricted` is null unless the form has a restricted field that was answered. Indexes for the inbox: `(org_id, community_id, submitted_at desc, id desc)`, `(org_id, community_id, form_id, submitted_at desc)`, `(org_id, community_id, reference)`.

Nothing the inbox filters, sorts or counts is encrypted (rule 3): form, date, reference, minor flag and the email index are clear columns.

`app.form_submission_keys`

| Column                         | Class | Note                                                                                                                      |
| ------------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------- |
| `org_id`, `community_id`, `id` | I     |                                                                                                                           |
| `submission_id`                | I     | `unique`, composite foreign key to `form_submissions`, **`on delete cascade`** (deleting the submission destroys the key) |
| `wrapped`                      | I     | bytea, the AES-256-GCM envelope of the key, wrapped by the community wrap key (as `community_keys.wrapped` is classed)    |
| `key_version`                  | I     | check = '1'                                                                                                               |
| `parent_key_id`                | I     | the community key id                                                                                                      |

`app.form_recipients`: `org_id`, `community_id`, `id`, `form_id` (I), `user_id` (I, uuid, no foreign key to identity), `created_at` (I); `unique (org_id, form_id, user_id)`.

`app.public_site_origins`: `org_id`, `community_id`, `id` (I), `origin` (I, text, check `^https://[a-z0-9.-]+(:[0-9]+)?$`, up to 200), `created_at` (I); `unique (org_id, community_id, origin)`.

`app.public_rate_limits`: `org_id`, `community_id`, `scope` (I, text), `key_hash` (I, bytea, 32 bytes: a keyed hash, not reversible without the key, not personal data on its own), `window_start` (I), `count` (I, >= 1); primary key `(org_id, community_id, scope, key_hash, window_start)`.

Other changes in the same migration:

- `custom_role_permissions_permission` check constraint recreated with `forms.manage`, `enquiries.view`, `enquiries.export` (the `0039` way).
- `app.purge_deleted_persons` redefined in place (same signature and grants, the `0039` way) to also, before the `persons` delete, `DELETE FROM app.form_submissions` for the purged persons, with `org_id` and `community_id` predicates like every other delete in that function (`0039_events.sql:191-194` does this for RSVPs; the `persons` delete is at `:213`, after them) (their submissions hold their name and email; the foreign key is `restrict`, so the purge must delete them first). A child's submission has no `person_id` and is untouched.
- Recovery note at the end (expand only; the tables are new and unused by the deployed service; a later migration drops them; the permission check is restored without the three keys after deleting any role rows that hold them).

Every new column is added to `module.manifest.ts` `dataClasses` and restated in `domain/manifest.test.ts` in the migration task (the memory rule from PR 58).

Dynamic classes: a field's class lives in the form definition (data, not schema). Tests show every stored answer lands in the sealed object of its field's class, `restricted` never appears in a list, count text, export, print, public read, email or log, and a minor fixture is in every one of those must-fail tests.

Retention (Q6): 24 months from `submitted_at`, deleted by the retention job when it ships (`architecture.md` §12.4 gets the line). Nothing is deleted automatically in this chunk. A contact purge deletes that contact's linked submissions (above). A submission from a deleted but not yet purged contact is not linked (Q5), so it follows the 24-month rule.

## Rules touched

Entitlement: `module.forms` (exists in `packages/contracts/src/entitlements.ts:43`, in the starter plan seed and the runbook lists; nothing checks it yet). Add it to `CAPABILITIES_ENTITLEMENTS` and its strict response shape. `people.directory` is checked for contact saving.

Permissions: `forms.manage`, `enquiries.view`, `enquiries.export` in the catalogue (`modules/core/access/domain/role.ts`), `modules/core/access/db/schema.ts` check list, `packages/policy/src/decide.ts` (`CATALOGUE`, and `content_editor`'s list gets `forms.manage`), `packages/contracts/src/access.ts` (`CAPABILITIES_PERMISSIONS` and the strict response shape), `apps/admin/src/people-access.tsx`, `apps/admin/src/role-labels.ts`, the manifest and their tests.

Audit actions and purposes (registered in `forms/public/index.ts`, ids only): `forms.form.created`, `.updated`, `.published`, `.status_changed`, `.duplicated`, `.deleted`, `.origins_changed`, `forms.permission.denied`, `forms.submission.read`, `forms.submission.read_restricted`, `forms.submission.deleted`, `forms.submissions.exported`, `forms.child_field.viewed`, `forms.child_view.field` (purpose). The public submit writes no audit row (its actor is not a user and the people `created` row already covers a created contact); it records a usage fact `forms.submissions`.

Consent and privacy: the submitter gives details to the parish through its own form; the form page (the island) carries the parish's own privacy notice. Turnstile discloses the visitor's address to Cloudflare, as for giving (ADR 0033 point 5; Cloudflare is already a named subprocessor, so none is added). SES is the named mail subprocessor (ADR 0013). No new subprocessor, vendor or AWS service.

Residency: all processing and storage in `ap-southeast-2`; personal data leaves only to SES (mail, fields: the submitter's own typed address and fixed text) and Cloudflare Turnstile (token and secret only from core).

Children (rule 4 and ADR 0017): see "A child's submission" and Appendix A. Rule 4 as written says a minor's `confidential*` columns are held under the household key; a child's form submission has no person and no household, so this chunk extends rule 4 by an ADR (Appendix A) rather than breaking it.

## Contracts

Public routes (both `surface: "tenant"`, `billing: "exempt"`, fixed paths, no path parameters, so `assertRoutes` needs no change for them):

| Method | Path                                       | Purpose                                     |
| ------ | ------------------------------------------ | ------------------------------------------- |
| GET    | `/v1/public/forms/schema?community=&form=` | schema projection                           |
| POST   | `/v1/public/forms/submissions`             | submit (`largeBody: "forms"`, 65,536 bytes) |

Staff routes (all `POST` with a JSON body and the community slug, `surface: "tenant"`; order: hostname, JSON, session, strict body, entitlement, permission, billing guard, tenant transaction, audit, `no-store`; denials audited as `forms.permission.denied`):

| Path (`/v1/…`)                                                             | Billing                      | Needs                                                         |
| -------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------- |
| `forms/list`                                                               | read                         | `forms.manage`                                                |
| `forms/get`                                                                | read                         | `forms.manage`                                                |
| `forms/create`                                                             | write (`largeBody: "forms"`) | `forms.manage`                                                |
| `forms/save-draft`                                                         | write (`largeBody`)          | `forms.manage`                                                |
| `forms/publish`                                                            | write                        | `forms.manage`                                                |
| `forms/set-status` (active, inactive, archive, restore)                    | write                        | `forms.manage`                                                |
| `forms/duplicate`                                                          | write                        | `forms.manage`                                                |
| `forms/delete`                                                             | write                        | `forms.manage`, plus `enquiries.view` when it has submissions |
| `forms/recipient-candidates`                                               | read                         | `forms.manage`                                                |
| `forms/origins/get`, `forms/origins/save`                                  | read, write                  | `forms.manage`                                                |
| `forms/install-ready-made`                                                 | write                        | `forms.manage`                                                |
| `enquiries/list`, `enquiries/summary`, `enquiries/recent`, `enquiries/get` | read                         | `enquiries.view`                                              |
| `enquiries/export`                                                         | read                         | `enquiries.view` and `enquiries.export`                       |
| `enquiries/delete`                                                         | write                        | `enquiries.view`                                              |
| `enquiries/child-field/view`                                               | read                         | `enquiries.view`, `community_admin`, fresh second factor      |

That is 21 routes. They are added to `apps/api/src/__snapshots__/production-routes.txt`, the `PUBLIC_ROUTES` set in `second-factor-gate.integration.test.ts` (the two public ones only), `index.test.ts` billing markings, `gate.test.ts` (the `largeBody` kind and the public preflight), `server.test.ts`, `billing-guard.integration.test.ts`, and `route-seams.test.ts`.

Contracts first: `packages/contracts/src/forms.ts` (new, `./forms` export) holds every body and response as a strict Zod object and the public allow-list item. Public bodies use snake_case, staff bodies camelCase with `communitySlug` (the Events convention).

Manifest: `module.manifest.ts` declares `key: "forms"`, `requires: ["core.usage", "core.people", "core.access"]`, `features: ["module.forms"]`, the three permissions, every column's class. No website declaration in this chunk: the island `forms.embed` is declared by C5 when it ships (the giving manifest test pins collections only; declaring an island that does not exist would be a lie). The write the island will make is this route; this spec names it.

Port changes: forms defines `FormContactPort`, `FormMailPort` (two methods), `FormClock`, `FormSealer` (the community key session of §"The per-submission key": seal, open, blind, and the child key), `FormRecipientPort` and `FormDeferred` (`run(fn)`, implemented by `apps/api/src/deferred.ts`). `server.ts` gains the drain on SIGTERM. All implemented in `apps/api` over people, identity and access public exports (the engagement `EventRsvpPeoplePort` pattern). The forms module imports no other module's internals.

Environment: `PUBLIC_RATE_LIMIT_KEY` and `FORM_MAIL_ENABLED` are new optional variables in `apps/api/src/env.ts`. `ServiceOverrides` gains `verifyTurnstile`, `formNoticeMail` and `formConfirmationMail`; the local stack passes them and a mail sink entry for each, so `pnpm dev:local` and the proof harness can submit with a fake verifier.

Public-submit kit (for the RSVP chunk): `apps/api/src/public-submit-kit.ts` holds the shared steps (hostname check, JSON parse, config check, Turnstile, `resolvePublicTarget` with its tracer, the keyed-hash limiter call, CORS headers, the uniform answers). `modules/features/forms/public/index.ts` exports the limiter and the origin reader. The RSVP route is `engagement`'s and `apps/api`'s to write; it imports the kit and the forms public export, not forms internals.

Wiring lists a new module must update (all in the plan's Task 0): `pnpm-workspace.yaml`; `apps/api/package.json`; `apps/api/tsconfig.json` references; `apps/api/Dockerfile` build filter (line 8: `--filter @community-hub/forms`); `turbo.json` (`@community-hub/forms#test` depending on `@community-hub/giving#test`); `packages/db/drizzle.schema.ts`; `packages/contracts/package.json` exports; `pnpm-lock.yaml`; `apps/api/src/index.ts` (imports, `BoundServices`, `bindServices`, `buildRoutes`); `apps/api/src/env.ts`; `.gitleaksignore` only if a fixture needs it (fixtures are written not to).

## Risks

- **Tenancy on a signed-out write.** The tenant scope comes from the community uuid in the body, looked up in the platform role, never from a header or a client-chosen org. Mitigations: RLS and FORCE RLS on every table; composite community-scoped foreign keys; every repository call opens `withAppTransaction` with the resolved scope; two-organisation and two-community isolation tests on every table and every route (pins 1 to 9).
- **A child's data in the wrong place.** Mitigation: one code path that takes a child's answers to one sealed blob; check constraints; must-fail tests with a minor fixture for list, summary, recent, export, print data, mail, logs, public read and the contact port; the View is the only opener (a boundary test, pin 41, as people's pin 41).
- **Personal data in logs or errors.** The gate logs only the pattern, status and request id; the new routes log the pattern only; mail adapters log error class only. A sentinel name, email and phone go through every route and every mail path, and the test greps every captured log line, error message and mail body (pins 47 to 50).
- **Mail abuse.** Confirmation goes to one chosen field, adults only, fixed text, 3 per hour per address, off in production until A3.
- **Spam filling storage.** Turnstile, the limiter, the 64 KiB body cap, the 48 KiB answers cap and the 10,000 cap per form. The gateway's shared 10 requests a second POST bucket (`main.tf:136-143` and `:286-293`) is not per client: a flood of public submits can starve staff writes in every community. Q2 asks the project owner to give public submits their own limit; until then this is a known residual, named in the PR.
- **Timing differences** between "unknown community" and "known but not available" (see uniformity). Residual named above.
- **A deleted contact's older submissions** stay (not linked) until the 24-month rule; a person who asks for erasure may need those found by email and deleted by staff (the email and phone indexes support that). Named residual.
- **KMS cost**: one `Decrypt` per request (the "KMS calls" table), not per row, and KMS availability makes submit unavailable (503), by design. The first request of a community with no key also makes a `GenerateDataKey`.
- **Work after the answer is lost on a crash.** The contact link and both mails are not retried (Work after the answer, Residual).
- **A dropped job.** A job dropped beyond 100 waiting loses its staff notice, its confirmation and its contact link. The enquiry is in the inbox, a `deferred_dropped` line (class only) is logged, and this is accepted.
- **Connection pool and KMS inside the submit transaction.** The API's database pool has 4 connections (`packages/db/src/plaintext.ts`, `connections.ts`), and the submit holds one for its whole transaction, including the one KMS `Decrypt` (a network call). Public traffic is limited per address (10 a minute), but many addresses together, or a slow KMS, can hold all four and delay staff requests. Mitigations: the deferred work is bounded to 2 jobs and never holds a connection while mailing; the number of concurrent public submits is not separately capped here (named residual; lane A may add a gateway limit, Q2).
- **Unknown targets skip the limiter.** A public read or submit for a community that does not exist has no community to count under, so it is not limited. Each costs one Turnstile call (submit) or one platform lookup (read) and no KMS call, and the identical 404 gives nothing away. Named residual.
- **The age rule's two blind spots.** A date wrongly marked `other` by whoever built the form, and a child's details typed in free text by a visitor who answered No, are not caught. The builder asks for `dateKind` with no default to keep the first rare; the second cannot be detected.
- **Shutdown drain is bounded.** A drain limit that passes loses the unfinished deferred work. The container's `stopTimeout` is 30 seconds (`infra/modules/aws-ingress/main.tf:469`) and `server.ts` force-closes connections 25 seconds after SIGTERM, so the drain ends and the process exits at most 28 seconds after SIGTERM (`DRAIN_DEADLINE_AFTER_SIGTERM_MS = 28_000`). No infrastructure change is needed.
- **Backups** hold a destroyed key's wrapped blob until backups expire, like every deletion in the product; the key destruction is therefore logical erasure from the live system (ADR text says so).
- **Old versions** keep their questions for as long as submissions point to them. A question staff later regret collecting stays visible in the old version's detail until those submissions are deleted. Staff can delete submissions; there is no redaction.
- **A suspended community cannot delete an enquiry** until reactivated (delete is a write). Support's Remove text has a billing exemption for exactly this kind of remedy (ADR 0032 O5). Listed as C3 for the chunk owner.
- **Origin enforcement is not authentication.** The `Origin` header is forged easily outside a browser. The check protects browsers and stops accidental cross-site embedding; Turnstile and the limiter are the abuse controls.

## Laravel parity

Source: the Laravel inventory, section 9 (commit d4ddcf41). Each row is kept, changed (why, who decided) or dropped. Rows marked **(O#)** are listed in "Open for the project owner"; a changed or dropped row without a mark is covered by Q1 to Q6, D1 to D4 or the approved decisions in the record (the cover is named in the row). The file field (rows 23, 37, 38) is covered by D1 and Q1a, and the ADR by Q1.

| #        | Laravel                                                                                                                                                                                   | Verdict                                                                                                                                                                                                                                                                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1        | Forms list: search, status filter, counts, per-row response count                                                                                                                         | Kept. Counts now cover all forms, the Inactive filter works (fixes of D8). The Creator filter, the creator column and the fake "+2 this month" are dropped (dead in Laravel). **(O6)**                                                                                                                                                            |
| 2        | Create form (title, description, fields, contact flag, slug from title, unique-title error)                                                                                               | Kept. Slug is set once and never changes with the title (fix of B10).                                                                                                                                                                                                                                                                             |
| 3        | Edit with rename that changes the slug and redirects                                                                                                                                      | Changed: rename keeps the slug (fix of B10). No reserved-slug problem because the public path takes the slug as a query value.                                                                                                                                                                                                                    |
| 4        | Delete with confirm; cascades responses                                                                                                                                                   | Kept. Dialog names the submission count, deletes children's keys, audited (fix of "warn").                                                                                                                                                                                                                                                        |
| 5        | Duplicate ("(Copy)", numbered, copies fields)                                                                                                                                             | Kept. Always a non-public draft; copies the contact switch (fix of B1).                                                                                                                                                                                                                                                                           |
| 6        | Active toggle on the list                                                                                                                                                                 | Kept as the Active switch (`active`/`inactive`).                                                                                                                                                                                                                                                                                                  |
| 7        | Status draft, published, archived plus `is_active`                                                                                                                                        | Changed: one four-state model, Archive exposed (fix of B2, B13, D2).                                                                                                                                                                                                                                                                              |
| 8        | Public URL `/forms/{slug}`, copy link, open                                                                                                                                               | Changed: core serves data; the page is the C5 island on the parish site. The list offers "Copy form key". **(O6)**                                                                                                                                                                                                                                |
| 9        | Admin preview of the unsaved builder via a public session route                                                                                                                           | Changed: preview renders in the admin, authenticated, in memory; the public preview routes are dropped (S5). **(O6)**                                                                                                                                                                                                                             |
| 10       | Per-form responses dashboard                                                                                                                                                              | Changed: the Enquiries list filtered to a form replaces it; paginated; the dead Settings tab dropped. **(O6)**                                                                                                                                                                                                                                    |
| 11       | Module and permission gating; developer-only delete                                                                                                                                       | Changed: `module.forms` plus three permissions (D2); delete by `enquiries.view` (Q6 "staff can delete one sooner"). Covered by D2, Q6.                                                                                                                                                                                                            |
| 12       | Field type: title                                                                                                                                                                         | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 13       | name (first and last)                                                                                                                                                                     | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 14 to 18 | text, email, phone, textarea, date                                                                                                                                                        | Kept, with server validation (Table of field types).                                                                                                                                                                                                                                                                                              |
| 19       | dropdown                                                                                                                                                                                  | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 20       | radio                                                                                                                                                                                     | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 21       | checkbox (multi, or single boolean)                                                                                                                                                       | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 22       | consent                                                                                                                                                                                   | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 23       | file                                                                                                                                                                                      | **Dropped from this chunk, kept for the uploads row** (D1, chunk owner; Q1a presupposes the follow-up).                                                                                                                                                                                                                                           |
| 24       | section (1 to 4 columns, tablet and mobile columns, direction, no nesting)                                                                                                                | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 25       | repeater (columns text, number, dropdown, date; rows)                                                                                                                                     | Kept, with caps (20 rows, 8 columns).                                                                                                                                                                                                                                                                                                             |
| 26       | Per-field options, reorder up and down, duplicate, delete, drag from palette                                                                                                              | Kept except drag: Move up and Move down buttons only, no drag library (decisions.md; design-system SortableList keyboard rule). Palette click appends.                                                                                                                                                                                            |
| 27       | Form settings: contact flag only; not present: slug edit, confirmation message, redirect, recipients, steps, conditional logic, limits, close date, captcha, validation rules, file rules | Contact flag kept and honoured (Q5). Added (not Laravel): confirmation message, staff recipients (D3), confirmation email field, Turnstile (platform). Conditional logic: own row (Q3). Redirect, steps, limits, close date, min and max rules: not in Laravel, not built.                                                                        |
| 28       | Builder feedback (save flash, title required, title-conflict error)                                                                                                                       | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 29       | Public page in the site template                                                                                                                                                          | Changed: C5 island; core's projection carries `width` and the layout. **(O6)**                                                                                                                                                                                                                                                                    |
| 30       | Client validation (required, email, inline errors)                                                                                                                                        | Kept in the island (C5). Changed: the server now validates everything.                                                                                                                                                                                                                                                                            |
| 31       | Submit via fetch with loading, success panel, error                                                                                                                                       | Kept. Changed: per-form confirmation message (fix).                                                                                                                                                                                                                                                                                               |
| 32       | Template forms by fixed slugs `contact`, `enquire`, `newsletter`                                                                                                                          | Changed: ready-made `contact` and `prayer-mass-request` are installed; `enquire` and `newsletter` are not seeded in Laravel either and are not built. **(O6)**                                                                                                                                                                                    |
| 33       | `form-selector` page element and `[form]` shortcode (both dead)                                                                                                                           | Dropped (dead in Laravel). The page-builder embed is C5. **(O6)**                                                                                                                                                                                                                                                                                 |
| 34       | Submission API (web, v1, legacy) and the mobile form-details endpoint                                                                                                                     | Changed: one public submit and one schema read. The legacy twin and the mobile card are A10's (roadmap "Mobile home CMS"). **(O6)**                                                                                                                                                                                                               |
| 35       | Feature-disabled behaviour                                                                                                                                                                | Changed: uniform bare 404 for every refusal (S5, Q2 posture).                                                                                                                                                                                                                                                                                     |
| 36       | Raw JSON plus `ABC-HHMMSS` reference                                                                                                                                                      | Changed: validated keys only; date-qualified unique reference (fix).                                                                                                                                                                                                                                                                              |
| 37       | File uploads, allowed types, 40-character names, 422 and 500 refusals, nothing saved on failure                                                                                           | Deferred with row 23.                                                                                                                                                                                                                                                                                                                             |
| 38       | Staff-only upload serving                                                                                                                                                                 | Deferred with row 23; Q1a binds it.                                                                                                                                                                                                                                                                                                               |
| 39       | Contact capture by label heuristics, always on, fill-only update                                                                                                                          | Changed: honours the switch (Q5); links and never changes (Q5); explicit mapping per field replaces label guessing (fix of B6); a contact needs a given name, a family name and an email or phone. **(O2)**                                                                                                                                       |
| 40       | Observer: contact activity entry and newsletter unsubscribe clearing                                                                                                                      | Dropped here. The contact timeline entry "Submitted form" needs a new activity kind and a people migration; the newsletter clearing is an abuse vector (S4) and returns, if at all, with Broadcast Messages (A3). **(O4)**                                                                                                                        |
| 41       | Staff notification email: recipients from General Settings, all fields, reply-to submitter                                                                                                | Changed: form name and a sign-in link only (Q4); recipients per form (D3); no reply-to; SES only (the Brevo path is dropped); off in production until A3. **(O3)**                                                                                                                                                                                |
| 42       | Submitter confirmation to the first email-like value                                                                                                                                      | Changed: only the form's chosen email field, fixed wording, rate limited, adults only (Q4, Q1c).                                                                                                                                                                                                                                                  |
| 43       | Contact and email failures never fail the submission                                                                                                                                      | Kept.                                                                                                                                                                                                                                                                                                                                             |
| 44       | Module toggle and `is_active` gate                                                                                                                                                        | Kept (entitlement and Active).                                                                                                                                                                                                                                                                                                                    |
| 45       | Enquiries list: newest first, 15 per page, columns, counts                                                                                                                                | Kept; 25 per page, cursor pagination. Counts in the community's day. Laravel's Source column is the Form column here, because every row is a form.                                                                                                                                                                                                |
| 46       | Search by name, email, phone, ref, form title; date range; source filter; all on the current page only                                                                                    | Changed: server-side over all rows (fix of B5). Laravel's source filter is the Form filter, because every row is a form. Search is now reference prefix, exact email or exact phone (blind indexes); search by name, by part of an address or number, or by form title text over answers is impossible on encrypted answers (§1 rule 3). **(O5)** |
| 47       | Row actions: view; delete (developer only)                                                                                                                                                | Kept. Delete by `enquiries.view` (Q6).                                                                                                                                                                                                                                                                                                            |
| 48       | Export CSV: current page, no formula guard                                                                                                                                                | Changed: whole filtered set up to 5,000, formula-safe (`toCsv`), never restricted fields or child rows (Q1).                                                                                                                                                                                                                                      |
| 49       | Submission detail from the current form definition                                                                                                                                        | Changed: from the stored version (D4); unknown data cannot exist.                                                                                                                                                                                                                                                                                 |
| 50       | Print view with a hard-coded parish logo and name                                                                                                                                         | Changed: community name only until A10 brings branding. **(O6)**                                                                                                                                                                                                                                                                                  |
| 51       | Name, email, phone derived by label heuristics                                                                                                                                            | Changed with row 39: from the mapped fields.                                                                                                                                                                                                                                                                                                      |
| 52       | System forms feeding Enquiries (contact us, event RSVP, membership purchase, volunteer application)                                                                                       | Contact Us kept as a ready-made form. Event RSVP records come with the next chunk; membership purchase and volunteer application come with their own rows. **(O6)**                                                                                                                                                                               |
| 53       | Read or unread, status, assignment, notes, bulk delete: none                                                                                                                              | None built (gap kept, as in Laravel).                                                                                                                                                                                                                                                                                                             |
| 54       | Permission asymmetry list versus detail                                                                                                                                                   | Fixed: one `enquiries.view` for both.                                                                                                                                                                                                                                                                                                             |
| 55       | `parish:request-form` command (Prayer and Mass)                                                                                                                                           | Kept as the ready-made form installed from the admin; the mobile card is A10's.                                                                                                                                                                                                                                                                   |
| 56       | Mobile card attaches a form; app fetches the form by id and submits                                                                                                                       | A10, using this chunk's submit code.                                                                                                                                                                                                                                                                                                              |
| 57       | Contact Us: template page, legacy native `/contact/submit`                                                                                                                                | Contact Us is the ready-made form; the unused native route is dropped (no caller in Laravel). **(O6)**                                                                                                                                                                                                                                            |
| 58       | Contact page content settings                                                                                                                                                             | Separate feature, not here.                                                                                                                                                                                                                                                                                                                       |
| 59       | Volunteer application mirror into Enquiries                                                                                                                                               | Not here (see row 52). **(O6)**                                                                                                                                                                                                                                                                                                                   |
| 60       | No rate limit, CSRF or captcha on web submit                                                                                                                                              | Replaced: Turnstile, keyed-hash limiter, origin check (Q2).                                                                                                                                                                                                                                                                                       |
| 61       | Logging of payloads                                                                                                                                                                       | Fixed: nothing personal is logged.                                                                                                                                                                                                                                                                                                                |
| 62       | Tests that define current expectations                                                                                                                                                    | Their intent (upload access and refusal, Prayer and Mass form shape and submission, resolver, legacy route parity) is carried by new tests; upload tests wait for the uploads row.                                                                                                                                                                |

## Out-of-band

**Legal and policy.** The privacy notice for a parish's public form is the parish's; this chunk adds a line to the confirmation text only. A child's submission is the first personal data held under a key that is not a household key, which is an ADR-level change (Appendix A). No new subprocessor.

**Architecture change.** `architecture.md` gets: a Forms paragraph in §12.2.1, a child-submission paragraph in §12.3, a retention line in §12.4, the §9 row, the §15.2 and §15.5 island note, the §17 public-write note (a separate public limit is the project owner's). AGENTS.md §1 rule 4 gets one sentence (Appendix A). A new ADR `docs/adr/0034-child-form-submissions.md`.

**Cost.** No resource billed by the hour or month. KMS: one `Decrypt` per request that seals or opens (the "KMS calls" table). Mail: SES per message, staging only until A3.

**Staging.** This chunk does not unpark staging. The milestone proof that will cover it is the next one (lane A), after Abdus schedules the Turnstile secret, `PUBLIC_RATE_LIMIT_KEY`, the gateway origin change and a separate public submit limit (Q2). The PR body names the proof.

**One pull request.** The chunk owner's rule is that line count is not a reason to split. The one-pull-request exception to AGENTS.md §3 (more than one module: `forms`, `core/people`, `crypto`, `ui`, `admin`, `api`) is recorded here, as Events did; the plan has 17 tasks, one commit each.

**Sensitivity and review.** Sensitive: tenancy, children's data, encryption, personal data. Second review by the owner's assistant when the PR opens, on a model that differs from the implementer's and the reviewer's (AGENTS.md §2; memory: strict model separation).

### Decisions record

Project owner, approved 2026-12-15, Q1 to Q6 as recommended in `abdus-questions.md`, with these binding notes:

- Q1: a child's submission creates no contact; it is sealed under its own key; staff see form name, date and "Child's submission"; only a Community Admin opens it, one field at a time, with a fresh second factor and an audit row; never exported, printed or emailed.
- Q1a: attachments on a child's submission open for `community_admin` only, never for general forms staff (binds the uploads follow-up; recorded in its roadmap row).
- Q1b: each submission's key is wrapped locally; no KMS call per public submit (see "KMS calls" and O1, decided).
- Q1c: no confirmation email when a submission is marked under 18.
- Q2: build and test without the live secrets and gateway changes. The project owner schedules the Turnstile secret, the rate-limit secret, a separate public submit limit and public-route origin handling before the staging proof. ADMIN_ORIGIN and OPS_ORIGIN stay strict on authenticated cookie routes.
- Q3: conditional logic is its own roadmap row after launch.
- Q4: staff email carries the form name and a sign-in link, no answers; the confirmation goes only to the form's chosen email field, fixed wording, no answers, rate limited; both off in production until A3.
- Q5: the contact switch works (default on); a match links to the existing contact and never changes it; matching never reveals to the public caller that a contact exists and never revives or links a deleted contact or a minor.
- Q6: 24 months, deleted by the retention job when it ships; staff can delete sooner.

Chunk owner, **confirmed 2026-12-15** (unchanged from the orchestrator's recommendations):

- D1: no uploads in this chunk, no file field in the builder; a roadmap row for uploads follows directly.
- D2: three permissions (manage forms, view enquiries, export enquiries); `org_owner`, `org_admin`, `community_admin` hold all; `content_editor` holds manage only; `staff` holds none.
- D3: staff recipients chosen per form from that community's members who can view enquiries; user ids stored, no addresses; permission and membership re-checked at send time.
- D4: each submission keeps the version of the questions it answered.

Project owner, second approval, 2026-12-15: O1 to O6 approved as recommended, with two notes: the email and phone blind indexes stay null on a child's submission (is_minor = true); staff notice stores recipient user ids, never addresses, and checks active membership and permission before sending. Both are designed in.

Where the code contradicts `decisions.md` (both are also in the final report): (a) Q1b, "no KMS call per public submit": the code cannot meet it literally; the true count is one `Decrypt` per request (see "KMS calls" and O1); (b) the default "foreign keys are community-scoped": the link to `app.persons` is `(org_id, person_id)` only, because `persons` has no community-scoped unique key and none is added (the `event_rsvps_person_fk` precedent, ADR 0020); row level security still isolates it; every other foreign key is composite and community-scoped.

Orchestrator defaults carried into this spec: server validation against the stored published version with unknown keys refused; one identical answer for everything not available; the public schema is an allow-list projection; under-18 asked on every form, a date of birth under 18 forces yes, failure is closed; encrypted answers with clear filter columns; the contact switch; adults only; a contact failure never changes the answer; the client token with `org_id`-first unique key; unique keys start with `org_id`; mail failure never fails a submit; production switch off until A3; server-side filter, counts and export; ready-made Contact Us and Prayer and Mass; 24 months; recent read for B9b; no new dependency; Move up and Move down.

Also decided (covered by Q1, Q1a and the approved ADR, so not open): the file field and uploaded files wait for the uploads row, which records Q1a (parity 23, 37, 38); the ADR in Appendix A, including its one-sentence amendment of AGENTS.md §1 rule 4, is the decision of Q1 written out.

For the chunk owner, to see at approval (C1 to C8 were decided by this spec and accepted as written by the orchestrator's review of rev 1; they are not covered by D1 to D4):

- C1. Permission keys are `forms.manage`, `enquiries.view`, `enquiries.export`; deleting an enquiry needs `enquiries.view`; deleting a form with submissions needs `forms.manage` and `enquiries.view`.
- C2. The four-state form status and the retired version rule.
- C3. A suspended or read-only community cannot delete an enquiry (a write), unlike support's Remove text.
- C4. Limits: 60 fields, 10 submits a minute per address, 3 confirmations an hour per address, 10,000 stored submissions per form, 48 KiB answers, 64 KiB body.
- C5. Website addresses live in `app.public_site_origins` owned by `forms`, edited in Forms.
- C6. Without an `Origin` header a request is not refused for that reason.
- C7. Ready-made forms install as `inactive`.
- C8. The enquiry reference is returned to the visitor in the 201.

### Open for the project owner

None. The project owner (Abdus) approved O1 to O6 as recommended on 2026-12-15 (see the decisions record), with two notes, both already designed in. The six items stay below, as decided, so the PR and the roadmap can cite them.

- **O1 (Q1b, the true KMS count). Decided.** Every request makes one KMS `Decrypt` to open the community key (a public submit before its answer; a list page or an export once, not per row; the child View once). There is no cache. One `Decrypt` per request is accepted, the same cost as a giving webhook or a support request. An in-process cache of the unwrapped organisation root would be a key-handling change needing its own decision.
- **O2 (parity 39, 51). Decided.** Contact saving changes: an explicit mapping per field replaces label guessing; a contact needs a given name, a family name and an email or phone (Laravel made one from an email or phone alone, named "Form Submission"); the work runs after the answer and is not retried. Note: the email and phone blind indexes stay null on a child's submission (designed in: "Contact indexes" and the child path).
- **O3 (parity 41). Decided.** The staff recipient list is per form (D3), not General Settings' `form_notification_emails` with a `general_email` fallback; a form with no recipients sends no staff email. A10 may add a community default later. Note: store recipient user ids, never addresses; check active membership and permission before sending (designed in: "Who gets the staff notice" and the Mail section).
- **O4 (parity 40). Decided.** The contact timeline entry "Submitted form" is a follow-up row on Contact Details (a new activity kind and a people migration); the newsletter unsubscribe-clearing observer is dropped and replaced by double opt-in with Broadcast Messages (A3).
- **O5 (parity 46). Decided.** Search is reference prefix, exact email or exact phone; search over name, part of an address and form-title text is impossible once answers are encrypted.
- **O6 (parity 8, 9, 10, 29, 32, 33, 34, 50, 52, 57, 59: dead or moved). Decided.** Dropped as dead or insecure: the public preview routes and session writer, the `[form]` shortcode, the page-builder form element, the unused `POST /contact/submit`, the per-form dashboard's Settings tab, the Creator filter and the fake "+2 this month", the unseeded `enquire` and `newsletter` forms. Moved: the public page and the mobile and legacy submit endpoints to C5 and A10; event RSVP, membership purchase and volunteer application records to their own rows; print shows the community name until A10 brings branding.

### To do for lane A (not a question)

Items the project owner schedules before the staging proof (Q2): `TURNSTILE_SECRET`, `PUBLIC_RATE_LIMIT_KEY`, `FORM_MAIL_ENABLED` for staging, the gateway CORS for the two public paths, and a separate throttle for them.

### Not verified

- API Gateway's behaviour when both the gateway CORS configuration and the backend send CORS headers (the spec assumes the project owner's Q2 change lets the backend's headers through).
- The exact text and fields of Laravel's mobile app forms (its code is not in the tree).
- That `buildRoutes`, `route-seams.test.ts` and `billing-guard.integration.test.ts` need exactly the edits listed (taken from the recon and the Events plan, not opened line by line).
- How `readUserEmails` uses KMS (identity-side; no count is claimed).
- The behaviour of `normalisePhone` beyond `person.ts:133-139` (read) and of the other normalisers (assumed as `createPerson` uses them).
- The admin files `nav.tsx` and `shell.tsx` branches for the two labels (opened only to the extent that `labels.ts` has both labels and `entitlementMap` has neither).

## Appendix A: ADR text, "A child's form submission is sealed under its own key"

File: `docs/adr/0034-child-form-submissions.md` (written in the plan's last task).

```
# ADR 0034: A child's form submission is sealed under its own key

- Status: proposed (the project owner approved the decision as Q1 on 2026-12-15; this text is recorded at merge)
- Date: 2026-12-15
- Spec: docs/specs/2026-12-15-forms-enquiries.md
- Plan: docs/plans/2026-12-15-forms-enquiries.md
- Related: ADR 0005 (field envelope), ADR 0017 (children's data access), ADR 0020 (contact deletion), ADR 0021 (family deletion), ADR 0032 (support request text)
- Amends: AGENTS.md section 1 rule 4 (one sentence); architecture 12.1, 12.3, 12.4

## Context

AGENTS.md rule 4 holds a minor's confidential columns under the household key. A public form submission about a child has no person record and no household: the visitor is a stranger, and the product creates no contact for a child (project owner, 2026-12-06). ADR 0021 forbids erasing a household that has a minor, so the household key cannot be the erasure mechanism for a submission. Free text may also hold a child's name, health or other details.

## Decision

1. A submission is a child's submission when the visitor says it is about someone under 18, or a date of birth field shows under 18. The server decides and a failure is closed.
2. A child's submission is sealed as one object under a key made for that submission alone. The key is generated in the submit transaction, wrapped under the community wrap key with AES-256-GCM (`generateAndWrap`, wrap kind `submission`, bound to the submission id, key id and parent key id), and stored as a blob in `app.form_submission_keys`. No KMS data-key call is made for it. The 32-byte root exists in memory only inside the wrap call and is zeroed.
3. Who reads. Only a user holding the `community_admin` role in that community, one field at a time, with a fresh second factor for each field, and one audit row per field (ids only). Staff with `enquiries.view` see the form name, the date, the reference and "Child's submission". No other staff role, no operator, no support grant and no break-glass reads it. Attachments, when they exist, follow the same rule (Q1a).
4. Never exported, printed, emailed, logged, put in a count other than a row count, shown on the Dashboard, matched to a contact, indexed or searched. No confirmation email is sent for it.
5. Erasure. Deleting the submission deletes its key row in the same statement set (foreign key `on delete cascade`). After commit the sealed blob cannot be opened by anyone. Database backups hold the wrapped key until they expire, as they hold every deleted row. The 24-month retention job, when it ships, deletes the submission the same way.
6. How this fits rule 4. Rule 4 protects a person's columns with the household key because a child belongs to a household. A form submission about a child belongs to no household and creates no person, so the household key is unavailable. The submission key is the equivalent: a key scoped to the smallest unit that exists, destroyed with that unit. Rule 4 gains: "A minor's details in a public form submission are held under that submission's own key and read only by a Community Admin (ADR 0034)."
7. Residency is unchanged: stored and processed in ap-southeast-2.

## Consequences

- A new wrap kind in packages/crypto, two people functions, one table.
- A Community Admin who is also the only person who can open a child's submission is a single point of failure for reading it; deletion remains available to `enquiries.view` holders.
- The wrapped key is protected by the community wrap key: whoever can open the community key can open a child's submission. The per-submission key makes erasure and scoping exact, not the cryptographic strength greater.
- One KMS Decrypt per request to open the community key, through a session that opens it once.

## Alternatives

- Seal under the community key with the same access rules: simpler, weaker erasure (the blob is erased only by deleting the row).
- Refuse submissions about children: simplest, changes the project owner's 2026-12-06 decision.
- Create a household per submission: collides with ADR 0021 (a household with a minor is never purged) and invents a family that does not exist.
```
