# Plan: Community Info (A10a)

Spec: docs/specs/2026-12-15-community-info.md
Status: approved (2026-12-15, Abdus Salam)
Branch: feat/2026-12-15-community-info

Sensitive: tenancy (a SECURITY DEFINER function that reads across organisations). Full form, second review required.

Migration wave: expand only (`0048_community_info`).

Rollback: revert the pull request; no database change is needed. Old code selects only `community_id` and `slug` from the recreated function (`modules/core/access/infrastructure/user-communities.ts`), which stay first. The new table, policy, permission value and file purpose are ignored by old code. A published logo stays in the public bucket until removed by hand (it is public content).

Every task: test first, the minimum code, `pnpm gate` at concurrency 2, one commit with only the task's files, `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`, a `Refs: docs/plans/2026-12-15-community-info.md task N` line. Reports go to `.superpowers/sdd/`, never `docs/plans/`.

## Task 1: Migration 0048, schema and permission

Files: `packages/db/drizzle/0048_community_info.sql` with snapshot and journal; `modules/features/community-info/` (new module: `db/schema.ts`, `module.manifest.ts` declaring `settings.manage` and the `community_info.saved` audit action through `defineAuditAction` in `public/index.ts`, as giving does); `packages/policy/src/decide.ts` (catalogue and `community_admin`); `packages/contracts/src/access.ts` (`CAPABILITIES_PERMISSIONS`); `modules/core/access/domain/role.ts`; `modules/core/access/db/schema.ts` (the `custom_role_permissions_permission` check); `apps/admin/src/role-labels.ts`; the pinned lists in `decide.test.ts`, `access.test.ts` and `schema.test.ts`; the definer function (dropped and recreated, `community_id` and `slug` first, then `site_title` and `name`); tests in `packages/db`.

Tests:

- RLS isolation between two organisations; `FORCE ROW LEVEL SECURITY` on; the definer read policy exists.
- Each check: site title length, denomination values, website scheme, email shape, phone characters.
- `settings.manage` accepted by the custom role check; `community_admin` and the catalogue hold it.
- The function returns `site_title` and `name` (a set site title really comes back), no other profile column, and nothing for a community where the user holds no role. After the recreate it is owned by `migrator`, and PUBLIC and a role other than `app` cannot execute it.
- `drizzle-kit generate` reports no drift.

Must-fail: leave out the `REVOKE … FROM PUBLIC` and see the execute test fail; drop the definer read policy and see the site-title test fail; drop `FORCE ROW LEVEL SECURITY` and see the isolation test fail; add `mission_statement` to the function and see the "no other column" test fail.

## Task 2: Contracts, domain and repository

Files: `packages/contracts/src/community-info.ts` (and its export); the module's domain validation (server-side `isValidTimeZone`); the repository (get, save with the version check, first save); the module's public read for the label and the zone; tests.

Tests: every field rule; unknown keys refused; a stale version returns `version_conflict` and writes nothing; two concurrent first saves give one row and one `version_conflict`, not a 500; another organisation's scope cannot touch the row; the public read returns only the site title, the name and the zone.

## Task 3: Files: image purposes

Files: `modules/core/files/domain/purposes.ts` (`community_logo`: PNG, JPEG, WebP, 2 MB, `settings.manage`); `modules/core/files/domain/signature.ts` (PNG, JPEG and WebP signatures at offset 0); `modules/core/files/infrastructure/files-service.ts` (`publishCopy` and `openUrl` take the row's content type and file name instead of the PDF constants); the files contract; tests.

Tests: a PNG, a JPEG and a WebP complete upload and publish with their own content type; an SVG, a PDF renamed `.png`, and a 3 MB file are refused; bulletin PDFs behave exactly as before.

Must-fail: hard-code `application/pdf` in `publishCopy` again and see the PNG test fail; skip the signature check and see the renamed-PDF test fail.

## Task 4: API routes and logo publishing

Files: `apps/api/src/community-info-routes.ts` and its wiring; the save path's publish, `logo_public_key` write and `queueRemoval` of the old key in one transaction; `files.drainRemovals(scope)` on get and save; the audit row; tests.

Tests: `get` and `save` need `settings.manage` in that community (403 without, 403 with a role elsewhere); field errors are a 400 naming each field; `version_conflict` is a 409; a new logo is published and its key stored; replace and remove queue the old key and a later get drains it; a logo file of another community is refused; the audit row has no field values; no log line holds a field value.

Must-fail: remove the permission check and see the 403 test fail; skip `queueRemoval` and see the replace test fail.

## Task 5: The label

Files: `modules/core/access/infrastructure/user-communities.ts` (compute the label from `site_title`, `name`, `slug`); `apps/api/src/access-routes.ts` (the support branch uses the same function); tests.

Tests: the label is the site title, else the name, else the slug, in both branches.

## Task 6: Stored time zone

Files: the notices, events and enquiry-count readers and writers in `modules/features/engagement` and `modules/features/forms`; the routes that pass `timeZone`; the admin screens' "Times in <zone>" line; tests.

Tests: with a stored zone, every path uses it whatever the body says; without one, notices and events use the body's zone and enquiry counts use `Australia/Sydney`, as today; the admin line shows only when the zones differ.

## Task 7: Admin panel

Files: `apps/admin/src/general-settings.tsx` and a form component; the zone picker; tests.

Tests: the panel shows for `settings.manage` and is absent without it; the read view with "Not set"; first use with the ops name; each field error beside its field; the conflict message; logo upload, replace and remove; both hints; the local time beside the zone; axe passes.

## Task 8: Visual check, docs and catalogue

Files: `docs/adr/0026-*.md` (a one-line amendment to point 2); `docs/roadmap.md` (Community Info done; A10 split into A10a–A10d; snapshot); `docs/work-split.md` (A10 replaced by A10a **Done**, A10b, A10c and A10d, with dependencies: A10c needs A10a; A10d needs C2, A10b and A10c, keeps the Expo app behind a compatibility router, and uses OneSignal for push).

Before the commit: screenshots of General Settings (read view, first use, form with errors, conflict, logo) and the switcher, at 1280×900 and 375×812, light and dark, against a scratch mock API, looked at by the reviewer.
