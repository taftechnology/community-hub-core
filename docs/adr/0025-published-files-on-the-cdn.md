# ADR 0025: Published files on the CDN

- Status: accepted (2026-12-06, Abdus Salam)
- Date: 2026-12-06
- Spec: docs/specs/2026-12-06-media-storage-bulletins.md
- Plan: docs/plans/2026-12-06-media-storage-bulletins.md
- Amends: [ADR 0009](docs/adr/0009-personal-data-on-aws.md) (rule 1 exceptions), architecture §5, §7.2, §7.3 and §15.5, and AGENTS.md §1 rule 1

## Context

Core had no file store. Bulletins, Life events photos, Records documents and Gallery and Media all need one. A community also publishes some files to the open web, such as a weekly bulletin PDF. A visitor to the parish website can open it from anywhere in the world.

Rule 1 keeps personal data in Australia. It lets data leave only to a tenant's own signed-in user, to a support operator under a grant, or to a named subprocessor. Serving a published file from a global CDN is none of those. CloudFront caches a copy at edges outside Australia while the file is published. The project owner decided on 2026-12-06 that this is acceptable for files a community chooses to publish, and for nothing else.

## Decision

1. **Two buckets in `ap-southeast-2`.** The private bucket holds every file as uploaded. It has its own customer-managed KMS key that rotates, an S3 Bucket Key, versioning, and all public access blocked. The public bucket holds copies of published public files only. Both deny any request not made over TLS.
2. **Uploads.** The browser sends a file straight to the private bucket with a short-lived presigned POST. The server builds the key from IDs. The POST pins the content type and a size range. The API then checks the file (type and size) before it accepts it. There is no virus scanning.
3. **The CDN rule.** A file that a community publishes to the open web is public content. It may be cached by the CDN outside Australia while it is published. Drafts, restricted files and any minor's file never are. The rule is in AGENTS.md §1 rule 1 and architecture §7.3.
4. **Only published copies.** On publish, the API copies the file to the public bucket under a random key, and CloudFront serves it on the files hostname. The public bucket is readable only by that distribution (Origin Access Control). On unpublish, archive, replace or delete, the database change commits first and queues the removal. The API then deletes the copy and invalidates its path. A failed removal is retried on every later bulletin call. A browser may keep a copy for up to one hour.
5. **Only one purpose so far.** The store accepts the `bulletin_pdf` purpose. Other modules add their own purposes and rules.
6. **Not the restricted file store.** This store is not yet the restricted file store that architecture §12 describes. It has no purpose for a minor's file, and the public bucket must never hold one. B6 (Life events photos) and B10 (Records documents) add a restricted purpose, with short-lived URLs and no CloudFront, before any child's file uses it.
   - Status note (2026-12-27, project owner): Records documents use the restricted purpose `record_document` (migration `0071`): private bucket only, no public copy, opened by staff who hold `records.manage` through a link that lasts five minutes. It is not for a child's file. Staff confirm on every add that the documents hold no child's details. Decision 12's 30 days apply to it.
   - Status note (2026-12-27, project owner): Volunteers documents use the restricted purpose `volunteer_document` (migration `0072`), under the same rules as `record_document`, for staff who hold `volunteers.manage`. They are PDF, JPEG or PNG up to 10 MB.
7. **Region check.** The files distribution needs a second CloudFront viewer certificate in `us-east-1`. The region check allows it as it allows the admin certificate. The public bucket and the private bucket stay in `ap-southeast-2` and hold no resource outside it.
8. **Counts.** CDN downloads are not counted. Laravel counted public downloads. The admin's own Open and Download calls are counted.
9. **Rule 4 covers the system's data.** No minor's record, field or file feeds a bulletin or the public bucket. What a parish writes in its own bulletin is its own publication, as it was in Laravel.
10. **CloudFront's control plane is global.** The distribution and invalidation API has no region. The data, the keys and the logs stay in `ap-southeast-2`. Only published copies are cached at the edge. An invalidation call carries paths and a distribution ID, and no personal data.
11. **A public copy is recorded before it is made.** `publishCopy` first writes the intended key to `app.public_file_removals`, in its own committed transaction, with `not_before` set 15 minutes ahead. Then it copies. The transaction that records the key on a bulletin deletes that row. A drain skips a row until `not_before` has passed, so a copy whose save is still committing is not removed. If the save fails and the cleanup fails too, or the process dies, the row stays and a later drain deletes the copy.
12. **Deleted private files stay for 30 days.** The private bucket is versioned, so a deleted file remains as a noncurrent version for 30 days. B6 and B10 set their own retention before any restricted file uses the store.
13. **Withdrawn public copies are removed on the next API call.** The removal runs on the next call to the community's bulletins. A scheduled drain is added when the regional service has a job scheduler.
14. **Cost.** About US$1 to US$2 a month per environment: the KMS key, and S3 storage in cents. CloudFront and the certificate are inside the free tier. Staging stays parked, and the buckets exist while it is parked.

## Consequences

- **A published file leaves Australia in the CDN's cache.** It is the parish's own publication. Rule 1 now says so. A parish must not publish a file that holds personal data it does not want public.
- **The customer terms and the privacy statement** should say that published bulletins and other public files are delivered through a global CDN. This is an owner follow-up and does not block the chunk.
- **A failed save can leave a public copy for up to 15 minutes plus the wait for the next call.** The write-ahead record bounds it, and no copy is forgotten.
- **A removed file can linger.** A browser or an edge that fetched a copy may keep it for up to one hour. The invalidation clears the edges, and the delete removes the origin copy.
- **No new subprocessor and no new AWS service.** S3, KMS, CloudFront and ACM are AWS, already the platform's provider (ADR 0009).
- **No download counts from the CDN.** A public PDF opened from the website adds no count.
- **Rollback.** Revert the merge. Migration `0027` only adds, so the revert needs no database change. Leave the buckets in place, because removing a bucket with published files would break links already shared.

## Alternatives considered

- **Serve public files through an API redirect.** The API would count each download and then redirect to a private object. The project owner chose not to use it on 2026-12-06. Counting downloads was not needed.
- **Count from CDN logs.** Rejected: it adds a log pipeline for a number the project owner does not need.
- **Serve public files directly from the Sydney API, with no CDN.** Rejected: one small service would carry the whole parish's website traffic.
- **Image and document scanning in this chunk.** Not built. The project owner chose type and size checks only, with no new AWS service.
