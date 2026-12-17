# Plan: Mobile app home (A10c)

Spec: docs/specs/2026-12-17-mobile-home.md
Status: approved (2026-12-17, Abdus Salam)

Branch `feat/2026-12-17-mobile-home` from `origin/main`. One commit per task, test first. Migration wave: expand only (`0051_mobile_home`, Task 1). Sensitive chunk (tenancy, public pictures): second fresh-context review on the pull request.

For each must-fail: make the change once, see the named test fail, restore, record it in the session report. Never commit a weakened tree.

## Task 1: tables, file purpose and the module

Files: `packages/db/drizzle/0051_mobile_home.sql` and its snapshot, `modules/features/mobile-home/` (package, `db/schema.ts`, `module.manifest.ts`, `public/index.ts`), `packages/db` schema index, `modules/core/files` (purpose `mobile_home_picture` in the purpose union and the content-type pairing), `modules/features/community-info/module.manifest.ts` (reclassify the four contact fields to `public`), `packages/db/test/mobile-home-migration.integration.test.ts`.

Test: both tables have `org_id`, RLS and FORCE RLS (the catalogue test), the standard policies and grants; a write and a read under organisation A never see organisation B's rows; the length, style and `jsonb_typeof` checks refuse bad rows; a public key without a file id is refused; the composite file foreign keys refuse another community's file; `files_purpose_content_type` accepts `mobile_home_picture` only with PNG, JPEG or WebP. `drizzle-kit generate` shows no drift. `pnpm check:boundaries` passes (schema-rls).

Must-fail: drop `FORCE ROW LEVEL SECURITY` on `app.mobile_home_posts` and see the catalogue test fail; pair `mobile_home_picture` with `application/pdf` and see the pairing test fail.

Rule: §1 rule 2; nothing filters inside the jsonb columns.

## Task 2: contracts and domain rules

Files: `packages/contracts/src/mobile-home.ts` (+ test, + package export), `modules/features/mobile-home/domain/` (defaults: the 12 built-in tiles, the default navigation and welcome text; the icon and action enums; validation of a whole settings body; the sanitiser call for item descriptions, using `sanitiseServiceTimesHtml` from `@community-hub/engagement`'s public interface; the public projection that fills defaults, keeps disabled tiles with `enabled: false`, and drops an invalid tile with a class-only log).

Test: unit tests for every limit in the spec (lengths, 40 tiles, 50 items, 30 contact rows, 6 navigation items), the two icon lists and the action list (with `donate`), the 12 default tiles in Laravel's order with Mass Timings on `Clock`, the default bar (Schedule → `schedule`), an empty saved bar read as the default bar, the Contact information title rule (`contact_title_required`), generated custom keys, default custom screens deletable and app screen tiles not, `pictureUrl` null unless the style is `picture`, the defaults when no row exists, the `link` rule (http or https, required for Website link only), built-in keys cannot be deleted or change kind, an unknown icon or action is refused, defaults fill an empty title and description, a description with `<script>`, `onerror=` and a `javascript:` link comes out clean, and the projection's shape matches the spec's public responses.

Must-fail: skip the sanitiser and see the script test fail; widen the action enum to any string and see the unknown-action test fail.

Rule: rule 5 (no field text in logs), public allow-list.

## Task 3: repository and pictures

Files: `modules/features/community-info/infrastructure/profile.ts` and `public/index.ts` (a new reader `readAppContact(tx, scope)` returning the logo key, physical address, phone, emergency phone and email, + test), `modules/features/mobile-home/infrastructure/` (get, save per tab with the version check (each tab's save touches only its own columns), posts list, create, update, delete with the 200 cap, the newest-50 public read, picture publish on save and removal queueing on replace or delete through the files service, as `community-info` does), integration tests.

Test: a first save creates the row at version 1; a save with a stale version gets `version_conflict`; two first saves give one row and one conflict; a post over the cap is refused; posts read newest first; a saved picture is published and its key stored, an uploaded but unsaved one is not public; replacing or removing a picture queues the old public copy; a form id that is not a published form of this community is refused (`form_not_found`); a Latest Updates save leaves `tiles` and `navigation` unchanged, and a Screens save leaves the banner and the bar unchanged; `readAppContact` returns only those five values; tenant isolation across two organisations for every function.

Must-fail: drop the version comparison and see the stale-save test fail; publish on upload instead of on save and see the unsaved-picture test fail.

Rule: rule 2 (every query in a scoped transaction through `packages/db`), ADR 0025.

## Task 4: admin routes

Files: `apps/api/src/mobile-home-routes.ts` (+ test), route registration, audit actions in the manifest.

Test: each route refuses without `settings.manage` (403, audited `mobile_home.permission.denied`) and without `mobile.listing` (`entitlement_missing`); a valid save returns the new version and writes `mobile_home.settings.saved` with ids and the version only; each post route writes its audit action; validation errors come back per field; the GET drains queued picture removals.

Must-fail: remove the `settings.manage` check on `/v1/mobile-home/save` and see the permission test fail; remove the entitlement check and see its test fail.

Rule: entitlements checked in the API (AGENTS §6); no field text in audit.

## Task 5: public reads

Files: `apps/api/src/public-submit-kit.ts` (a read mode for `resolvePublicTarget` that skips the read-only and origin steps; the write callers unchanged, + test), `apps/api/src/mobile-home-public-routes.ts` (+ unit and integration tests), the gate's path constants (as `PUBLIC_FORMS_SCHEMA`), route registration, rate limiter wiring as the public forms schema read.

Test: the home and screen reads return the spec's shapes; the logo falls back to the Community Info logo, then null; the contact screen puts the Community Info rows first with Laravel's titles, leaves out unset ones and sets `emergencyPhone` only on `contact_info`; each `form` is `{ id, slug }` or null; a default custom screen (`services`, `parish_registration`) is served; an app screen, link, disabled or unknown key is 404; with no saved row the read sends the defaults; a community whose billing is read-only still serves; the write callers of `resolvePublicTarget` still refuse a read-only community; an unknown, suspended or unentitled community is 404; another API hostname is 404; a database failure is 503, not an empty home; `form` is null for an unpublished form; rate limiting answers 429; tenant isolation: community A's id never returns B's tiles, posts or pictures.

Must-fail: drop the entitlement check and see the unentitled test fail; drop the API-hostname check and see the hostname test fail; make the read mode skip the suspension step and see the suspended test fail.

Rule: §1 rules 2, 4 and 5; residency (served from the regional service).

## Task 6: admin page, Latest Updates tab

Files: `apps/admin/src/mobile-home*.tsx` (page shell with the three tabs, the load-failure state, the Latest Updates tab, the post dialog, the upload-failure message, the child hints, and the unsaved-changes guard shared by all three tabs), `apps/admin/src/nav.tsx` (Settings → Mobile app, only with `settings.manage`), `apps/admin/src/community-info-panel.tsx` (the line "These show in the Parish Hub app." under the four contact fields), the data hooks, tests (render, permission and entitlement states, validation messages, the picture-style rule, the conflict message, axe). Axe and heavy render tests get a 20_000 ms timeout.

Test: leaving a tab with unsaved changes asks for confirmation; the item is hidden without `settings.manage`; without `mobile.listing` the page shows the plan message and no form; empty boxes show the defaults as placeholders; Picture style with no picture disables Save with the note; a failed save lists the errors; the post dialog creates, edits and deletes with a confirmation; axe passes.

Must-fail: render the form without the entitlement and see the plan-message test fail.

Rule: WCAG 2.2 AA; no control that only 403s.

## Task 7: admin page, Screens tab

Files: `apps/admin/src/mobile-home-screens*.tsx`, tests.

Test: tiles reorder with Up and Down (keyboard), toggle, edit (tile icon list), add custom screen, delete custom screens including the default ones with the hint, never an app screen tile; the Contact information title rule; Manage content for List / Cards uses the rich-text editor and the published forms list (and its empty state); Contact + Form rows and the read-only Community Info rows and emergency phone with the link; empty content state; Website link needs an address; the tab's save sends only tiles; a stale save shows the conflict message; axe passes.

Must-fail: allow deleting an app screen tile in the UI and see its test fail.

Rule: WCAG 2.2 AA.

## Task 8: admin page, Navigation tab and screenshots

Files: `apps/admin/src/mobile-home-navigation*.tsx`, tests.

Test: navigation add, edit (navigation icon list, action list), reorder, delete with a confirmation, limited to 6; an empty bar shows the default-bar note; the tab's save sends only the bar; axe passes.

Then serve the admin against a scratch mock API in `/private/tmp/claude-501/s/956298893326/scratchpad/a10c-visual/` with synthetic data and take Playwright screenshots at 1280×900 and 375×812, light and dark: each tab, the post dialog, Manage content for each type, the plan message, the load failure, a failed save. No 375 page is wider than 375 CSS px.

Must-fail: drop the 6-item limit in the editor and see its test fail.

Rule: WCAG 2.2 AA.

## Task 9: docs and catalogue

Files: `architecture.md` §13.3 (the real public paths), `docs/roadmap.md` (Mobile home done as A10c; the member features moved to A10d; snapshot), `docs/work-split.md` (A10c done; A10d gains self-deletion, mobile RSVP and the notifications inbox).

Test: `pnpm gate` (Prettier on docs).

## Rollback

Revert the merge. The migration is expand-only: the two tables can stay empty; a hand rollback drops them, and the widened file checks stay until no row holds `mobile_home_picture`.
