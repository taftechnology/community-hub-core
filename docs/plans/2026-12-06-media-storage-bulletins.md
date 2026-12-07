Spec: docs/specs/2026-12-06-media-storage-bulletins.md

# Plan: Media storage and Bulletins

Slug: media-storage-bulletins
Status: approved (2026-12-06, Abdus Salam)
Branch: feat/2026-12-06-media-storage-bulletins
Sensitive: yes (encryption, residency, tenancy, public website collection). The owner's assistant runs the second review in a fresh session when the PR opens (AGENTS.md §2).

## Shape

Nine tasks, one commit each, in this order. Each task starts with its failing test. Each runs `pnpm gate` before it reports.

| #   | Task                                                            | Main files                                                                                                                                    |
| --- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Terraform checker allows the files CDN certificate              | `tooling/checks/terraform-invariants/`                                                                                                        |
| 2   | `aws-files` module, admin CSP, and the AU region wiring         | `infra/modules/aws-files/`, `aws-admin-static/`, `aws-ingress/`, `infra/regions/au/`, `.github/workflows/ci.yml`                              |
| 3   | `core/files` scaffold, migration, manifests, `bulletins.manage` | `modules/core/files/` (package, manifest, `db/schema.ts`), `packages/db/drizzle/0027_*`, engagement schema and manifest, permission catalogue |
| 4   | `core/files` domain, ports and service                          | `modules/core/files/`                                                                                                                         |
| 5   | S3 and CloudFront adapters, env, file routes                    | `apps/api/src/files/`, `apps/api/src/env.ts`, `apps/api/src/files-routes.ts`                                                                  |
| 6   | Bulletins domain, repository, projection, contracts             | `modules/features/engagement/`, `packages/contracts/src/bulletins.ts`, `files.ts`                                                             |
| 7   | Bulletin routes                                                 | `apps/api/src/bulletin-routes.ts`                                                                                                             |
| 8   | Admin Bulletins screens                                         | `apps/admin/src/bulletins*.tsx`, `nav.tsx`, `shell.tsx`                                                                                       |
| 9   | ADR 0025, rule 1, architecture, roadmap and work split          | `docs/adr/0025-*`, `AGENTS.md`, `architecture.md`, `docs/roadmap.md`, `docs/work-split.md`                                                    |

**Migration wave:** expand only. Task 3 adds three tables and widens one check constraint. Nothing is dropped or narrowed. The deployed service ignores the new tables until tasks 5 to 7 ship.

**Rollback:**

- **Code:** revert the merge commit.
- **Data:** the tables are new. A follow-up migration drops them only after the code that uses them is gone (AGENTS.md §7).
- **Infrastructure:** the project owner removes `module "files"` and `aws_iam_role_policy.files` and applies.
  - The buckets have `force_destroy = false`, so they must be emptied first. That's deliberate.
  - The files key enters its 30-day deletion window.
- **Public copies:** empty the public bucket and invalidate `/*` to withdraw every published copy at once.

A probe of tasks 1 and 2 already ran outside the repo (see "Terraform probe" at the end). Its diff is a reference for the implementer, not a commit.

---

## Task 1: Terraform checker allows the files CDN certificate

**Why first:** task 2 adds an ACM certificate and its validation in `us-east-1`. The invariants checker rejects that today, except in `aws-admin-static`.

- **Test first:**
  - Add fixture `files-viewer-certificate`, a copy of `viewer-certificate` under `infra/modules/aws-files/` with `aws_acm_certificate.files` and `aws_acm_certificate_validation.files` in `us-east-1`. It must pass.
  - Add must-fail fixtures:
    - `files-bucket-us-east-1`: `aws_s3_bucket.files` with `region = "us-east-1"` in `aws-files`.
    - `files-cloudfront-us-east-1`: a different resource name in `aws-files`, for example `aws_acm_certificate.other`.
  - Both must report `region argument must be var.aws_region`.
- **Change:** in `check.ts`, `isViewerCertificate` accepts `aws-files` with resource name `files`, the same way it accepts `aws-admin-static` with name `admin`. Add a `FILES_MODULE` path constant.
- **Proof:** `pnpm --filter @community-hub/check-terraform-invariants test` passes. Reverting `check.ts` makes `files-viewer-certificate` fail.
- **Must not break:** the existing fixtures (`admin-bucket-us-east-1`, `region-us-east-1` and the rest) still fail as before.

## Task 2: `aws-files` module and its wiring

**Files:**

- New `infra/modules/aws-files/`: `main.tf`, `variables.tf`, `outputs.tf`, `versions.tf`, `.terraform.lock.hcl` (copied from `aws-admin-static` so the lock hashes match), and `tests/files.tftest.hcl`.
- `infra/modules/aws-ingress/`:
  - new optional variable `files` (object of `bucket`, `public_bucket`, `public_base_url` and `distribution_id`, default `null`);
  - the four `FILES_*`/`PUBLIC_FILES_*` environment entries, added only when it is set;
  - new output `public_zone_id`, returning the existing `local.public_zone_id`.
- `infra/regions/au/main.tf`:
  - `module "files"`, with no count, in both environments. `zone_id` is `coalesce(module.ingress.public_zone_id, "ZUNUSED")`, so the existing `staging_without_zone_id_fails` run still fails on its own precondition. `admin_origin` is `"https://admin.${local.zone_name}"`.
  - `aws_iam_role_policy.files` on `module.envelope.task_role_name`.
  - `files = {...}` passed to `module.ingress`.
- `infra/regions/au/tests/cell.tftest.hcl`:
  - add a `mock_resource "aws_cloudfront_distribution"` with a fixed `id` and `arn`;
  - add one assert each in `staging_image_set` and `prod_image_set`;
  - prod's service environment count goes from 20 to 24.
- `infra/modules/aws-admin-static/`:
  - new required variable `upload_origin`, validated as one bucket's `https://<bucket>.s3.ap-southeast-2.amazonaws.com` host;
  - `connect-src` gains `${var.upload_origin}`;
  - the pinned CSP string in `tests/admin.tftest.hcl` is updated;
  - a must-fail run `upload_origin_must_be_one_sydney_bucket` passes `https://*.amazonaws.com`.
  - The root passes `module.files.upload_origin`, a new output of `aws-files`.
- `.github/workflows/ci.yml`: add `infra/modules/aws-files` to the terraform matrix. The local gate reads this matrix (`tooling/checks/gate`), so nothing else lists directories.

**What the module creates:**

- **Private bucket `<name>-files`:**
  - its own KMS key (rotation on, 30-day deletion window), with SSE-KMS and a Bucket Key;
  - versioning on, all public access blocked, bucket-owner-enforced ownership;
  - lifecycle: `uploads/` expires after 1 day (with incomplete multipart uploads aborted after 1 day); old versions under `files/` expire after 30 days;
  - CORS allows `POST` from the admin origin only;
  - the bucket policy denies any request not made over TLS.
- **Public bucket `<name>-public-files`:**
  - SSE-S3, all public access blocked, bucket-owner-enforced ownership;
  - the policy allows `s3:GetObject` on `p/*` only to this distribution (Origin Access Control, `AWS:SourceArn`), and denies non-TLS requests.
- **CloudFront distribution** for `files.<zone>`:
  - an ACM certificate in `us-east-1` with DNS validation;
  - `GET` and `HEAD` only, redirect to HTTPS, TLS 1.2 (`TLSv1.2_2021`) as the minimum;
  - default and maximum cache TTL 3,600 seconds;
  - a response headers policy with `nosniff`, `no-referrer` and HSTS;
  - a Route 53 alias record.
- **Output `task_policy`:**
  - `s3:GetObject`, `PutObject` and `DeleteObject` on `files/*` and `uploads/*` of the private bucket;
  - `PutObject` and `DeleteObject` on `p/*` of the public bucket;
  - `kms:GenerateDataKey` and `kms:Decrypt` on the files key;
  - `cloudfront:CreateInvalidation` on this distribution only.

**Test first.** `tests/files.tftest.hcl` uses the asserts from the probe, `run "happy"` plus two must-fail runs (`aws_region = "us-east-1"` and an `http://` admin origin), each with `expect_failures`. The asserts pin spec security settings 1 to 5 and 10:

| Spec setting                            | Assert                                                                                                                                                | Source change that must make it fail (run once, never committed)                     |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1. Public access blocked; OAC-only read | both public-access blocks are fully on; the public policy has exactly one Allow, for CloudFront with `AWS:SourceArn`; the private policy has no Allow | `restrict_public_buckets = false`; the condition key switched to `AWS:SourceAccount` |
| 2. Own rotating key with a Bucket Key   | SSE `aws:kms` with `aws_kms_key.files.arn`, `bucket_key_enabled`, `enable_key_rotation`                                                               | `bucket_key_enabled = false`; `enable_key_rotation = false`                          |
| 3. TLS only                             | each bucket policy has one `Deny s3:*` on `aws:SecureTransport = false`                                                                               | condition value `"true"`                                                             |
| 4. CORS                                 | methods exactly `["POST"]`, origins exactly the admin origin                                                                                          | add `"PUT"`                                                                          |
| 5. Versioning and lifecycle             | versioning `Enabled`; `uploads/` expires after 1 day; `files/` keeps old versions 30 days                                                             | `Suspended`; `days = 7`                                                              |
| 10. Task role scope                     | the task policy's resources are exactly the five ARNs/prefixes; no `Deny`; no `s3:*`                                                                  | KMS resource `"*"`                                                                   |
| CDN TLS and cache                       | the certificate is in `us-east-1` for `files.<zone>`; minimum TLS 1.2; GET and HEAD only; max TTL 3,600; `nosniff`                                    | `minimum_protocol_version = "TLSv1"`; `max_ttl = 86400`                              |
| 11. Admin CSP                           | `aws-admin-static` pins the full CSP string with the one bucket host; `https://*.amazonaws.com` fails validation                                      | widen the validation regex to accept `*`                                             |

**Proof:**

- `terraform test` in `aws-files`: 3 pass.
- In `regions/au`: 16 pass.
- In `aws-ingress`: 26 pass.
- In `aws-admin-static`: 2 pass.
- `terraform fmt -check`, `validate` and `tflint` are clean.
- `pnpm check:boundaries` is clean once task 1 is in.

**Must not break:**

- Every resource region is `var.aws_region`, except the two certificate resources, which are allowed by task 1.
- No NAT gateway, load balancer or interface endpoint.
- Staging stays parked: no `tfvars` change.

**Not in this task:** applying. The project owner applies staging and production after merge (see "After merge").

## Task 3: `core/files` scaffold, migration, manifests and the permission

**Files:**

- `pnpm-workspace.yaml` gains `modules/core/files`, so turbo runs its lint, typecheck and tests in the gate.
- The `modules/core/files/` scaffold:
  - `package.json`, `tsconfig.json`, `tsconfig.test.json`, `vitest.config.ts`;
  - `module.manifest.ts`, with `key: "core.files"`, `permissions: []`, `ports: ["ObjectStore", "PublicFileCdn"]`, and `dataClasses` for every `files` and `public_file_removals` column;
  - `public/index.ts`, exporting the schema only for now;
  - `db/schema.ts`, holding `app.files` and `app.public_file_removals`.
- `modules/features/engagement/db/schema.ts` gains `app.bulletins`. The engagement `module.manifest.ts` gains `bulletins.manage`, `website.collections` `engagement.bulletins`, the bulletins `dataClasses` and `requires: ["core.usage", "core.files"]`. Its `manifest.test.ts` expectations are updated in this task.
- Columns, checks and classes follow the spec's Data section exactly:
  - `files.status` is `pending`, `checked`, `ready` or `discarded`, plus an `etag` column;
  - `bulletins.publish_date`;
  - `bulletins.file_id` is unique;
  - `public_file_removals` has the primary key (`community_id`, `object_key`).
- `packages/db/drizzle.schema.ts` exports the new schemas.
- The migration is generated with drizzle-kit (`0027_<name>.sql`; renumber per `docs/work-split.md` if another lane merges `0027` first). It includes:
  - `ENABLE` and `FORCE ROW LEVEL SECURITY` and the tenant policy on all three tables, written the way `service_times` does;
  - `bulletins.file_id` → `files(id)` as a composite foreign key with `org_id` and `community_id`, so a file from another community cannot be referenced;
  - no foreign key on `author_user_id`. It keeps the ID, and the list shows "Unknown" when it no longer resolves;
  - the `custom_role_permissions` check constraint gains `'bulletins.manage'`.
- **Permission:** `bulletins.manage` added to:
  - `packages/contracts/src/access.ts` (the list and the boolean shape);
  - `packages/policy/src/decide.ts`: in `CATALOGUE`, and in `content_editor`;
  - `modules/core/access/domain/role.ts`;
  - `modules/core/access/db/schema.ts`.

**Test first:**

- `db/schema.test.ts` in both modules assert the columns, checks, the unique `file_id`, RLS, FORCE RLS and the composite foreign key.
- Both `manifest.test.ts` files assert the permission, the collection and that every column is classified.
- `packages/db` `generate.test.ts` fails until the migration is committed.
- Tenant-isolation integration tests on all three tables: with org A's scope, a select, update and delete on org B's rows return nothing and change nothing. An insert with org B's `org_id` is refused by RLS.
- Policy test: `content_editor` holds `bulletins.manage`, `staff` doesn't, and `community_admin` does.
- A database test: inserting a second bulletin with the same `file_id` fails.

**Security settings pinned:**

| Spec setting               | Test                                                  | Must-fail change                                  |
| -------------------------- | ----------------------------------------------------- | ------------------------------------------------- |
| 13. One file, one bulletin | the database test above, and the save check in task 6 | drop the unique constraint on `bulletins.file_id` |

**Proof:** `pnpm gate` passes, including `schema-rls`, the manifest tests and the drizzle generate test.

**Must not break:** rule 2. Every table has `org_id`, RLS and FORCE RLS, and tenant scope is set with `set_config(..., true)` only.

## Task 4: `core/files` module

**Files:** in `modules/core/files/`, task 3's `module.manifest.ts` and `package.json` are extended (ports and dependencies), and `public/index.ts` gains the service exports. New: `domain/`, `ports.ts`, `infrastructure/`, `test-support/`, and the tests.

- **Domain:**
  - `PURPOSES = { bulletin_pdf: { contentTypes: ["application/pdf"], maxBytes: 52_428_800, permission: "bulletins.manage" } }`.
  - `checkSignature(bytes, contentType)`: `%PDF-` within the first 1,024 bytes.
  - The key builders `uploadKey(scope, uploadId)`, `fileKey(scope, fileId)` and `publicKey(randomId)` accept UUIDs only. Anything else throws.
- **Ports:**
  - `ObjectStore`: `presignPost`, `head`, `readPrefix(key, bytes)`, `copy`, `delete`, `presignGet`, `putPublicCopy` (copy from private to public) and `deletePublic`.
  - `PublicFileCdn`: `invalidate(path)`.
- **Service** (every call runs inside a `withAppTransaction` scope):
  - `createUpload(scope, actor, {purpose, contentType, size})`: checks the purpose's permission and limits, inserts a `pending` row, and returns the presigned POST (10 minutes, exact key, exact content type, `content-length-range` 1 to `maxBytes`).
  - `completeUpload(scope, actor, uploadId)` loads the row in scope.
    - A `checked` or `ready` row returns its ID (idempotent).
    - A `pending` row runs `head` (size and ETag), the size check, `readPrefix(1024)` and the signature check.
    - On a pass it records the ETag and sets `checked`. The object stays in `uploads/`.
    - On a fail it deletes the upload and the row and throws `FileRejected(reason)`.
  - `prepareAttach(scope, fileId, purpose)` runs **before** the save transaction. It refuses any file outside the scope, of another purpose, or not `checked` or `ready`. For a `checked` file it runs `head` on the `files/` key; if the object is missing, it copies `uploads/` to `files/` with `CopySourceIfMatch` = the ETag. It never deletes the upload (the 1-day lifecycle does).
  - `claimForAttach(tx, scope, fileId, purpose)` runs **inside** the save transaction. It locks the row with `FOR UPDATE`, repeats the scope, purpose and status checks, refuses a file already referenced by another bulletin (checked by the caller's query in task 6), and sets `ready`. It makes no S3 call.
  - `discard(tx, scope, fileId)` sets `discarded`, in the transaction that replaces or deletes the bulletin's PDF.
  - `sweepStale(scope)`, in its own transaction: deletes the `files/` object of each `discarded` row and each `checked` row older than 24 hours, then those rows, and deletes `pending` rows older than 24 hours. A failed object delete keeps its row. It runs at the start of `createUpload` and of the bulletins `list`.
  - `copyFile(scope, fileId)` (for duplicate) and `openUrl(scope, fileId)` (5 minutes, filename always `bulletin.pdf`).
  - `publishCopy(scope, fileId)`: copies to `p/<random>.pdf` with `MetadataDirective: REPLACE`, `ContentType: application/pdf` and `CacheControl: public, max-age=3600`, and returns the key. `deletePublicCopy(key)` is used when a commit fails or a promotion race is lost.
  - `queueRemoval(tx, scope, key)` inserts into `public_file_removals`. `drainRemovals(scope)` deletes each queued object, sends **one** invalidation for all their paths, and deletes the rows. It leaves any row whose step failed, for the next call.
- **Test support:** in-memory `ObjectStore` and `PublicFileCdn` fakes that record calls and can be told to fail.

**Test first:**

- Unit:
  - The signature check accepts `%PDF-` at byte 0 and at byte 900, and refuses a PNG, an empty file and `%PDF-` at byte 1,030.
  - The key builders refuse `../x`, an empty string and a non-UUID.
  - The purpose table refuses an unknown purpose.
- Integration, with Postgres and the fakes:
  - Upload then complete ends `checked` with the object still under `uploads/`. A second complete returns the same ID. `prepareAttach` then `claimForAttach` ends `ready` with the object at `files/<org>/<community>/<id>`.
  - **Retried save:** `prepareAttach`, then a save transaction that is rolled back (injected), leaves the file `checked`. A second `prepareAttach` makes no copy (the fake shows one copy in total), and the second save ends `ready`.
  - `sweepStale` removes a 25-hour-old `checked` row and its `files/` object, keeps a 23-hour-old one, and removes a `discarded` row and its object at any age. With the fake store failing the delete, the `discarded` row stays.
  - `drainRemovals` with three queued keys sends one invalidation with three paths. With the fake CDN failing, all three rows stay.
  - Wrong type and oversize both end with no row and no object.
  - Completing another community's `uploadId` returns not-found (RLS), and the fake shows no S3 call.
  - A caller without `bulletins.manage` is refused before any row or S3 call.

**Security settings pinned:**

| Spec setting                                       | Test                                                                                                                                                             | Must-fail change                                              |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 6. Presigned POST pins key, type, size, 10 minutes | The fake receives exactly those conditions and that expiry                                                                                                       | Drop the `content-length-range` condition                     |
| 7. Type check and ETag pin                         | PNG and late-`%PDF-` cases are refused; the fake rejects a copy whose `CopySourceIfMatch` differs from the stored object's ETag, and `claimForAttach` then fails | Search 2,048 bytes instead of 1,024; drop `CopySourceIfMatch` |
| 8. Server-built keys and scope                     | Cross-community `uploadId` and missing permission both refused with no S3 call                                                                                   | Build the key from a client value                             |

**Must not break:**

- Rule 5: logs carry file ID, purpose, size, outcome and error class only. A test captures logs and asserts that no title, file name or key appears.
- `domain/` stays framework-free (the boundaries test).

## Task 5: S3 and CloudFront adapters, env, file routes

**Files:**

- `apps/api/src/files/s3-object-store.ts` and `cloudfront-cdn.ts`, with their tests.
- `apps/api/src/env.ts`: four optional variables. All four or none, otherwise startup fails. `PUBLIC_FILES_BASE_URL` must be `https://` with no path.
- `apps/api/src/files-routes.ts`: `POST /v1/files/uploads` and `POST /v1/files/uploads/complete`.
- Wire-up in the server and router.
- `apps/api/package.json`: `@aws-sdk/client-s3`, `@aws-sdk/s3-presigned-post` and `@aws-sdk/client-cloudfront`, at the same `^3.758.0` line as the existing SDK packages.

**Test first:**

- Adapter unit tests stub `send`, as `aws-kms-adapter.test.ts` does. They assert the exact commands:
  - `CopyObject` sets no ACL;
  - the public copy sends `MetadataDirective: REPLACE`, `ContentType: application/pdf` and `CacheControl: public, max-age=3600` (spec setting 12; must-fail: drop `MetadataDirective`);
  - the move to `files/` sends `CopySourceIfMatch`;
  - `GetObject` uses `Range: bytes=0-1023`;
  - the presigned POST conditions, and that the returned `url`'s origin equals the bucket's virtual-hosted Sydney host, the value Terraform passes to the admin CSP as `upload_origin` (the client sets `forcePathStyle: false` and `region: "ap-southeast-2"`; must-fail: `forcePathStyle: true`);
  - the `CreateInvalidation` path is `/p/<id>.pdf`;
  - a timeout and an AWS error become `files_failed` with an error class, and never carry a key or bucket name in the message.
- `env.test.ts`: three of the four variables set fails startup; an `http://` base URL fails.
- Route tests:
  - 503 `files_unavailable` when the env is unset;
  - 401 without a session, 403 without the permission;
  - 422 `file_rejected` with the reason;
  - a non-JSON body returns 415;
  - billing write-guard behaviour matches `engagement-routes`;
  - the community slug goes in the body, never in the path.

**Security settings pinned:**

| Spec setting                  | Test                                                                                                        | Must-fail change         |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------ |
| 11. Admin CSP host (API side) | the presigned POST `url` origin equals the virtual-hosted Sydney bucket host                                | `forcePathStyle: true`   |
| 12. Public copy metadata      | `CopyObject` to the public bucket sends `MetadataDirective: REPLACE`, the content type and the cache header | drop `MetadataDirective` |

**Proof:** `pnpm gate`. A new test in `apps/api` (`aws-sdk-imports.test.ts`) scans the source tree and fails if any file outside `apps/api/src/files/` imports `@aws-sdk/client-s3`, `@aws-sdk/s3-presigned-post` or `@aws-sdk/client-cloudfront`.

**Must not break:** rule 1. Both clients are built with `region: "ap-southeast-2"`; CloudFront is a global API, and its call carries only the path. A test asserts the S3 client region.

## Task 6: Bulletins domain, repository, projection and contracts

**Files:**

- `packages/contracts/src/files.ts` and `bulletins.ts` (request and response schemas, plus `bulletinsCollectionItem`).
- In `modules/features/engagement/`:
  - `domain/bulletins.ts`: publish rules, status transitions, duplicate title, download filename;
  - `domain/bulletins-projection.ts`;
  - `infrastructure/bulletins.ts`: the repository, `promoteDue`, the counters and bulk delete;
  - `module.manifest.ts`: the permission, the collection, `dataClasses` and `requires: ["core.files"]`.
- Reuse the existing `sanitise.ts`, with its own 100,000-character limit.

**Test first:**

- **Unit:** `decidePublish(now, input, existing)` covers each Laravel case:
  - a draft with a past date stays a draft;
  - Publish with no date is published;
  - Publish with a future date is scheduled;
  - a published bulletin saved with the same date has an unchanged `published_at`;
  - the switch from scheduled to published clears `publish_at`.
- **Unit:** `publish_date` rules. Publish with no date sets today in the sent zone. A draft keeps its picked date. A past date publishes now and keeps the date.
- **Projection must-fail test** (spec setting 9):
  - The fixture community has a published PDF bulletin, a published text bulletin, a draft and a not-yet-due scheduled bulletin. The draft's and the scheduled bulletin's titles name a synthetic minor ("Baptism of Ava Testchild, 4").
  - The projection returns exactly the two published items. Its keys are exactly the allow-list.
  - The serialised output contains neither the minor's name nor `views`, `downloads` or `author`.
  - The test fails if the projection spreads the row, or drops the status filter.
- **Integration:**
  - `promoteDue` copies outside the transaction, then runs the conditional `UPDATE … WHERE status = 'scheduled' AND publish_at <= now()`.
    - Two concurrent `promoteDue` calls on one due bulletin end with one public object recorded, and the loser's copy deleted. The fake shows two copies and one delete.
    - A failing copy leaves that bulletin `scheduled`, the rest promoted, and the call successful.
  - Unpublish, archive and delete commit with the key queued in `public_file_removals`. Then `drainRemovals` deletes the object and invalidates. With the fake CDN failing, the bulletin change is still saved, the row stays, and the next `list` retries it.
  - Publish whose commit fails (injected) deletes its own public copy.
  - Save with a file already held by another bulletin, a file of another community, or a `pending` file is refused.
  - Duplicate copies the file, so deleting the copy leaves the original's object in place.
  - Bulk delete of 101 IDs is refused.
  - Tenant isolation: bulletins of community B are invisible from community A for list, get, save, duplicate, delete and download.

**Must not break:**

- Rule 4: the bulletins collection has no person fields, and the must-fail test proves drafts never leak.
- AGENTS.md §6 public website rule: an allow-list projection, with a must-fail test containing a restricted field and a minor fixture.

## Task 7: Bulletin routes

**Files:** `apps/api/src/bulletin-routes.ts` and its tests, and the four audit names (`engagement.bulletin.saved`, `.status_changed`, `.duplicated`, `.deleted`), each registered with literal `defineAuditAction` and `defineAuditPurpose` calls in `modules/features/engagement/public/index.ts` beside `engagement.service_times.saved`. Denials reuse `engagement.permission.denied`. The routes from the spec's Contracts follow `engagement-routes.ts`: JSON only, body slug, `holdsPermission(bulletins.manage)`, `guardEntitlement(module.engagement)`, and `guardWrite` on writes. Audit events are written for save, status change, duplicate and delete, through `appendAuditEvent`, and a denial is audited as `engagement-routes.ts` audits its denials. This follows the Mass Times save, which already audits `engagement.service_times.saved`. Their fields are the bulletin ID, the action and the actor only, never the title.

**Test first:**

- Route unit tests: each route returns 403 without the permission; an unentitled community is refused; the billing read-only guard blocks writes; every bad body is a 400.
- **`list` housekeeping:** `list` first runs `drainRemovals`, `sweepStale` and `promoteDue`, each in its own transaction and each best-effort. A failure in any of them is logged with its error class only and never fails the read: a test injects a failure in each and still gets a 200 with the rows. They also run when the community is billing read-only, because they only finish changes made before (a scheduled publish, or removing a public copy). `guardWrite` applies to user writes only. A test pins both cases.
- `bulletin-routes.integration.test.ts`: full flows against Postgres with the fakes, including a scheduled bulletin that appears in `list` once the injected `now` passes its time.
- `view` adds one to `views`; `get` and `open` add nothing; `download` adds one to `downloads`. Each URL comes from the fake, and its disposition filename is `bulletin.pdf`.
- The author name comes from the same lookup the Users & Roles list uses (`loadDirectory` user links in `apps/api/src/access-routes.ts`). An unresolved author is "Unknown".

**Must not break:** rule 5. There are no IDs or personal data in paths; a test lists the registered paths and checks that none contains `:` or `{`.

## Task 8: Admin Bulletins screens

**Files:** `apps/admin/src/bulletins.tsx` (the list), `bulletin-view.tsx`, `bulletin-form.tsx`, `bulletins-api.ts`, `file-upload.ts` (the presigned POST with progress and cancel, via `XMLHttpRequest`), a CSV helper reusing the escaping rule from `modules/features/groups/domain/csv.ts` (moved to `packages/ui` or `packages/kernel` if the admin cannot import a module's domain), `nav.tsx` and `shell.tsx`, all composed from `packages/ui` (shadcn).

**Test first** (Vitest and Testing Library, as the existing admin screens are tested):

- **List:**
  - the stat cards' totals;
  - title search, status filter and the date range filter the rows;
  - the empty, loading, error and no-match states;
  - the publish switch calls `set-status`;
  - bulk delete confirms once;
  - the CSV has exactly the six columns, and a title of `=SUM(A1)` is escaped.
- **Form:**
  - title required and at most 255 characters;
  - picking a `.png` shows "Only PDF files can be uploaded" without calling the API;
  - a 60 MB file shows the size message;
  - an upload shows progress and can be cancelled;
  - a server `file_rejected` shows its reason;
  - Write-in-the-app hides the upload;
  - the date and time are sent as `publishAt` (ISO) and `publishDate`;
  - the date field appears only for Publish.
- **View:** shows title, status, dates, counts and **Open PDF**, which opens the URL from `open` in a new tab. A text bulletin shows its sanitised HTML.
- **Nav:** Bulletins shows the upgrade prompt when the community lacks `module.engagement`, and is hidden without `bulletins.manage`.
- **Accessibility:** axe passes on the list and the form (WCAG 2.2 AA is a merge gate, D16).

**Must not break:** D17 (no analytics SDK) and rule 5 (no IDs in admin URLs beyond the route; the bulletin being edited is kept in state, not in the path).

## Task 9: ADR, rule 1, architecture, roadmap and work split

**Files:**

- `docs/adr/0025-published-files-on-the-cdn.md`: context, decision, consequences and alternatives (the API redirect, which the project owner chose not to use on 2026-12-06). It also says this store is not yet the restricted file store; B6 and B10 add a restricted purpose before any child's file uses it.
- `AGENTS.md` §1 rule 1: add the exception sentence from the spec's Out-of-band section.
- `architecture.md`:
  - §5 and the AWS table: the files and public files rows;
  - §7.3: the exception;
  - the region-check paragraph: "the CloudFront viewer certificate" becomes "the CloudFront viewer certificates (admin and files)";
  - §15.5: the `engagement.bulletins` row matches the projection fields.
- `docs/roadmap.md`: Bulletins **done**, and media storage done in the Engagement summary; the snapshot's last shipped and next chunk updated. The Public Content API row (C2) gains: "run Bulletins promotion before serving; no cache longer than the next due `publish_at`".
- `docs/work-split.md`: A2 marked done in its notes. The cross-lane waits on A2 are now open.

**Test first:** none. This task is docs only. `prettier --check` and the traceability check must pass.

**Must not break:** the roadmap commit is the last commit on the branch.

---

## After merge (project owner)

1. Apply staging (the owner's assistant may run it in the owner's terminal with each command approved, AGENTS.md §6). This creates the buckets, key, distribution and DNS while staging stays parked. The same apply updates the admin site's CloudFront response headers policy, so the new CSP is served with no republish.
2. Apply production the same way, run by the project owner.
3. Add `terraform (infra/modules/aws-files)` to the `main` ruleset's required checks.
4. The next milestone proof (A1) covers the upload, publish, unpublish and CDN removal on the staging hostname. The PR names it.

## Terraform probe (AGENTS.md §4)

Run on 2026-12-06 in a scratch worktree of `origin/main` (8545afb7), outside the repo. Nothing was committed. Nothing was applied, and no real var file was read.

- `infra/modules/aws-files`:
  - `terraform test`: 3 passed (`happy`, `region_must_be_sydney`, `admin_origin_must_be_https`).
  - Each of 11 weakening edits (public access, Bucket Key, key rotation, TLS deny, CORS methods, versioning, upload expiry, OAC source, minimum TLS, KMS resource scope, max TTL) made `happy` fail.
- `infra/regions/au`: `terraform test`, 16 passed, with the wiring and asserts above.
- `infra/modules/aws-ingress`: `terraform test`, 26 passed.
- `infra/modules/aws-admin-static` with the `upload_origin` CSP change: 2 passed, including the must-fail `https://*.amazonaws.com` run.
- `tflint` on `aws-files`: clean.
- `pnpm check:boundaries` reported exactly the two certificate resources as `region argument must be var.aws_region`. Task 1 exists for that.
- Three asserts were rewritten during the probe:
  - `try()` around lifecycle and condition lookups;
  - `one()` for set-typed blocks;
  - root tests read module outputs only, not module internals.
