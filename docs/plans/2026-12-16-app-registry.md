# Plan: App Registry and mobile app listings (A10b)

Spec: docs/specs/2026-12-16-app-registry.md
Status: approved (2026-12-16, Abdus Salam)
Branch: feat/2026-12-16-app-registry

Sensitive: tenancy (a definer function that reads across organisations; public unauthenticated routes). Full form, second review required.

Migration wave: expand only (`0050_app_registry`; renumber if main has taken 0050 by then, and say so in the pull request).

Rollback: revert the pull request; no database change is needed. Old code reads none of the new tables, the new column or the new function, and the widened audit check still accepts every old value. The seeded `parish-hub-au` row is harmless if left.

Every task: test first, the minimum code, `pnpm gate` at concurrency 2, one commit with only the task's files, `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`, a `Refs: docs/plans/2026-12-16-app-registry.md task N` line. Reports go to `.superpowers/sdd/`, never `docs/plans/`.

Depends on A10a (`feat/2026-12-15-community-info`) being merged first: the definer function reads `app.community_profiles`. The branch is created from `origin/main` after that merge.

## Task 1: Migration 0050 and schema

Files: `packages/db/drizzle/0050_app_registry.sql` with snapshot and journal; `modules/core/tenancy/db/schema.ts` (the two tables); `modules/core/tenancy/module.manifest.ts` (`ops.apps.*`, `dataClasses`); `modules/features/community-info/module.manifest.ts` (the three columns now `public`); the definer function `app.app_directory_profiles`, written from migration 0030's definer; the operator audit table's `target_app_id`, its check, the action union, `COMMUNITY_TARGET_ACTIONS` and `PLATFORM_TICKET_ACTIONS` (`modules/core/identity/infrastructure/operator.ts`); the seed row; tests in `packages/db`.

Tests:

- Every check: key shape, region `au`, mode `directory`, status values, sort order range, latitude and longitude ranges and scale 2, `live` needs suburb, state, latitude and longitude, one listing per app and community, `target_app_id` required for the three app actions.
- The seed row exists with its alias.
- The function returns only `community_id`, `site_title`, `site_description` and `logo_public_key`; nothing for a community without a live listing; raises on a null array and on more than 1,000 ids; refuses when `app.org_id` or `app.community_id` is set; has `search_path` pinned; owner `migrator`; PUBLIC and a role other than `app` cannot execute it.
- The platform tables have no `org_id` and the platform role, not the app role, can write them.
- `drizzle-kit generate` reports no drift.

Must-fail: leave out the `REVOKE … FROM PUBLIC` and see the execute test fail; drop the live-listing join and see the unlisted test fail; drop the tenant-scope guard and see the scoped-call test fail; drop the `live` location check and see its test fail.

## Task 2: Contracts, domain and repositories

Files: `packages/contracts/src/app-registry.ts` (and its export); `modules/core/tenancy` domain rules (eligibility: region and type; going live: entitlement, not suspended, location; community types must exist; aliases unique across keys and aliases; rounding to 2 places); repositories for apps and listings with version checks; tests.

Tests: each rule as a unit test; a stale version is `version_conflict` and writes nothing; two creates of the same listing give one row and one conflict, not a 500; the key cannot change on update; an unknown community type is `unknown_community_type`; an alias equal to another app's key is `alias_taken`.

Must-fail: skip the community-type existence check and see its test fail.

## Task 3: The directory query

Files: a public read in `core/tenancy` that applies every §13.2 rule; a batched entitlement read in `core/entitlements/public` (one query set over all the community ids, with the same evaluation as `loadSnapshot`); the definer call through `withUnscopedAppTransaction`; the CDN logo URL; the per-task one-minute cache that never stores a failure; tests.

Tests, one per rule, with fixtures: a live church (returned); a draft and a hidden church; a live mosque on Parish Hub; a live church on another app only; a suspended live church; a live church without `mobile.listing`; a church whose entitlement lapses after going live (gone once the one-minute cache expires). The batched entitlement read gives the same answer as `loadSnapshot` for each fixture and runs a fixed number of queries whatever the list's length. A failed entitlement or database read throws (the route maps it to 503) and is not cached. The label falls back from Site Title to name to slug; `logoUrl` is the CDN URL or null. Ordering: featured, sort order, name.

Must-fail: remove the type filter and see the mosque test fail; remove the entitlement filter and see the unentitled test fail.

## Task 4: Public routes and the legacy shape

Files: `apps/api/src/app-directory-routes.ts` and its wiring (`billing: "exempt"`); `apps/api/src/gate.ts` (the three fixed GET paths, with a new host restriction allowing them on the API hostname only); `apps/api/src/ops-isolation.test.ts` (pin 40 widened by name to the directory route); tests.

Tests: `info` and `communities` for the key and the alias; unknown key 404; a read failure is 503 with no body list; the legacy `/api/v1/communities` array matches a fixture pinned from the shape of a live Control Panel response (names and types; synthetic values), with `address` and `city` never null, the street-or-suburb rule, coordinates as strings and `type` "Church"; the same set as the new route; `Cache-Control` present; the paths are refused on the auth, webhooks and ops hostnames; no request log line holds a query value other than the app key.

Must-fail: remove the host restriction and see the auth-hostname test fail; add a fourth unscoped caller and see pin 40 fail.

Must-fail: allow the paths on the ops hostname and see the hostname test fail.

## Task 5: Ops routes

Files: `apps/api/src/ops-app-routes.ts` and wiring; `apps/api/src/ops-routes.ts` (`ops.apps.view`, `ops.apps.manage`); the role tables; audit rows; tests.

Tests: view needs `ops.apps.view`, writes need `ops.apps.manage` and a ticket (no passkey, as `/communities/update`); `platform_support` can read but not write; each write records its audit action with `target_app_id` (and the community for listings) and IDs only, before the change; the error codes in the spec; `eligible` lists only communities the app allows.

Must-fail: remove the manage check on `listings/set` and see the support-writes test fail.

## Task 6: Ops screens

Files: `apps/ops/src/mobile-apps.tsx`, `mobile-app.tsx` (settings and listings), the listing form, navigation; tests.

Tests: the list and its empty state; app settings save, with mode shown and not editable; add community shows only eligible ones; each going-live refusal message; the rounded coordinates shown; the street address hint; a support operator sees no write controls; axe passes.

## Task 7: Docs, visual check and catalogue

Files: `docs/adr/0038-app-registry.md`; `docs/adr/0026-*.md` (one-line amendment: a third unscoped caller); `architecture.md` §13.1–13.3 (no `near`, suburb precision, `verified` on the listing, the fixed paths, the legacy path, note for A10d that the app shows `{address}, {city}`); `docs/ops-console.md` §8 (routes, permissions, audit as built); `docs/roadmap.md` (Mobile app listings and A10b done, snapshot); `docs/work-split.md` (A10b **Done**).

Before the commit: screenshots of the apps list, app settings, listings, the listing form with its refusals, at 1280×900 and 375×812, light and dark, against a scratch mock API, looked at by the reviewer.
