# Spec: Certifications (A10d3c)

Slug: certifications
Status: approved (2026-12-19, Abdus Salam)
Architecture refs: §1 rules 1, 2, 3, 4, 5; §11.1 (member sessions); §12.1 (classification); §12.2.1 (encrypted fields); §12.3 (minors); §13.3 (the member flow); §13.6 (compatibility); §17 (API); ADR 0017 (children's data access), ADR 0035 (child form submissions), ADR 0039 (member sessions), ADR 0040 (member self-deletion), ADR 0041 (community hostnames); new ADR 0042 (certificate requests); owner decisions 2026-12-19 (Certifications moves to lane A; PDFs on private short-lived links; cancel deletes); owner decisions asked with this spec (ADR 0042; dropping on-demand create; 24-month retention)

## Problem

A parishioner using the installed Parish Hub app (`parish-hub-au`) cannot ask their parish for a certificate or letter (a baptismal certificate for a school enrolment, a marriage certificate, a sponsorship letter), see what they asked for, cancel it, or download the issued PDF. Staff have no screen to work those requests. Laravel answers three app calls and has a staff Certifications screen; core has neither.

- `POST /api/mobile-app/certificate-request`
- `GET /api/mobile-app/certificate-history`
- `DELETE /api/mobile-app/certificate-requests/{id}`

The installed app calls the unversioned paths. Laravel also registers each under `/api/v1/`. Both are served here, as in A10d2 and A10d3a.

A request is very often about a child: a parent asks for their child's baptismal certificate. Laravel stores the child's name as plain text, shows it to every staff member with Family Records access, and serves the issued PDF from a public, unsigned URL that stays reachable after the account is deleted. Core keeps the feature and fixes those three things.

## Scope

In:

- The `records` feature module named in the architecture's module tree (`modules/features/records`, "records, certificates, certificate requests"), holding for now only two tables, `app.certificate_requests` and `app.certificate_request_keys` (migration 0056).
- The three app calls above on community hosts, at `/api` and `/api/v1`, for a member token bound to that community (ADR 0039, ADR 0041).
- The staff Certifications screen in the admin app, and its API under `/v1/certifications/`.
- A new permission, `certifications.manage`, in the custom-role catalogue, and so in the `community_admin`, `org_owner` and `org_admin` bundles, which hold the whole catalogue.
- A new file purpose, `certificate_pdf` (PDF, at most 10 MB), in the private bucket and in the `app.files` purpose checks. No public copy is ever made: `publishCopy` has no purpose check today, so the refusal for `certificate_pdf` is new code that lands in the same task as the purpose, before any route accepts it.
- Deleting a contact deletes their certificate requests and removes their PDFs: self-deletion (ADR 0040) and the 720-hour contact purge (ADR 0020). The family purge (ADR 0021) deletes no contact and is unchanged.
- ADR 0042, and the rule 4 sentence it adds to `AGENTS.md` and `architecture.md`.

Out:

- Notifications to the requester when a status changes. Laravel sends none. The installed app's line "You will receive notifications about your status." stays untrue, as it is in Laravel; A3 (push) may add one later.
- Staff "on-demand" creation (`POST /dashboard/certifications`). No Laravel screen calls it. Dropped, see Laravel parity.
- Generating certificates from templates. Laravel has none; staff upload a PDF they made elsewhere.
- Family members in the app (A10d3b) and a guest route. A request is always made by a signed-in parishioner.
- The app's own `getCertificateTypes` list, which no screen uses.
- Parish records and certificates themselves (lane B's B10 Records). They join the `records` module later; this chunk adds only certificate requests to it.

## Behaviour

### Who is the requester

The requester is the member's linked contact in the community the host names (`memberAccess` gives `personId`). A blocked or missing contact answers as Laravel answers an unknown user: 401 `{"success":false,"message":"Unauthorized"}`. Every request belongs to that contact and to the member's account. History and cancel match on the contact, never on an email address.

### Whether a request is about a child

The server decides, and a failure is closed (as ADR 0035 point 1). The app sends only a name, `person`. A request is an **adult's request** only when all of these hold:

- the requester is not a minor;
- `person`, normalised (Unicode NFC, trimmed, inner whitespace collapsed, case-folded), equals the normalised display name (given name and family name, both clear `internal` columns for an adult) of the requester, or of another adult in the requester's household with `deleted_at` null and `is_minor` false;
- the requester's household has no minor (any person in it with `is_minor` true, hidden or not, counted on the clear column; no name is read). When the family has a child, every request from that family is a child's request, so the server never needs to compare a name with a child's.

The app fills `person` from a picker: the family members the app knows of, or, when it knows none, the signed-in user's own name as the app holds it (or the part of their email before the `@` when the app has no name). Until A10d3b serves family members, that is the member's name from sign-in, which core returns from the same contact. If the two still differ (an edited profile name, or the email fallback), the request is sealed as a child's: the failure is closed and a Community Admin reads it.

Every other request is a **child's request**, including a name nobody recognises. A spouse's marriage certificate is an adult's request when the spouse is in the family and the family has no child; a name typed for someone outside the family is sealed as a child's. A parent's own certificate in a family with a child is sealed too: staff still see and work the request, and a Community Admin reads its details. The flag is stored as the clear `internal` column `is_child` and never changes.

### App: request a certificate

`POST /mobile-app/certificate-request` (and `/api/v1/...`).

1. The member token is checked as in A10d3a: `readSession` with `kinds: ["member"]`, bound to this community. No token, a wrong token or a token for another community: 401 `{"message":"Unauthenticated."}` (the compat router's shape, as A10d3a).
2. Rate limit `member.certificate`: 10 a minute per member and community (`limiterHash(key, communityId, userId)`). Over: 429.
3. The community must hold `mobile.listing` and `people.households`. Without them: 404 `{"success":false,"message":"Certificate requests are not available."}`.
4. Body, validated as Laravel validates it:
   - `documentType`: required, one of the six values the installed app offers: `Baptismal Certificate`, `Confirmation Certificate`, `Marriage Certificate`, `First Communion Certificate`, `Sponsorship Letter`, `Other`. Laravel accepts any string up to 255 characters; a fixed list keeps a child's name out of a field staff see on every row;
   - `person`: required string, 1 to 255 characters after trimming, no control characters;
   - `purpose`: optional, null or a string of at most 2000 characters, no control characters except line breaks. Laravel answers 500 when it is missing; core accepts it missing.
   - `delivery`: required, `EMAIL` or `PICKUP`.
   - Anything else in the body is ignored, including `email`.
   - Failure (`documentType` outside the list answers `The selected document type is invalid.`): 422 `{"success":false,"message":"Validation error","errors":{"<field>":["<message>"]}}`, Laravel's messages (`The document type field is required.` and so on).
5. The member's contact is resolved. Blocked or none: 401 `{"success":false,"message":"Unauthorized"}`.
6. One transaction: the child decision above, then the row is inserted with status `PENDING`, `estimated_days` 5 and a reference `REQ-` plus 6 characters from `A-Z0-9`, unique in the community (retried up to five times on a clash, then 503). An audit row `certifications.request.created` (actor `user`, the request id and the contact id).
7. Every answer of the three app routes carries `Cache-Control: no-store`.
8. 200 `{"success":true,"data":{"id":"<uuid>","reference_no":"REQ-XXXXXX","status":"PENDING","estimated_days":5}}`. The id is a UUID string; the app's type is already `string`.

### App: history

`GET /mobile-app/certificate-history`. Steps 1, 3 and 5 as above (no rate limit, as A10d3a's reads). 200 `{"success":true,"data":[...]}` with the requester's requests, newest first, at most 200:

```json
{
  "id": "<uuid>",
  "type": "<documentType>",
  "status": "PENDING | PROCESSING | COMPLETED | CANCELLED | REJECTED",
  "for": "<person>",
  "requested_at": "Y-m-d",
  "reference_no": "REQ-XXXXXX",
  "estimated_days": 5,
  "download_url": "<link> | null"
}
```

- `requested_at` is the date in the community's time zone (fallback `Australia/Sydney`).
- The requester reads each of their requests in full, a child's request included: they wrote the name, the type and the purpose themselves (ADR 0042 point 3). The server does not check a guardian link for this.
- `download_url` is a presigned GET on the private bucket for the request's PDF, valid 15 minutes, `Content-Disposition: attachment; filename="certificate.pdf"`. It is null when the request has no PDF. The app downloads the URL as given when it holds no `/storage/` segment, which a presigned S3 URL never does. The key holds only ids. Nothing personal is in the URL (rule 5).
- 15 minutes covers the app's five-minute cache and a few minutes on the screen. A presigned link also ends if the task role's credentials expire first; the SDK refreshes them well ahead, so this is rare, and a refresh fixes it. A link that has expired fails with the app's own "Download failed with status 403"; pulling to refresh fetches a fresh one.

### App: cancel

`DELETE /mobile-app/certificate-requests/{id}`.

- A non-UUID `id` answers 404 `{"success":false,"message":"Request not found"}` before anything is read, the session included (as A10d3a).
- Steps 1, 2 (`member.certificate`, shared bucket), 3 and 5.
- A request that is not the requester's, or not in this community, answers 404 `{"success":false,"message":"Request not found"}`. Laravel answers 403 "Unauthorized to delete this request" for another person's request; core answers 404 so an id never confirms another person's request exists.
- Status other than `PENDING` or `PROCESSING`: 400 `{"success":false,"message":"Can only cancel pending or processing requests"}`.
- One transaction, the row locked: its PDF (if any) is marked discarded, the row is deleted, and its key row goes with it (`ON DELETE CASCADE`). An audit row `certifications.request.cancelled`, ids only. After commit the route runs the files sweep for that community (`sweepStale`), which deletes the object; a failure is logged with ids only and the next sweep removes it.
- 200 `{"success":true,"message":"Request canceled successfully"}`.

### Staff: the Certifications screen

Nav item **Certifications**, after Family Records, shown with `people.households` and `certifications.manage`. Page title "Certifications", subtitle "Manage and issue certificate requests from the mobile app".

- **Stats cards:** Total Requests, Pending, In Progress (PROCESSING), Completed, counted in SQL on the clear `status` column.
- **List:** newest first, the newest 500, with "Showing the newest 500 requests." when there are more. A status filter (All Status, Pending, Processing, Completed, Rejected, Cancelled) runs in SQL. A search box ("Search by Ref #, Name, Email...") filters the loaded rows in the browser by reference, requester name, requester email and document type, as Laravel does. The person and purpose are not in the list and are not searched. Each list call writes one audit row `certifications.request.listed` with the returned request ids, as the Family Records list does, because the document type is a religious record (`restricted`, §12.1).
- **Columns:** Reference; Requester (the requester contact's name, with their email beneath; "Deleted contact" when the contact is hidden awaiting purge); Document Type; Requested At (`d MMM yyyy, h:mm a`, community time zone); Status (coloured badge); Actions (⋯).
- **A child's request** shows "Child's request" beside the reference. Its requester, reference, dates and status show as for any request; seeing that a family has a child is allowed (§12.3 rule 6). Its document type, person name and purpose are hidden for everyone except a Community Admin, who opens each with **View** and a fresh second factor, one field at a time (ADR 0017's per-field View). Its Document Type column reads "Hidden", and the browser search does not match it.
- **Empty:** "No certification requests found". **Error:** "Couldn't load certification requests. Try again." with a Retry button.
- **Manage request** (row click or the menu) opens a sheet titled "Request #REQ-XXXXXX":
  - Requester Details: name, email.
  - Request Info: Document Type; For (the person); Purpose (shown only when set); Requested; Method (Email delivery or Parish office). For an adult's request, opening the sheet reads the person and purpose through `/v1/certifications/read`, which writes `certifications.request.read` (request id). For a child's request the document type, person and purpose are hidden, each with View for a Community Admin.
  - Certificate: when a PDF is attached, "Certificate Issued" and **Open certificate** (a five-minute inline link; for a child's request only a Community Admin, with a fresh second factor).
  - Update Status: a status select, Completed disabled with "(Upload required first)" until a PDF is attached; Est. Days, an integer from 0 to 365; **Update Status**. Laravel lets an empty Est. Days fail with a database error; core requires a number.
  - Upload Certificate: a PDF of at most 10 MB, **Upload & Mark Completed**. Uploading replaces any earlier PDF (the earlier one is discarded) and sets the status to Completed.
  - Validation and server errors show in the sheet. Laravel shows none.
- **View / Download** in the menu, when a PDF is attached: opens the certificate in a new tab, under the same rule as Open certificate.
- **Delete Request** in the menu: a confirm dialog "Delete request #REQ-XXXXXX? This cannot be undone." Deleting removes the row and its key, and the route runs the files sweep after commit, which deletes the PDF.
- Every staff write writes one audit row with ids only: `certifications.request.status_changed`, `certifications.request.pdf_attached`, `certifications.request.deleted`. A Community Admin's View writes `certifications.request.child_field_viewed` (request id and field key) and an open of a child's PDF writes `certifications.request.child_pdf_opened`. A refusal writes the module's `permission.denied` row, as Family Records does.
- An entitlement-less community hides the nav item; a person without `certifications.manage` does not see it. No control renders that only answers 403.

### Account and contact deletion

- **Self-deletion** (ADR 0040): `app.self_delete_member` (latest body in 0052) deletes the contact's certificate requests, keys included, and marks their PDFs discarded, before it deletes the contact. ADR 0040 named this extension. After commit, the self-delete route runs the files sweep for that community.
- **Staff contact delete** (ADR 0020's 720-hour purge, `app.purge_deleted_persons`, latest body in 0055_family_records_children, which also purges hidden children): the purge does the same before it deletes the contact, and `apps/api/src/contact-sweep.ts` runs the files sweep for the community after each purge batch.
- **Family delete** (ADR 0021) deletes no contact, so it does not touch requests.
- A failed files sweep is logged with ids only; the PDF stays private and the next sweep in that community removes it.
- `app.certificate_requests.contact_id` references `app.persons` with `ON DELETE RESTRICT`, so a delete path that forgets the requests fails rather than leaving a request with no requester.

## Data

Migration `0056_certifications`. Both tables have `org_id`, `community_id`, RLS and `FORCE ROW LEVEL SECURITY`, scoped per transaction (rule 2).

`app.certificate_requests`:

| Column                     | Type        | Class              | Notes                                                                                                                                                                                                                                                     |
| -------------------------- | ----------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org_id`, `community_id`   | uuid        | internal           | tenancy                                                                                                                                                                                                                                                   |
| `id`                       | uuid        | internal           | primary key with `org_id`                                                                                                                                                                                                                                 |
| `reference_no`             | text        | internal           | `REQ-[A-Z0-9]{6}`, unique per community; shown to staff and the requester                                                                                                                                                                                 |
| `contact_id`               | uuid        | internal           | the requester; FK to `app.persons`, `ON DELETE RESTRICT`                                                                                                                                                                                                  |
| `user_id`                  | uuid        | internal           | the member's account id; no FK across schemas                                                                                                                                                                                                             |
| `is_child`                 | boolean     | internal           | set at insert, never updated (trigger)                                                                                                                                                                                                                    |
| `document_type`            | bytea       | restricted         | an adult's request: one of the six app values, sealed under the community key, AAD bound to the row id and community id; every staff read audited; null on a child's request                                                                              |
| `details`                  | bytea       | restricted         | an adult's request: `{person, purpose}` sealed under the community key; null on a child's request; every staff read audited                                                                                                                               |
| `child_details`            | bytea       | restricted (minor) | a child's request: `{documentType, person, purpose}` sealed under the request's own key; null on an adult's request                                                                                                                                       |
| `delivery_method`          | text        | internal           | check `EMAIL` or `PICKUP`                                                                                                                                                                                                                                 |
| `status`                   | text        | internal           | check `PENDING`, `PROCESSING`, `COMPLETED`, `CANCELLED`, `REJECTED`                                                                                                                                                                                       |
| `estimated_days`           | integer     | internal           | check 0 to 365                                                                                                                                                                                                                                            |
| `file_id`                  | uuid        | internal           | the PDF, null until uploaded; composite FK `(org_id, community_id, file_id)` to `app.files` (`files_org_id_community_id_id_unique`), as bulletins; check: not null when status is `COMPLETED`. The PDF itself is `restricted` (a sacramental certificate) |
| `created_at`, `updated_at` | timestamptz | internal           |                                                                                                                                                                                                                                                           |

A check pins `is_child`: an adult's row has `document_type` and `details` and no `child_details`; a child's row has `child_details` and neither of the others.

`app.certificate_request_keys`: `org_id`, `community_id`, `id`, `request_id` (FK `ON DELETE CASCADE`), `wrapped`, `key_version`, `parent_key_id`, as `app.form_submission_keys`. One row per child's request. The key is generated in the insert transaction and wrapped under the community wrap key (`generateAndWrap`, wrap kind `submission`, bound to the request id, key id and parent key id), exactly as ADR 0035 point 2. Deleting the request deletes the key; after commit nobody can open `child_details`.

Rule 3: SQL filters on `status`, `contact_id` and `community_id`, sorts on `created_at`, and counts `status`. None is encrypted. Search on document type and the requester's name and email happens in the browser over rows the caller may read.

Classification: sacramental certificates and requests for them are religious records, `restricted` (§12.1), held in the `records` module the architecture names. Restricted handling: field encryption, every staff read audited (the list, the sheet read, the View, the PDF open), never sent to AI, never logged.

`app.files`: `files_purpose` and `files_purpose_content_type` are dropped and re-added with `certificate_pdf` paired with `application/pdf`, as 0051 did for `mobile_home_picture`.

Grants: `app` gets `SELECT, INSERT, DELETE` on both tables and `UPDATE (status, estimated_days, file_id, updated_at)` on requests. No other column is updatable.

`custom_role_permissions_permission` gains `certifications.manage`. Recovery note in the migration: drop both tables once their rows are deleted (they hold personal data: restore is from backup), restore `app.self_delete_member` from 0052 and `app.purge_deleted_persons` from 0055_family_records_children, re-create the two `app.files` checks without `certificate_pdf` once no such file row remains, and re-create the permission check without `certifications.manage` after deleting custom-role rows that hold it.

## Rules touched

- **Permission** `certifications.manage` (new; catalogue, so `community_admin`, `org_owner` and `org_admin`; never `staff`'s default bundle; a custom role may hold it). Reading a child's person or purpose, or opening a child's PDF, needs the `community_admin` role and a fresh second factor, as ADR 0017; no permission grants it.
- **Entitlements:** `people.households` for the staff screen and API; `mobile.listing` and `people.households` for the app calls.
- **Children:** rule 4 gains a sentence (ADR 0042). A certificate request the server cannot show is an adult's has its document type, person and purpose held under that request's own key; only its requester, who wrote them, and a Community Admin read them. Never searched, indexed, exported, emailed, logged or shown to an operator.
- **Residency:** stored and processed in ap-southeast-2. A presigned link lets the signed-in parishioner or staff member open the PDF from wherever they are (rule 1's first exception). No public copy, no CDN.
- **Retention:** a request is kept for 24 months after it is closed (Completed, Rejected or Cancelled, measured from `updated_at`) and is then deleted with its key and PDF by the retention job when that job ships, as support requests are kept 24 months after closing (§12.4). Until then it lives until the requester cancels it, staff delete it or its contact is deleted. Laravel has no rule. The project owner confirms this with the spec.
- **Second factor:** the staff routes are classified in `second-factor-gate.integration.test.ts`; the View and child PDF routes need a fresh check.

## Contracts

App (community hosts; each at `/api/...` and `/api/v1/...`; compat router, Laravel shapes):

| Method | Path                                    |
| ------ | --------------------------------------- |
| POST   | `/mobile-app/certificate-request`       |
| GET    | `/mobile-app/certificate-history`       |
| DELETE | `/mobile-app/certificate-requests/{id}` |

Staff (regional API, admin session, Zod contracts in `packages/contracts/src/certifications.ts`):

| Method | Path                                  | Needs                                                                                                       |
| ------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| POST   | `/v1/certifications/list`             | `certifications.manage`; body `{status?}`; audited with the returned ids                                    |
| POST   | `/v1/certifications/read`             | `certifications.manage`; `{id}`; an adult's person and purpose; audited; a child's request answers 404 here |
| POST   | `/v1/certifications/status`           | `certifications.manage`; `{id, status, estimatedDays}`                                                      |
| POST   | `/v1/certifications/attach`           | `certifications.manage`; `{id, fileId}` from the files upload flow with purpose `certificate_pdf`           |
| POST   | `/v1/certifications/open`             | `certifications.manage`; `{id}`; a child's request also `community_admin` and a fresh second factor         |
| POST   | `/v1/certifications/delete`           | `certifications.manage`; `{id}`                                                                             |
| POST   | `/v1/certifications/child-field/view` | `community_admin` and a fresh second factor; `{id, field: "documentType", "person" or "purpose"}`           |

The architecture's planned core-native member route `GET {api}/v1/c/{slug}/me/certificate-requests` (§13.3) is for the future core app and is not built here; the compat paths above serve the installed app, and §13.3 says so.

All POST, no personal data in paths or query strings (rule 5), `no-store`, and each is classified in the second-factor gate test. Every route checks `people.households` before the permission. No events published or consumed. No website collection, island or block.

## Risks

- **A child's name readable by ordinary staff.** Mitigation: the fail-closed child decision; must-fail tests with a name that matches nobody, and with a requester whose family has a child, both sealed under the request key; no code reads a child's name to decide; a database check that a child's row has no community-key details.
- **A PDF on a public URL.** Mitigation: purpose `certificate_pdf` has no public copy path; a test that `publishCopy` refuses it; links are presigned for 15 minutes (app) or 5 (staff).
- **Another person's request through the app.** Mitigation: every query is scoped by community, contact and id; a must-fail test with another member's id in the same community and in another community.
- **A deleted contact leaves a request or a PDF behind.** Mitigation: `ON DELETE RESTRICT`, the two delete functions extended, the files sweep after each, and a test per path that the PDF row is discarded and the object deleted.
- **A cached link.** Every app answer and staff answer carries `no-store`.
- **A personal value in a log or audit row.** A canary test submits a recognisable synthetic name and purpose and asserts neither appears in captured logs or audit rows.
- **Tenancy.** RLS and FORCE RLS on both tables; the tenant-isolation suite gains both tables.
- **Reference clash.** 36^6 per community; retried up to five times, then 503.
- **Accepted:** the history route has no rate limit (as A10d3a's reads); the child decision trusts the family as staff recorded it, so a child recorded as an adult would be treated as an adult (the same trust Family Records places in its own data); and a name is typed text, so a child outside the family who has exactly the name of the requester or of an adult in the family is treated as that adult (the server has no other fact to tell them apart; checking only the requester's own name leaves the same gap). The purpose an adult types on their own request is the adult's data, even when it mentions a child (project owner, 2026-12-20, ADR 0042); a child added to the family at the moment a request is made may be missed.

## Laravel parity

| Laravel                                                                                                                                              | Core                                                                                                                                                                                  | Why                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `parish_requests` columns: user, email, request type, document type, person name, purpose, delivery, status, reference, estimated days, download URL | kept, as the table above. `email` is not stored: the requester's contact holds it. `request_type` is always `certificate` and is not stored. `download_url` becomes a private file id | changed: no copy of the email; no public URL                    |
| Statuses PENDING, PROCESSING, COMPLETED, CANCELLED, REJECTED; staff set any; COMPLETED needs a PDF                                                   | kept                                                                                                                                                                                  |                                                                 |
| Upload sets COMPLETED; re-upload replaces the PDF; PDF only, 10 MB                                                                                   | kept                                                                                                                                                                                  |                                                                 |
| Est. Days editable                                                                                                                                   | kept, as an integer 0 to 365                                                                                                                                                          | changed: Laravel fails with a database error on an empty value  |
| Staff delete, with `confirm('Are you sure you want to delete this request?')`; deletes the row and the PDF                                           | kept; the confirm reads "Delete request #REQ-XXXXXX? This cannot be undone."                                                                                                          | changed wording only                                            |
| Admin list: stats cards, search on ref, name, email, type; status filter; columns; empty state; manage modal; View / Download; menu                  | kept                                                                                                                                                                                  |                                                                 |
| No pagination                                                                                                                                        | changed: the newest 500, with a note; the status filter reaches older ones                                                                                                            | a list must stay fast                                           |
| Staff View / Download opens the public URL                                                                                                           | changed: a five-minute presigned link; a child's PDF only for a Community Admin with a fresh second factor                                                                            | rule 4; owner decision 2026-12-19                               |
| Person name shown only as a requester-name fallback                                                                                                  | changed: the person is shown in the sheet, and for a child's request only to a Community Admin through View                                                                           | staff need the name to issue the certificate; rule 4            |
| Validation errors not shown                                                                                                                          | changed: shown                                                                                                                                                                        |                                                                 |
| On-demand create route (`POST /dashboard/certifications`, registered, not called by any screen)                                                      | **dropped**                                                                                                                                                                           | no screen reaches it; needs the project owner's agreement (§12) |
| Gate: `admin`, `module:family`, `Family Records Access`                                                                                              | changed: `people.households` and the new `certifications.manage`                                                                                                                      | core's permission model                                         |
| App: POST request, history, DELETE cancel, shapes and messages                                                                                       | kept; ids are UUID strings                                                                                                                                                            |                                                                 |
| App: `documentType` any string up to 255                                                                                                             | changed: one of the six values the app offers                                                                                                                                         | keeps a child's name out of a field every row shows             |
| App: history matched by `user_id` or email, unlimited                                                                                                | changed: matched by the requester's contact, newest 200                                                                                                                               | an email match could show another person's requests             |
| App: `requested_at` in the server's time zone                                                                                                        | changed: the community's time zone                                                                                                                                                    |                                                                 |
| App: cancel of another person's request: 403                                                                                                         | changed: 404                                                                                                                                                                          | an id never confirms another person's request                   |
| App: missing `purpose`: 500                                                                                                                          | changed: accepted                                                                                                                                                                     |                                                                 |
| App: no module check                                                                                                                                 | changed: needs `mobile.listing` and `people.households`, else 404                                                                                                                     | requests nobody can see must not pile up                        |
| App: download from a public URL                                                                                                                      | changed: a 15-minute presigned private link                                                                                                                                           | owner decision 2026-12-19                                       |
| Cancel deletes the row and PDF                                                                                                                       | kept                                                                                                                                                                                  | owner decision 2026-12-19                                       |
| Account deletion deletes the rows, not the PDFs                                                                                                      | changed: deletes both                                                                                                                                                                 |                                                                 |
| Throttle 60 a minute on the whole API                                                                                                                | changed: 10 a minute on request and cancel; none on history                                                                                                                           |                                                                 |
| No notifications                                                                                                                                     | kept (none)                                                                                                                                                                           |                                                                 |
| No audit                                                                                                                                             | changed: ids-only audit rows, every staff read included                                                                                                                               | `restricted` (§12.1)                                            |
| No retention                                                                                                                                         | changed: 24 months after closing, when the retention job ships                                                                                                                        | §12.4; owner confirms                                           |

## Out-of-band

- **ADR 0042 (privacy, ADR level):** a certificate request the server cannot show is an adult's is held under its own key and read only by the requester and a Community Admin; rule 4 gains that sentence. The project owner decides.
- **Dropping on-demand create:** the project owner decides (§12).
- **Retention of 24 months after closing:** the project owner confirms (§12.4).
- **The requester reads back their own child's request** in the app history (ADR 0042 point 3): the project owner decides, as it widens rule 4's "that guardian" to the requester who wrote it.
- No new vendor, subprocessor, AWS service or billed resource. Legal sign-off: none.
