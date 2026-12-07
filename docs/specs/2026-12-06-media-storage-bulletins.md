# Spec: Media storage and Bulletins

Slug: media-storage-bulletins
Status: approved (2026-12-06, Abdus Salam)
Architecture refs: §5 (files row), §7.3 (residency), §12.1, §12.3, §13 (engagement), §15.5 (collections); D17; ADR 0006, ADR 0009
Work split: lane A, row A2 (day one). Sensitive: encryption, residency, tenancy, public website collection.

## Problem

A community cannot publish its weekly bulletin on core. Laravel stores bulletin PDFs on the web server's public disk, serves them to anyone who knows the ID (drafts included), and has no file store other modules can share. Core has no file storage at all, so Life events photos (B6), Records documents (B10) and Gallery and Media (C3) are blocked on this row.

## Scope

In:

- **`core/files`**, a new module: one file store for every module, in Sydney.
  - A private S3 bucket in `ap-southeast-2`, encrypted with its own customer-managed KMS key, versioned, with public access blocked.
  - Uploads go from the browser straight to S3 through a short-lived presigned POST. The API checks each upload before accepting it.
  - A public S3 bucket behind CloudFront, holding only copies of **published** public files. Unpublishing or deleting removes the copy and clears the cache.
- **Bulletins** in `engagement`, at Laravel parity: list, create, edit, publish rules, scheduled publishing, the publish switch, duplicate, delete, bulk delete, view and download counts, and CSV export.
  - A bulletin is a PDF upload (the default) or text written in the app (rich text).
- The **`engagement.bulletins` external collection**: a Zod schema in `packages/contracts` and a public-only projection. The Public Content API HTTP route stays row C2 (lane C).
- **ADR 0025**: a file that a community publishes to the open web may be cached by the CDN. It updates rule 1 in AGENTS.md and architecture §7.3.

Out:

- Media Library screen and "pick from Media Library". These are row C3, on this same store (project owner, 2026-12-06).
- Email and push switches on bulletins: row A3.
- Mobile `GET /api/(v1/)mobile-app/bulletins` compatibility path: row A10. Its shape is listed under Laravel parity below so A10 does not have to look it up again.
- The Bulletins page template in the website builder: rows C4 and C7.
- Virus scanning (project owner, 2026-12-06: type and size checks only, no new AWS service).
- Image uploads, thumbnails and resizing. The store accepts the PDF purpose only. B6, B10 and C3 add their own purposes and rules.
- A background job scheduler. A3 adds one with the send queue. Until then a scheduled bulletin goes live when it is first read after its time (see Behaviour).

## Behaviour

### Who can do what

- Every Bulletins action needs the new permission `bulletins.manage` and the `module.engagement` entitlement, checked in the API and the admin.
  - Community Admins and the org owner and org admin bundles get it, as they get `service_times.manage`. The `content_editor` role gets it too.
- Without the entitlement, the Engagement → Bulletins menu item shows the upgrade prompt, as Mass Times does. Without the permission, the item is hidden.

### Bulletins list (Engagement → Bulletins)

- Every bulletin in the community, newest created first. Each row shows title, status, publish date, views, downloads and author.
- Stat cards: Total, Published, Draft, Views (sum), Downloads (sum).
- Filters work in the browser over the loaded list, as in Laravel: title search, status filter (all, draft, scheduled, published, archived), and a publish-date range.
- Actions per row:
  - View: the bulletin's details and an **Open PDF** button, or its text. Opening View counts one **view**, as Laravel's `show` does.
  - Edit.
  - The publish switch (published ↔ draft).
  - Duplicate.
  - Download PDF (PDF bulletins only).
  - Delete, with a confirmation dialog.
- Bulk delete of selected rows, with one confirmation.
- **Export CSV** downloads the filtered rows with columns Title, Status, Publish Date, Views, Downloads, Author. Cells that start with a formula character are escaped, using the rule the Groups export already uses.
- States:
  - Empty: "No bulletins yet" with a Create button.
  - Loading.
  - Load error: "Bulletins could not be loaded" with Retry.
  - When no row matches the filters: "No bulletins match these filters".

### Create and edit

- **Title**: required, 1 to 255 characters.
- **Content**: a choice of "Upload PDF" (the default) or "Write in the app".
  - Upload PDF: one PDF, at most 50 MB.
    - The upload shows progress and can be cancelled.
    - A refused file shows why: "Only PDF files can be uploaded" or "The file is larger than 50 MB".
    - Replacing the PDF keeps the old one until the bulletin is saved.
  - Write in the app: the rich-text editor Mass Times uses, with the same allowed formatting (paragraphs, headings h1–h4, bold, italic, lists). At most 100,000 characters of HTML after sanitising.
- **Publish date** (optional) and **time** (optional), as in Laravel's form. The browser turns them into an instant in the user's own time zone and sends it as `publishAt` (ISO 8601), as Laravel's `publish_at` does. It also sends the date as picked (`publishDate`, `YYYY-MM-DD`). A draft keeps its date.
- **Status**: Draft or Publish.
- **Publish rules**, Laravel's `publishing()` logic:
  - Draft stays draft, whatever its date. A draft dated today or earlier is not published (Laravel 2026-11-30).
  - Publish with no date: **published** now, and `publish_date` becomes today in the user's time zone.
  - Publish with a date at or before now: **published**. `published_at` is now, and `publish_date` stays the date picked.
  - Publish with a future date: **scheduled** for `publishAt`.
  - Saving a published bulletin without changing its date keeps it published and does not count as a new publish.
- Saving shows "Bulletin saved". A validation error shows next to its field. A server error shows a banner, and the form keeps what was typed.

### Publish switch

- Published → Draft: the bulletin leaves the public collection, and its CDN copy is removed.
- Draft, scheduled or archived → Published: it is published now, and the scheduled time is cleared.
  - Laravel's toggle-to-scheduled path clears `publish_at`, so the bulletin is never published. That bug is not copied. The switch offers only published and draft.
- Archived is set from the edit form (Status: Archive). An archived bulletin is not public and stays in the list. Laravel's toggle accepted `scheduled` and `archived` too. Core's switch offers only published and draft, and archive lives in the form.

### Scheduled publishing

A scheduled bulletin becomes **published** at its time. Until A3 adds the job scheduler, this happens the first time either of these runs at or after that time:

- the admin Bulletins list for that community is loaded, or
- the `engagement.bulletins` projection for that community is read (by C2's route, once built).

How promotion runs, for each due bulletin, one at a time:

1. **Outside any database transaction**, the API copies the file to the public bucket under a new random key (PDF bulletins only).
2. In a short transaction it runs `UPDATE … SET status = 'published', published_at = now(), public_object_key = $key WHERE id = $id AND status = 'scheduled' AND publish_at <= now()`.
3. If no row was updated, another reader promoted it first. This reader deletes its own copy.
4. If the copy fails, that bulletin stays `scheduled`. The failure is logged with the bulletin ID and error class, and the read carries on. The projection never lists a bulletin without its public copy.

The read returns only after promotion has finished. A reader therefore never sees a bulletin that is due but missing.

C2 must run promotion before it serves the collection, and any cache it adds must not outlive the next due `publish_at`. This is recorded in the C2 row.

A3 changes only _when_ promotion runs, not what it does.

### Duplicate

- Creates "<title> (Copy)" as a **draft**, authored by the current user.
- A PDF bulletin's file is **copied** to a new file of its own. Laravel shared one path between both bulletins, so deleting one broke the other. That is not copied.

### Delete

- Hard delete, as in Laravel.
- Marks the bulletin's own file `discarded` in the delete transaction. The next sweep removes it from the private bucket (S3 versioning keeps the old version for 30 days). Its CDN copy is removed and its path invalidated as described under CDN copy.
- Bulk delete does the same for each selected bulletin, up to 100 in one request, with **one** CDN invalidation listing all their paths.

### Download (admin)

- **Download PDF** and **Open PDF** get a 5-minute link to the private file. The link's download filename is always `bulletin.pdf`, so the title never appears in a URL. Download counts one **download**. Open counts nothing more than the view.
- Public reads through the CDN are **not** counted. Laravel counted public downloads too (`routes/public.php:64` calls `downloadPdf`). This is a change; see Laravel parity.

### Public collection `engagement.bulletins`

- Returns only bulletins that are **published**, scheduled bulletins that are due being promoted first.
- Newest `publish_date` first, then newest `published_at`, as Laravel's `COALESCE(publish_date, created_at)` order.
- Each item is an allow-list:

  | Field         | Meaning                                                         |
  | ------------- | --------------------------------------------------------------- |
  | `id`          | Opaque bulletin ID                                              |
  | `title`       | Title                                                           |
  | `date`        | `publish_date` (`YYYY-MM-DD`), as Laravel's cards show          |
  | `publishedAt` | Publish time, ISO 8601, UTC                                     |
  | `kind`        | `pdf` or `text`                                                 |
  | `pdfUrl`      | Present when `kind` is `pdf`: the CDN URL of the published copy |
  | `html`        | Present when `kind` is `text`: the sanitised HTML               |

- Drafts, scheduled bulletins that are not due, and archived bulletins never appear. Views, downloads and author never appear.

### Upload checks (`core/files`)

1. The admin asks the API for an upload, giving the purpose (`bulletin_pdf`), the content type (`application/pdf`) and the size.
   - The API checks the caller's permission for that purpose (`bulletins.manage`) and the limits.
   - It records a pending file and returns a presigned POST valid for 10 minutes. The POST is locked to one object key, that exact content type, and a size of 1 byte to 50 MB.
2. The browser posts the file straight to S3 in Sydney.
3. The admin tells the API the upload is complete. The API:
   - reads the object's size, its ETag and its first 1,024 bytes;
   - checks the real type: a PDF must contain `%PDF-` within those bytes;
   - on a pass, records the ETag and marks the file `checked`. The object stays under `uploads/`;
   - on a fail, deletes the upload and the row and answers `file_rejected` with the reason (`type` or `size`);
   - a repeat call on a `checked` or `ready` file returns the same file ID.
4. Saving the bulletin moves the file:
   - Before the save transaction, it copies `uploads/…` to `files/…` with `CopySourceIfMatch` set to the recorded ETag, so a file swapped after the check is refused. If `files/…` already holds the object (a retried save), the copy is skipped. The key is built from the file ID by the server, so an existing object can only be this file's own copy.
   - In the save transaction it marks the file `ready` and attaches it to the bulletin. If that transaction fails, the file stays `checked` and the save can simply be retried.
   - The upload under `uploads/` is not deleted by the save. The 1-day lifecycle rule removes it.
5. **Files no longer needed.**
   - An upload that is never saved is removed by the S3 lifecycle rule after one day.
   - When a save replaces a bulletin's PDF, or a bulletin is deleted, the old file is marked `discarded` in the same transaction.
   - A sweep runs at the start of each upload request and each bulletins `list`, in its own transaction. It deletes the `files/` object of each `discarded` file, and of each `checked` file older than a day (a save that was never retried), then deletes those rows. It also deletes `pending` rows older than a day. A failed object delete leaves the row for the next sweep.
6. **One file, one bulletin.**
   - `bulletins.file_id` is unique.
   - Save accepts only a file in the caller's community whose purpose is `bulletin_pdf`, whose status is `checked` or `ready`, and which no other bulletin holds.

Object keys are built by the server from IDs only: `uploads/<org>/<community>/<upload-id>` and `files/<org>/<community>/<file-id>`. No file name, title or person appears in a key or a URL. The original file name is not stored.

### CDN copy of a published file

- On publish, before the database commit, the API copies the file to the public bucket under `p/<random 128-bit id>.pdf`. It replaces the object's metadata (`MetadataDirective: REPLACE`) so the copy carries `Content-Type: application/pdf` and `Cache-Control: public, max-age=3600`. Then it records the key on the bulletin. If the commit fails, the API deletes that copy before answering.
- The copy is served by CloudFront on a `files.` hostname under the environment's zone, with:
  - `Content-Type: application/pdf`
  - `X-Content-Type-Options: nosniff`
  - `Cache-Control: public, max-age=3600`
- On unpublish, archive, delete or a PDF replace, the database change commits first, in one transaction:
  - the bulletin's key is cleared;
  - the old key is written to `app.public_file_removals`.

  The bulletin is out of the collection at once. After the commit the API deletes the public object, invalidates its path, and deletes the removal row.

- If the delete or the invalidation fails, the row stays. Every later bulletin call in that community retries the waiting removals first.
  - The list shows "Removing the public copy…" on that bulletin, or a banner if the bulletin is deleted, until it's done.
  - A browser may keep a copy it already fetched for up to one hour.
- A publish whose copy fails is refused: "Could not create the public copy. Try again." Nothing is saved.

## Data

One migration (expand only), in the `app` schema. All three tables get `org_id`, `community_id`, RLS and `FORCE ROW LEVEL SECURITY`.

`app.files`:

| Column         | Type        | Class    | Notes                                             |
| -------------- | ----------- | -------- | ------------------------------------------------- |
| `org_id`       | uuid        | internal | RLS                                               |
| `community_id` | uuid        | internal | RLS                                               |
| `id`           | uuid        | internal | Primary key                                       |
| `purpose`      | text        | internal | Check: `bulletin_pdf` (later rows add their own)  |
| `content_type` | text        | internal | Check: `application/pdf`                          |
| `size_bytes`   | bigint      | internal | Check: 1 to 52,428,800                            |
| `status`       | text        | internal | Check: `pending`, `checked`, `ready`, `discarded` |
| `etag`         | text        | internal | Set when checked; used with `CopySourceIfMatch`   |
| `object_key`   | text        | internal | Built from IDs only                               |
| `created_by`   | uuid        | internal | Identity user ID                                  |
| `created_at`   | timestamptz | internal |                                                   |
| `updated_at`   | timestamptz | internal |                                                   |

`app.bulletins`:

| Column              | Type        | Class    | Notes                                                                                   |
| ------------------- | ----------- | -------- | --------------------------------------------------------------------------------------- |
| `org_id`            | uuid        | internal | RLS                                                                                     |
| `community_id`      | uuid        | internal | RLS                                                                                     |
| `id`                | uuid        | internal | Primary key; the opaque public `id`                                                     |
| `title`             | text        | public   | 1 to 255 characters                                                                     |
| `kind`              | text        | internal | Check: `pdf`, `text`                                                                    |
| `body_html`         | text        | public   | Sanitised; null when `kind` is `pdf`                                                    |
| `file_id`           | uuid        | internal | FK `app.files`, same community; **unique**; null when `kind` is `text`                  |
| `status`            | text        | internal | Check: `draft`, `scheduled`, `published`, `archived`                                    |
| `publish_date`      | date        | public   | The date picked, kept on drafts, shown in the list, the CSV and `date`                  |
| `publish_at`        | timestamptz | internal | Set only when scheduled                                                                 |
| `published_at`      | timestamptz | public   | Set when it becomes published; drives order and `publishedAt`                           |
| `public_object_key` | text        | internal | The CDN copy's key; null unless published and `kind` is `pdf`                           |
| `views`             | integer     | internal | Default 0                                                                               |
| `downloads`         | integer     | internal | Default 0                                                                               |
| `author_user_id`    | uuid        | internal | Identity user ID, kept as is. The list shows "Unknown" when the user no longer resolves |
| `created_at`        | timestamptz | internal |                                                                                         |
| `updated_at`        | timestamptz | internal |                                                                                         |

`app.public_file_removals`: CDN copies waiting to be removed.

| Column         | Type        | Class    | Notes                           |
| -------------- | ----------- | -------- | ------------------------------- |
| `org_id`       | uuid        | internal | RLS                             |
| `community_id` | uuid        | internal | RLS                             |
| `object_key`   | text        | internal | Primary key with `community_id` |
| `created_at`   | timestamptz | internal |                                 |

- `title`, `body_html` and the PDF are `public` only once published. Before that, the row and the file are reachable only by staff holding `bulletins.manage` in that community.
- **Nothing here is encrypted, and nothing needs to be.** No column holds personal data by design. Bulletin text and PDFs are parish-authored public content.
  - Private S3 objects are encrypted at rest with the files KMS key.
  - The public bucket's published copies use S3-managed encryption (SSE-S3), because CloudFront reads them.
  - RDS is encrypted at rest as before.
- This store is **not** yet the restricted file store. B6 and B10 add a restricted purpose with its own rules before any child's or restricted file uses it (ADR 0025 says so).
- No blind index is needed. SQL filters only on `status`, `publish_at` and `published_at`, all clear.
- The author's name in the list and the CSV is the name the Users & Roles list shows for that user (the access directory's user link to a contact), or "Unknown". It is not stored on the bulletin.

## Rules touched

- **New permission** `bulletins.manage`, added to:
  - the permission catalogue (`packages/contracts/src/access.ts`, `packages/policy`, `modules/core/access/domain/role.ts`);
  - the `custom_role_permissions` check constraint, in this chunk's migration;
  - the engagement manifest.
- **Bundles:** `community_admin`, `org_owner` and `org_admin` (through the catalogue), and `content_editor`.
- **Entitlement:** the existing `module.engagement`. No new key.
- **Residency, rule 1:** changed by ADR 0025 (see Out-of-band). The private bucket, the files key, the API calls to S3, and all logs stay in `ap-southeast-2`. CloudFront's distribution and invalidation API is global and carries paths only. The CloudFront cache holds copies of published public files only.
- **Children, rule 4:** bulletins are not linked to any person, so no minor's record can reach a bulletin. A PDF's contents are the parish's own publication, as in Laravel. The ADR says that the CDN rule covers only files a community publishes, never restricted files, and that a module storing a minor's file (B6, B10) must never use the public bucket.
- **No personal data in URLs, logs or traces, rule 5:** object keys and CDN paths carry random IDs only. Logs record file ID, purpose, size, outcome and error class. They never record titles, HTML or file names.
- **Security-relevant settings** (the plan pins each with a must-fail test):
  1. Both buckets block all public access. The public bucket is readable only by this CloudFront distribution (Origin Access Control).
  2. The private bucket encrypts with its own customer-managed KMS key that rotates, with an S3 Bucket Key.
  3. Both bucket policies deny any request not made over TLS.
  4. The private bucket's CORS allows only the admin origin, and only `POST`.
  5. The private bucket has versioning on, expires pending uploads after 1 day, and expires old versions after 30 days.
  6. The presigned POST pins the key, the content type and a size range of 1 byte to 50 MB, and expires in 10 minutes.
  7. The type check refuses a file without `%PDF-` in its first 1,024 bytes. The move to `files/` uses `CopySourceIfMatch` with the checked ETag.
  8. Object keys are built by the server. A client can never supply a key, a file ID from another community, or a purpose it lacks the permission for.
  9. The public projection is an allow-list. Its must-fail test includes a draft and a not-yet-due scheduled bulletin whose titles name a synthetic minor, and checks that neither appears and that no non-public field appears.
  10. The task role can reach only these two buckets, the files key, and invalidations on this one distribution.
  11. The admin site's Content Security Policy `connect-src` adds exactly the private bucket's Sydney host (`https://<name>-files.s3.ap-southeast-2.amazonaws.com`), and nothing broader such as `*.amazonaws.com`.
  12. A public copy is written with `Content-Type: application/pdf`, `Cache-Control: public, max-age=3600` and `MetadataDirective: REPLACE`.
  13. One file can belong to only one bulletin (unique `file_id`, plus the save checks).

## Contracts

All admin routes are `POST`, with the community slug in the body and no IDs or personal data in paths, as `service-times` does:

- `POST /v1/files/uploads` → `{ uploadId, url, fields, expiresAt }`
- `POST /v1/files/uploads/complete` → `{ fileId }` or `422 file_rejected { reason: "type" | "size" }`
- `POST /v1/engagement/bulletins/list` → rows and stats
- `POST /v1/engagement/bulletins/get` → one bulletin, for the edit form (counts nothing)
- `POST /v1/engagement/bulletins/view` → one bulletin for the View page (counts a view)
- `POST /v1/engagement/bulletins/open` → `{ url }` for Open PDF (counts nothing)
- `POST /v1/engagement/bulletins/save` → create or update
- `POST /v1/engagement/bulletins/set-status` → the publish switch
- `POST /v1/engagement/bulletins/duplicate`
- `POST /v1/engagement/bulletins/delete` → `{ ids: [...] }`, 1 to 100
- `POST /v1/engagement/bulletins/download` → `{ url }` (counts a download)

The API's write routes already pass through the gateway's `POST /{proxy+}` route, so no ingress change is needed.

Other contract changes:

- Zod: `packages/contracts/src/files.ts` and `packages/contracts/src/bulletins.ts`, including the `engagement.bulletins` collection item schema.
- Admin site CSP (`infra/modules/aws-admin-static`): `connect-src` adds the private bucket's Sydney host. The staging apply updates the CloudFront response headers policy; no republish is needed.
- Manifests:
  - `core/files` is new: `permissions: []`, `ports: ["ObjectStore", "PublicFileCdn"]`.
  - `engagement` adds `bulletins.manage`, `website.collections: ["engagement.bulletins"]`, and the bulletins `dataClasses`.
- Events: none. `website.source.changed.v1` is row C6.
- Audit actions and purposes: `engagement.bulletin.saved`, `engagement.bulletin.status_changed`, `engagement.bulletin.duplicated` and `engagement.bulletin.deleted`. Each is registered as an action and as a purpose, with literal `defineAuditAction` and `defineAuditPurpose` calls in `modules/features/engagement/public/index.ts`, as `engagement.service_times.saved` is. Names have exactly three segments (`AUDIT_NAME_RE`). Permission denials reuse the existing `engagement.permission.denied`. Their fields are bulletin IDs and the actor only, never a title.
- Environment, new and optional: `FILES_BUCKET`, `PUBLIC_FILES_BUCKET`, `PUBLIC_FILES_BASE_URL`, `PUBLIC_FILES_DISTRIBUTION_ID`. When they are unset, the file and bulletin routes answer `503 files_unavailable`, so the service still starts without them.
- New dependencies: `@aws-sdk/client-s3`, `@aws-sdk/s3-presigned-post`, `@aws-sdk/client-cloudfront`. They are the same AWS SDK v3 family the service already uses for KMS, Secrets Manager and SES.

## Cost

New resources billed by the month, per environment (staging and prod):

| Resource                                     | Monthly cost                                                                 |
| -------------------------------------------- | ---------------------------------------------------------------------------- |
| KMS key for files                            | US$1.00                                                                      |
| S3 storage, two buckets                      | US$0.025 per GB. A parish posting a 2 MB PDF weekly adds about 0.1 GB a year |
| S3 requests and KMS requests (Bucket Key on) | Cents                                                                        |
| CloudFront distribution                      | US$0 inside the always-free tier (1 TB out and 10 million requests a month)  |
| ACM certificate                              | US$0                                                                         |

Expected total: **about US$1 to US$2 a month per environment.**

- No NAT gateway, load balancer or interface endpoint is added.
- Staging stays parked. The buckets and the distribution exist while parked and cost the same small amount.
- The project owner runs the staging and production applies. The staging behaviour is verified by the next milestone proof (row A1), named in the PR.

## Risks

| Risk                                      | Mitigation                                                                                                                                                                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A draft or unpublished PDF becomes public | Only the publish path writes to the public bucket. The projection is an allow-list with a must-fail test. The private bucket has no public path at all.                                                                                                                             |
| A file reaches another community          | Keys are built by the server from the caller's scope. `files` and `bulletins` rows are RLS-scoped. A file ID from another community fails the foreign key and RLS. Tenant-isolation tests cover upload, complete, save, duplicate, download and delete.                             |
| A file pretends to be a PDF               | Real type check on the first bytes. The content type is pinned in the presigned POST. Responses set `nosniff`. Only `application/pdf` is ever served.                                                                                                                               |
| Upload abuse                              | Permission required. 50 MB limit enforced by S3 itself. Presigned POST lasts 10 minutes. Pending uploads expire after a day.                                                                                                                                                        |
| The CDN copy outlives an unpublish        | The unpublish commits first and queues the removal in `public_file_removals`. Delete and invalidate run after the commit and are retried on every later bulletin call until done. Browser cache lasts at most 1 hour.                                                               |
| Personal data cached outside Australia    | Limited to files the parish chose to publish to the open web (ADR 0025). Drafts, restricted files and any minor's file never use the public bucket.                                                                                                                                 |
| A partial failure leaves a stray object   | Every S3 step is safe to retry. A failed publish commit deletes its own copy. A copy that loses a promotion race is deleted by its reader. Unsaved uploads expire after a day. A public object left only by a crash between two steps has an unguessable key and is listed nowhere. |
| A file is shared by two bulletins         | Unique `file_id`, plus save checks on community, purpose, status and that no other bulletin holds it.                                                                                                                                                                               |
| A file is swapped after its type check    | The move uses `CopySourceIfMatch` with the checked ETag.                                                                                                                                                                                                                            |
| The admin cannot reach S3                 | The CSP `connect-src` adds the private bucket's exact host, pinned by a test.                                                                                                                                                                                                       |
| Scheduled bulletins go live late          | They go live on first read after their time, so no reader ever sees one late. A3 adds the scheduler for email, push and freshness.                                                                                                                                                  |

## Laravel parity

Inventory at Laravel d4ddcf41 (2026-12-04): `BulletinController`, `routes/admin.php:63-68`, `resources/js/Pages/Bulletins.jsx`, `CreateBulletin.jsx`, `PublishScheduledBulletins`, `routes/public.php:62-64`, `MobileAppController::bulletins`.

| Laravel                                                                                                                                                                         | Core                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List: all rows, newest created first, no pagination                                                                                                                             | **Kept**                                                                                                                                                                                             |
| Stat cards: total, published, draft, views, downloads                                                                                                                           | **Kept**                                                                                                                                                                                             |
| Title search, status filter, publish-date range (in the browser)                                                                                                                | **Kept**                                                                                                                                                                                             |
| Bulk delete                                                                                                                                                                     | **Kept** (one request, up to 100)                                                                                                                                                                    |
| CSV: Title, Status, Publish Date, Views, Downloads, Author                                                                                                                      | **Kept**, with formula escaping added                                                                                                                                                                |
| Title required, max 255                                                                                                                                                         | **Kept**                                                                                                                                                                                             |
| PDF only, max 50 MB                                                                                                                                                             | **Kept**                                                                                                                                                                                             |
| Pick the PDF from the Media Library                                                                                                                                             | **Changed**: upload in the form; the Media Library picker comes with C3 (project owner, 2026-12-06)                                                                                                  |
| Statuses draft, scheduled, published, archived                                                                                                                                  | **Kept**                                                                                                                                                                                             |
| Publish rules (draft stays draft; future → scheduled; else published; unchanged date doesn't republish)                                                                         | **Kept**                                                                                                                                                                                             |
| Scheduled publishing by a cron job every minute                                                                                                                                 | **Changed**: promoted on first read after its time until A3's scheduler. No reader sees a late bulletin.                                                                                             |
| Publish switch (accepted draft, published, scheduled, archived)                                                                                                                 | **Changed**: the switch is published ↔ draft; archive is in the form. The toggle-to-scheduled bug (never publishes) is not copied.                                                                   |
| Duplicate as "<title> (Copy)", draft, current user                                                                                                                              | **Kept**. **Changed**: the PDF is copied, not shared.                                                                                                                                                |
| Hard delete, removes the files                                                                                                                                                  | **Kept**. **Changed**: removes only its own file, never a shared one.                                                                                                                                |
| View row action and Show page with an inline PDF preview                                                                                                                        | **Changed**: View shows details and an **Open PDF** button that opens the browser's own PDF viewer through a 5-minute link. No inline preview, so the admin CSP stays strict.                        |
| Views counted on admin show                                                                                                                                                     | **Kept**                                                                                                                                                                                             |
| Downloads counted on the admin and public download routes                                                                                                                       | **Changed** (project owner decision, 2026-12-06): admin downloads are counted, CDN downloads are not. The Downloads stat will mostly count staff downloads.                                          |
| `publish_date` kept on drafts and used as the shown and sort date                                                                                                               | **Kept** as `publish_date`                                                                                                                                                                           |
| Public JSON list and download routes                                                                                                                                            | **Changed**: replaced by the `engagement.bulletins` collection (C2 serves it). Draft PDFs are never downloadable.                                                                                    |
| Rich text bulletin                                                                                                                                                              | **Added** (roadmap decision): "Write in the app"                                                                                                                                                     |
| Email and notification switches on save                                                                                                                                         | **Moved** to A3                                                                                                                                                                                      |
| Bulletins page template edit and save-settings                                                                                                                                  | **Moved** to C4 and C7 (Jellycube)                                                                                                                                                                   |
| Mobile `GET /api/(v1/)mobile-app/bulletins`: `{success, data:[{id, title, date "F j, Y", description, pages, badge "Current" on the first, pdf_url}]}`, published, newest first | **Moved** to A10 (compatibility router), built from this collection                                                                                                                                  |
| Unused columns: type, start and end date, description, tags, custom tags, banner image, quick links, auto archive, notification and email settings                              | **Dropped**: no Laravel screen writes or reads them                                                                                                                                                  |
| Request dumps in the application log                                                                                                                                            | **Dropped** (rule 5)                                                                                                                                                                                 |
| No audit                                                                                                                                                                        | **Changed**: save, status change, duplicate and delete write audit events, and permission denials are audited as Mass Times does (`engagement.service_times.saved`, `engagement.permission.denied`). |

## Out-of-band

- **Project owner decision (2026-12-06):** CDN downloads are not counted (Laravel counted public downloads). Counting through an API redirect or from CDN logs was considered and not chosen.
- **ADR 0025 (project owner decision, 2026-12-06):** a file that a community publishes to the open web may be cached by the CDN. It also says this store is not yet the restricted file store.
  - The ADR changes rule 1 in AGENTS.md §1 and architecture §7.3, and adds the files rows to the architecture's AWS table.
  - The rule-1 exception text: _"A file a community publishes to the open web is public content. It may be cached by the CDN outside Australia while it is published. Drafts, restricted files and any minor's file never are."_
- **Legal (owner follow-up, not blocking):** the customer terms and the privacy statement should say that published bulletins and other public files are delivered through a global CDN.
- **New subprocessor:** none. CloudFront and S3 are AWS, already the platform's provider (ADR 0009).
- **New AWS services:** none. S3, KMS, CloudFront and ACM are already in use for the admin site.
