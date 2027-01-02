# ADR 0043: Form attachments are a restricted file purpose

- Status: accepted (O4 and O5, project owner, 2026-12-20)
- Date: 2026-12-22
- Spec: docs/specs/2026-12-20-forms-uploads-conditional-logic.md
- Plan: docs/plans/2026-12-20-forms-uploads-conditional-logic.md
- Related: ADR 0017, 0025, 0035
- Amended by: [ADR 0056](0056-deleted-lists.md) (point 8: when a form is deleted, a child's attachments and unused uploads go at once, and an adult's stay until the form is deleted for good)
- Builds on: ADR 0025 items 6 and 12 (that ADR is not edited); architecture 7.3 and 12

## Context

ADR 0025 made the files store for published files and said it was not the restricted file store.
It named B6 and B10 as the chunks that would add a restricted purpose. Forms uploads need one
sooner. A restricted private-bucket purpose may already exist on main or on an open branch
(certificate PDFs); this ADR adds another and does not claim to be the first. A visitor to a
parish website, signed out, sends a file that staff later open. The visitor may be a child.

## Decision

1. A purpose `form_attachment` is added to `core/files`. It is restricted: private bucket only, never
   copied to the public bucket, never on the CDN, short-lived presigned links only. `publishCopy` and
   `copyFile` refuse it. It has no user permission: only a visitor creates it and only the forms
   module attaches and opens it.
2. Types, decided by content: pdf, jpg, jpeg, png, gif, webp, doc, docx, xls, xlsx, txt and csv, at
   most 10 MiB (10,485,760 bytes). A field takes one file, a form has at most three file fields, and
   a file field is not allowed inside a repeater. Macro-enabled Word and Excel (docm, xlsm, or a
   docx or xlsx holding a macro part, read from the zip central directory by entry name, with case,
   percent-encoding and control characters normalised or refused) are refused. Legacy doc and xls
   files are checked by header only and can hold macros; a macro part under a renamed part name is
   not seen. A docx or xlsx whose zip uses zip64 end records is refused too. No scanning service. The move into `files/` is pinned to the checked ETag. No URL is
   ever issued for an upload that is not attached to a saved submission.
3. Only PDF and raster images (png, jpeg, gif, webp) open inline, on private presigned links from
   the private bucket. The `Content-Type` is pinned from the verified bytes, every other type is
   saved (`attachment`), and every presigned GET of this purpose sets `ResponseCacheControl:
no-store`. A download name is never the visitor's own.
4. A signed-out visitor uploads through a presigned POST made by the API after Turnstile and a
   keyed-hash rate limit (`forms.upload`, 10 a minute). An upload token is single-use and valid for
   one hour, bound to the community, form version and field key. At most 100 unclaimed uploads may be
   live per community. `files.created_by` is null for these files, and only for this purpose. The
   trace is the single-use upload token in `app.form_submission_files` (migration `0061_form_submission_files`).
5. A file is checked (size, signature) before the submission is saved. A failed, refused or oversize
   upload saves no submission.
6. Who opens:
   - An adult's attachment: a holder of `enquiries.view` (and `people.restricted.read` for a restricted
     field). Each open is audited with ids only, and the link is a presigned GET that expires after
     300 seconds. A missing permission answers 403 and writes one ids-only `forms.permission.denied`
     row. A child's submission on this route, or a file of ours that is not ready, writes one row and
     answers 404. An unknown id, a field with no attachment and another community's id answer 404 and
     write nothing. A restricted field is checked before the file is looked up, so the 403 does not
     reveal whether a file exists.
   - A child's attachment: a `community_admin` only, with a fresh second factor for each open (ADR
     0035 item 3). The link is a presigned GET that expires after 60 seconds, for `attachment` only.
     Every refused child attachment open writes one ids-only `forms.permission.denied` row, including
     a fresh-factor refusal, which is written in its own transaction after the factor is consumed and
     answers 500 if that write fails.
7. The Enquiries detail shows an adult's file name, type and size. Print, CSV and the recent card show
   only a placeholder for a file.
8. Deletion: the file goes with its submission, with a form (a form delete collects and locks every
   claimed link row of the form, including rows whose submission is gone but whose file is not yet
   released), or with a purged contact. A staff delete or a contact purge removes the live object keys
   (`files/` and `uploads/`) at delete time. A contact purge releases at most 50 files per call; the
   rest go on later triggers, and the release does not depend on the forms entitlement. The bucket is versioned: a deleted object stays as a
   noncurrent version for 30 days under `files/` (about one to two days under `uploads/`), then S3
   expires it. The product cannot read a noncurrent version, but the bytes exist for that time, as
   backups hold deleted rows until they expire (ADR 0035). Unused uploads older than 24 hours are removed by the next sweep in the community.
9. Residency is unchanged: the bucket and its key are in ap-southeast-2. The purpose never uses the
   public bucket or the CDN; a must-fail test pins this.
10. A child's attachment (O5, decided option A by the project owner, 2026-12-20). A minor's form
    attachment is held in the private Sydney bucket under that bucket's own SSE-KMS key, not under the
    submission's key. The sealed description (name, type, size) is under the submission's key. The
    file opens only for a community admin with a fresh second factor for each open, by a presigned
    link of 60 seconds, with an ids-only audit row. Deleting it removes the live object at once, and
    S3 noncurrent versions expire after 30 days; during that time someone with bucket access could
    recover a deleted child's file, in the same honesty as backup retention (ADR 0035). AGENTS.md
    section 1 rule 4 says so in one sentence. The server cannot know the sender's age before the
    submit, so every upload, a child's included, exists under the bucket key before the age is known;
    the source object is deleted at submit and its noncurrent version expires after the uploads rule
    (one to two days).
11. The upload switch. `FORM_UPLOADS_ENABLED` is off by default. While it is off the upload route
    answers 503, the builder does not offer a file field, publishing a form with a file field is
    refused with 422 `uploads_unavailable`, and a form with a file field cannot be set active. The
    switch stays off until the project owner applies the bucket CORS change (POST from any origin,
    allowed headers unchanged at `*`) in the Terraform for `infra/modules/aws-files`, and then turns it on.

## Consequences

- One migration, `0061_form_submission_files`, is expand only. It adds the link table, drops `NOT NULL`
  on `files.created_by` (guarded by a CHECK that allows null only for `form_attachment`), and widens the
  `files` CHECKs. Nothing is dropped or narrowed on existing data.
- Rule 1's statement that restricted files never reach the CDN now has a store that follows it.
- Hostile files are not scanned. The controls are content checks, no inline except PDF and raster,
  no caching, and a download name that is never the visitor's. Legacy doc and xls macros, renamed
  macro parts and remote template links in docx are residual.
- The bucket accepts a cross-origin POST from any origin; the presigned policy is the guard (O1).
- A presigned S3 link cannot carry `nosniff`; the type is pinned from the verified bytes (N1).
- A child's file is not erased by destroying the submission key; for 30 days after a delete a
  noncurrent version remains in the bucket. This is stated in AGENTS.md section 1 rule 4.
- The routes return 503 until `FORM_UPLOADS_ENABLED` is on, so forms without file fields and the
  conditional-logic rules work without any of the upload infrastructure.

## Alternatives

- (B) A per-submission key for a child's file (SSE-C with a key derived from the submission key, or
  app-layer encryption): erasing by key, but the bucket must allow SSE-C (blocked by default since
  April 2026), the original upload needs version deletion rights, the file would stream through the
  API gateway with an 8 MiB limit, and the key session in core/people changes. Not chosen: cost and
  scope, a chunk of its own.
- (C) A child's submission keeps no files: nothing about a child would sit in a file. Not chosen:
  it loses the parish's files, which parishes need.
- Pass the bytes through the API: no bucket CORS change, a smaller size cap, the service carries file
  bytes. Rejected (O1) for cost and size.
- A scanning service on the prefix: a new billed AWS service, files held until clean (O2). Not chosen.
- Keep Laravel's full type list: svg, zip, rar, mp3 and mp4 cannot be checked by content here (O3).
  Not chosen.
