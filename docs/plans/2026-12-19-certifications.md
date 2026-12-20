# Plan: Certifications (A10d3c)

Spec: docs/specs/2026-12-19-certifications.md
Status: approved (2026-12-19, Abdus Salam)

Sensitive chunk (children's data, encryption, tenancy, authentication). Full plan. One commit per task, test first. Every commit ends with `Refs: docs/plans/2026-12-19-certifications.md task N`.

Migration wave: expand only (task 1). No migrate or contract step. If lane B's `family-records-children` merges first with its own 0055, this migration takes the next free number at merge time (`docs/work-split.md`).

## Task 1: tables, permission, file purpose and the delete paths

- **Files:**
  - `packages/db/drizzle/0056_certifications.sql`, snapshot and journal;
  - `modules/features/records/` (new module, as the architecture's module tree names it: `package.json`, `module.manifest.ts`, `db/schema.ts`, `tsconfig*`, `vitest.config.ts`), registered where the other feature modules are;
  - the permission everywhere the catalogue is listed: `modules/core/access/domain/role.ts`, `packages/policy/src/decide.ts`, `packages/contracts/src/access.ts` (the permissions object), `modules/core/access/db/schema.ts` (`custom_role_permissions_permission`), and the admin mirrors `apps/admin/src/role-labels.ts` and `apps/admin/src/people-access.tsx` (and any other hit of `grep -rn '"enquiries.export"' apps packages modules --include=*.ts --include=*.tsx`);
  - `modules/core/files/domain/purposes.ts` (`certificate_pdf`: `application/pdf`, 10_485_760 bytes, `certifications.manage`), `modules/core/files/db/schema.ts` (`files_purpose`, `files_purpose_content_type`), and `infrastructure/files-service.ts` (a purpose with no public copy: `publishCopy` refuses it);
  - `packages/db/test/certifications-migration.integration.test.ts`; the tenant-isolation suite's table list.
- **Change:**
  - The two tables of the spec's Data section, with RLS, FORCE RLS, the checks (status, delivery, estimated days, `is_child` against `details`/`child_details`, `file_id` not null when COMPLETED, reference format), the unique `(org_id, community_id, reference_no)`, the FK to `app.persons` `ON DELETE RESTRICT`, the composite FK `(org_id, community_id, file_id)` to `app.files`, the key FK `ON DELETE CASCADE`, a BEFORE UPDATE trigger refusing a change to `is_child`, `contact_id`, `user_id`, `document_type`, `details` or `child_details` (the column grants already refuse them; the trigger is the second wall), and the grants of the spec.
  - `custom_role_permissions_permission` re-created with `certifications.manage` added; `files_purpose` and `files_purpose_content_type` re-created with `certificate_pdf` paired with `application/pdf`, as 0051 did.
  - `CREATE OR REPLACE` of `app.self_delete_member` (latest body 0052) and `app.purge_deleted_persons` (latest body 0055_family_records_children), each adding before it deletes a contact: `update app.files set status = 'discarded'` for the file ids of that contact's certificate requests, then `delete from app.certificate_requests` for that contact. Owner, search path and grants unchanged.
  - The recovery note of the spec.
- **Tests first:**
  - RLS: a row in community A is invisible in community B; FORCE RLS on both tables.
  - Each check refuses its bad value; a child's row with `details` or `document_type` set is refused; an adult's row with `child_details` set is refused; COMPLETED with no `file_id` is refused.
  - The trigger refuses an update of `is_child` and of `child_details` even from the owner role.
  - Deleting a person who has a request directly fails (`RESTRICT`).
  - Each of the two functions removes the contact's requests and key rows and leaves the request's file row `discarded`; `purge_deleted_households` is untouched.
  - A `certificate_pdf` file row with `application/pdf` inserts; with `image/png` it is refused.
  - A request whose `file_id` names another community's file is refused by the composite FK.
  - The permission check accepts `certifications.manage`; the bundles of `community_admin`, `org_owner` and `org_admin` hold it and `staff` does not; the contracts permission list holds it.
  - The `app` role cannot update `document_type`, `details`, `child_details`, `is_child` or `contact_id` (column grants), and the trigger refuses them for the owner.
  - `publishCopy` on a `certificate_pdf` file throws `invalid_input` and makes no store call.
- **Must not break:** rule 2 (RLS, FORCE RLS, `org_id`); ADR 0040's guards in `self_delete_member` (staff refusal, sole guardian), pinned by its existing tests.

## Task 2: the certifications module

- **Files:** `modules/features/records/{domain,infrastructure,public}/…`, with `requests.integration.test.ts` and `child-view.integration.test.ts`; a people public read for the child decision if none fits (`modules/core/people/infrastructure/…` and `public/index.ts`).
- **Change:**
  - **Domain:** body parsing for the app (Laravel's rules and messages, `documentType` one of the six app values, `purpose` optional), the name normaliser (NFC, trim, collapse, case-fold), the reference generator, the status set, estimated days 0–365.
  - **Child decision:** a people read, in the caller's transaction, returning the requester's `is_minor` and display name and the display names of the other adults in the requester's household with `deleted_at` null and `is_minor` false, and whether the household holds any person with `is_minor` true (a count, hidden ones included). It opens no key and reads no minor's name.
  - **Create:** one transaction; the decision; seal (adult) `document_type` and `details` under the community key with the session's `seal`, or (child) `child_details` = `{documentType, person, purpose}` under a new request key with `sealUnderNewSubmissionKey` bound to the request id, and insert the key row; reference retry up to five times on `23505` of the reference constraint; audit `certifications.request.created`.
  - **Member reads:** `listMemberRequestsIn` (by contact, newest first, limit 200), opening `child_details` with the request's own key for its author only; `readMemberRequestForUpdateIn`.
  - **Cancel:** lock, status check, discard file, delete row, audit `certifications.request.cancelled`; after commit the caller runs `sweepStale(scope)`, a failure logged with ids only.
  - **Staff:** `listRequestsIn` (status filter, newest 500, stats counts in SQL, one `certifications.request.listed` audit row with the returned ids; no person or purpose for any row; a child's row has no document type, and its key is never opened), `readAdultDetailsIn` (an adult's person and purpose, audit `certifications.request.read`; a child's request answers not found), `setStatusIn` (COMPLETED needs a file), `attachPdfIn` (files `prepareAttach` before, `claimForAttach` inside, discard the earlier file, status COMPLETED), `openPdf` (`openUrl` inline, five minutes; for a child's request the module itself refuses unless the caller holds `community_admin` and has consumed a fresh second factor, with a denial row, so no route can skip it), `deleteIn` (discard file, delete row; the caller sweeps after commit); audits as the spec.
  - **Child View:** as `forms/child-view.ts`: role check with a denial row, the fresh-check consume, open one field of `child_details`, audit `certifications.request.child_field_viewed` (request id, field key); and the child PDF open with `certifications.request.child_pdf_opened`. The opener of the request key is called only from the member reads and this file; a pin test lists its callers.
  - **Member link:** a 15-minute presigned GET with `attachment` and the fixed name `certificate.pdf` (files service gains an `expiresSeconds` and filename choice per purpose; bulletin and logo names unchanged).
- **Tests first:** every behaviour above, and the must-fails below that live here. Synthetic names only.
- **Must not break:** rule 3 (nothing sealed is filtered or sorted in SQL); rule 4; rule 5 (no value in a log or audit row).

## Task 3: the app routes

- **Files:** `apps/api/src/member-routes.ts` (handlers on `MemberHandlers`, as the RSVP handlers are, so `memberUserOf` stays inside), the self-delete route (a files sweep after commit), `apps/api/src/contact-sweep.ts` (a files sweep after each purge batch), `apps/api/src/compat/certificate-routes.ts` (new), the compat router wiring, `apps/api/src/index.test.ts` (route count), `second-factor-gate.integration.test.ts` (classification), `apps/api/src/compat/certificate-routes.integration.test.ts`.
- **Change:** the three calls at `/api` and `/api/v1`, in the order of the spec: UUID pre-check on cancel, `memberUserOf`, `member.certificate` limiter on POST and DELETE (`limiterHash` from `public-submit-kit.ts`, with the community id and the user id passed where its parameter is named `address`, as A10d3a), `resolvePublicTarget` on `mobile.listing` with `entitledIn` `people.households`, `memberAccess`, then the module. Laravel's shapes and messages exactly.
- **Tests first:** `Cache-Control: no-store` on every answer; history shows only the caller's own requests (another member's in the same community and a request in another community are absent); each answer of the spec (401 both shapes, 404 not available, 422 per field, 429, 200 shapes, 400 status, 404 another member's id, the presigned link present only with a PDF and holding no `/storage/`), on both prefixes.
- **Must not break:** A10d2's refusals on community hosts; ADR 0039's binding.

## Task 4: the staff API

- **Files:** `packages/contracts/src/certifications.ts` and its test; `apps/api/src/certifications-routes.ts` and `certifications-child-view-routes.ts`; their integration tests; the route registry; `second-factor-gate.integration.test.ts`; OpenAPI regenerated.
- **Change:** the seven routes of the spec, `people.households` first, then the permission, `no-store`, denials audited; list and delete run the files sweep after commit, as bulletins housekeep.
- **Tests first:** permission and entitlement refusals per route, the entitlement checked before the permission; each route classified in the second-factor gate test; list and read write their audit rows; a `staff`-role caller holding `certifications.manage` through a custom role lists a child's row with no person or purpose and gets 403 on View and on a child's PDF; a Community Admin without a fresh factor gets `fresh_required`; with one, the field and one audit row.
- **Must not break:** the admin session rules (ADR 0034).

## Task 5: the admin screen

- **Files:** `apps/admin/src/certifications.tsx`, `certifications-api.ts`, their tests; `nav.tsx` and `nav.test.tsx`; the route table.
- **Change:** the screen of the spec, composed from `packages/ui`; the upload through the existing files upload helper with purpose `certificate_pdf`; View through the existing fresh-factor dialog; axe clean.
- **Tests first:** stats, filter, search, columns, empty and error states, the sheet, Completed disabled without a PDF, the child row's hidden fields and View for a Community Admin only, the delete confirm, nav placement and gating.
- **Must not break:** WCAG 2.2 AA; no control that only answers 403.

## Task 6: documentation and catalogue

- **Files:** `docs/adr/0042-certificate-requests.md` (written with the spec, committed here if not earlier), `AGENTS.md` rule 4 and `architecture.md` §12.3 (the new sentence), `architecture.md` (the `records` module paragraph, the `records` row, §12.4 retention line, §13.3 (a line that the compat paths serve the installed app and the planned `me/certificate-requests` route stays planned for the core app), §13.6), `docs/roadmap.md` (A10d3c done, snapshot), `docs/work-split.md`.
- **Must not break:** the roadmap snapshot counts.

## Must-fails

Run each once, see the named test fail, restore the source, report. Never committed.

| Setting                                          | Test                                                                          | Weakening                                                    |
| ------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Child decision fails closed                      | an unknown name is sealed as a child's                                        | treat no match as adult                                      |
| A family with a child seals every request        | a requester's own name, in a family with a hidden minor, is a child's request | drop the minor count from the decision                       |
| A child's document type is hidden                | the custom-role staff list shows no type for a child's row                    | open `child_details` in `listRequestsIn` and return its type |
| A child's fields never under the community key   | the DB check on `is_child`                                                    | remove the check                                             |
| Staff list never opens a child's key             | the custom-role staff list test                                               | open `child_details` in `listRequestsIn`                     |
| View needs Community Admin and a fresh factor    | the View refusal tests                                                        | skip the role check; skip the consume                        |
| Member sees only their own requests              | another member's id answers 404                                               | drop `contact_id` from the cancel query                      |
| Community binding on the app routes              | a token for another community gets 401                                        | drop the binding check                                       |
| No public copy of a certificate                  | `publishCopy` refuses `certificate_pdf`                                       | remove the refusal                                           |
| Contact delete removes the PDF                   | each purge test sees `discarded`                                              | drop the file update from one function                       |
| Rate limit per member                            | two members behind one address both pass                                      | key by address                                               |
| Requester cannot be deleted from under a request | deleting a person with a request fails                                        | `ON DELETE RESTRICT` → `CASCADE`                             |
| Sealed columns never change                      | the owner-role update test                                                    | drop the trigger                                             |
| Column grants                                    | the `app`-role update test                                                    | grant `UPDATE` on `details`                                  |
| Request points only at its own community's file  | the cross-community `file_id` test                                            | the FK on `file_id` alone                                    |
| Entitlement before permission                    | the staff route without `people.households`                                   | swap the order                                               |
| Every staff route needs an admin session factor  | the second-factor gate test                                                   | leave a new route unclassified                               |
| History shows only the caller's requests         | the history isolation test                                                    | drop `contact_id` from the history query                     |
| No caching of links                              | the `no-store` tests                                                          | drop the header on history                                   |
| No personal value in logs or audit               | the canary test                                                               | log `person` in the create handler                           |
| A purge removes the PDF object                   | the self-delete and contact-sweep tests                                       | drop the sweep after commit                                  |

## Rollback

Revert the merge commit. The tables are unused by the code before this chunk; the recovery note in 0056 restores the two function bodies, the permission check and the files checks, after the rows are deleted (they hold personal data; restore is from backup).
