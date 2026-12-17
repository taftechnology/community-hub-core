# Spec: App Registry and mobile app listings (A10b)

Slug: app-registry
Status: approved (2026-12-16, Abdus Salam)
Architecture refs: §13 (Mobile apps: 13.1 model, 13.2 listing rules, 13.3 flow, 13.6 compatibility), §12.1 (classification); `docs/ops-console.md` §8; ADR 0026 (the definer read across organisations); `docs/specs/2026-12-15-community-info.md` (A10a: site title and logo); owner decisions 2026-12-15 and 2026-12-16 (A10 split; keep the Expo app; the Control Panel keeps serving the installed app until A10d; suburb-level location; entitlement gates going live; ops screens in this chunk)

## Problem

Core has no record of which store apps exist or which communities each one lists. The installed Parish Hub app gets its community list from the Website Control Panel's `communities` table, where every row is public, nothing checks the community's plan, and nothing stops a non-church or a draft from showing. Operators edit that table by hand in another system. A10d cannot move the app to core until core can answer "which communities does Parish Hub list, and where are they".

## Scope

In:

- `platform.mobile_apps` and `platform.app_listings`, with the launch row `parish-hub-au` (alias `parish-hub`).
- The public directory: `GET /v1/apps/info` and `GET /v1/apps/communities` on the API hostname, enforcing every §13.2 rule, plus the installed app's exact response shape at `GET /api/v1/communities` on the same hostname, so A10d only has to point `communityhub.one` at core.
- Ops console → **Mobile apps**: the apps list, an app's settings, and its listings (add, set draft, live or hidden, featured, order, public location, verified), each write audited.
- Entitlement: a listing goes live only while the community holds `mobile.listing`; one that lapses stops appearing within six minutes (the caches below), with no operator action.

Out:

- Switching `communityhub.one` (DNS, the gateway hostname) and importing the Control Panel's rows: A10d.
- White-label (`mode = 'single'`) apps and per-app branding: `mode` is fixed to `directory` by a check until store accounts (§26) are decided; a later chunk widens it.
- Store listing copy, screenshots and review accounts: kept in App Store Connect and Google Play, not in core.
- The signed-in switcher filter (§13.2 rule 7) and `app-home`: A10c and A10d.
- Push (`push_app_id` is stored; sending is A10d).

## Behaviour

### Who

- `ops.apps.view` (`platform_admin`, `platform_support`) reads apps and listings; `ops.apps.manage` (`platform_admin`) writes. Every write needs a ticket reference. None needs a fresh passkey, as `/v1/ops/communities/update` does not: this is directory metadata (`docs/ops-console.md` §8, not sensitive).
- The public routes need no sign-in and return no personal data.

### Ops console → Mobile apps

- **Apps list:** key, name, mode, region, community types, live listing count. Empty state: "No apps yet". Parish Hub is there from the migration.
- **App settings:** name, aliases, bundle IDs (iOS and Android), push app ID, region (`au` only today), community types (from `platform.community_types`; an unknown type is refused), vertical, minimum supported version (semver). Mode shows as Directory and cannot be changed. The key cannot change after creation. **New app** creates a row with the same fields.
- **Listings** on an app: a table of its listings (community name, type, status, featured, order, suburb and state, verified) with a filter by status. **Add community** searches communities whose region and type the app allows; others do not appear, and the server refuses them (`community_not_eligible`). A new listing starts as **draft**.
- **Edit listing:** status (draft, live, hidden), featured, sort order (0–9999), suburb (required to go live), state (an Australian state or territory, required to go live), postcode, street address (optional; the hint says "Only if the parish asks for it to show in the app"), latitude and longitude (required to go live; stored rounded to 2 decimal places, about 1 km, and the form shows the rounded value), and verified (per listing, so per app).
- **Going live** is refused with a message when the community lacks `mobile.listing` ("This community's plan does not include a mobile app listing"), is suspended, or has no suburb, state or coordinates. Draft and hidden need none of these.
- Errors and stale saves behave as on the other ops screens: field errors beside fields; a version number stops a stale save.

### The public directory

These routes are served on the API hostname only (the gate refuses them on the auth, webhooks and ops hostnames), are `billing: "exempt"` (they name no community), and send no personal data. The installed app's base address is `communityhub.one`, not the API hostname; A10d maps that host to core. Until then nothing calls these routes in production.

`GET /v1/apps/info?app=<key or alias>` → `{ key, name, mode, region, communityTypes, minSupportedVersion }`. An unknown key is a 404.

`GET /v1/apps/communities?app=<key or alias>` → `{ communities: [{ id, slug, name, type, region, logoUrl, suburb, state, postcode, address, latitude, longitude, verified, siteUrl, apiUrl }] }`, ordered by featured, then sort order, then name. It returns exactly the communities with a **live** listing on that app whose region matches the app's, whose type is in the app's types, which are not suspended, and which hold `mobile.listing` now. Rules 1–6 of §13.2 hold; rule 4's `near` is not offered: the app already sorts by distance on the phone, so the device's location never reaches the server.

- `name` is the community's label (Site Title, else the ops name, else the slug), `description` its Site description, and `logoUrl` its published logo (the media CDN base URL that bulletins use, plus the public key, ADR 0025) or null. These come from one narrow definer function that returns only those values and only for communities with a live listing. The route calls it through `withUnscopedAppTransaction`, which ADR 0026 point 6 limits to two routes; this is the third, and the isolation scan (`apps/api/src/ops-isolation.test.ts`, pin 40) is widened to name it, by the project owner's decision.
- `siteUrl` is `https://{slug}.communityhub.one` (§13.6) and `apiUrl` the same; A10d serves those hosts.
- `GET /api/v1/communities` returns the same set for `parish-hub-au` as a bare array in the Control Panel's shape: `id`, `name`, `slug`, `type` (the type's label, "Church"), `description` (the site description or ""), `site_url`, `api_url`, `address` and `city`, `state`, `country` ("Australia"), `latitude` and `longitude` as strings, `is_verified`, `logo` (null), `logo_url`, `created_at` and `updated_at` (the listing's). The app shows `{address}, {city}`, so with a street address they are the street address and the suburb, and without one the suburb and the state ("Parramatta, NSW"). Neither is ever null, because the app lower-cases them.
- Responses carry `Cache-Control: public, max-age=300`, and each task computes a list at most once a minute per app, so a change or a lapse shows within six minutes. A failed read (database or entitlement) is a 503, is never cached, and never returns an empty list. There is no per-address rate limit: every caller gets the same cached list.
- Entitlements for the whole list are read in one batched query set in `core/entitlements` (the same evaluation as `loadSnapshot`, over all live-listed communities at once), not one read per community.

## Data

Migration `0050_app_registry` (after A10a's 0049), expand only. Owned by `core/tenancy` (platform role).

`platform.mobile_apps`: `id`, `key` (unique, `^[a-z0-9-]{3,40}$`), `aliases text[]` (unique across keys and aliases, checked on save), `name`, `mode` (check `= 'directory'` for now), `region` (check `= 'au'`), `community_types text[]` (each must exist in `platform.community_types`; arrays cannot carry a foreign key, so the save path checks it), `vertical`, `bundle_ids jsonb` (`{ ios, android }`), `push_app_id`, `min_supported_version`, `version`, `created_at`, `updated_at`. Key, name, mode, region, types and minimum version are `public` (served); the rest `internal`.

`platform.app_listings`: `id`, `app_id`, `community_id` (unique per app), `status` (`draft` | `live` | `hidden`), `featured`, `sort_order`, `suburb`, `state`, `postcode`, `street_address`, `latitude numeric(5,2)`, `longitude numeric(5,2)`, `verified`, `version`, `created_at`, `updated_at`, `updated_by_operator_id`. A check refuses `live` without suburb, state, latitude and longitude. Suburb, state, postcode, coordinates, `verified` and the opt-in `street_address` are `public` (an organisation's place, served to guests); the rest `internal`. `verified` lives on the listing, not on `platform.communities` as §13.1 drew it, because operators verify per app; §13.1 is updated.

Seed: `parish-hub-au`, alias `parish-hub`, name Parish Hub, directory, `au`, `['church']`, `faith-church`, the public bundle IDs, no push app ID, minimum version `1.0.0`.

Definer function `app.app_directory_profiles(community_ids uuid[])` → `community_id`, `site_title`, `site_description`, `logo_public_key`, only for communities with a live listing. It follows migration 0030's definer exactly (ADR 0026 point 2): `SECURITY DEFINER`, `SET search_path = pg_catalog, app`, raises on a null argument, refuses to run when `app.org_id` or `app.community_id` is set (fail-closed), caps the array at 1,000 ids, owner `migrator`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO app`. It reads `app.community_profiles` through A10a's `community_profiles_definer_read` policy. A10a's `site_title`, `site_description` and `logo_public_key` become `public` for this use (the community-info manifest's `dataClasses` updated).

Operator audit: actions `app_create`, `app_update`, `app_listing_set`; a new nullable `target_app_id` on the operator audit table, required by a check for the three app actions; `app_listing_set` also names the community (added to `COMMUNITY_TARGET_ACTIONS`); all three need a ticket (added to `PLATFORM_TICKET_ACTIONS`); the union and the database checks widened together.

Down: the migration is expand-only. A hand rollback drops only the two tables and the function; the audit column and the widened check values stay, because operator events are append-only and old code accepts them.

## Rules touched

- **Permissions:** `ops.apps.view`, `ops.apps.manage` in `apps/api/src/ops-routes.ts`'s map, the ops role tables and `modules/core/tenancy/module.manifest.ts` (with the new tables in its `dataClasses`).
- **Entitlement:** `mobile.listing` checked when going live and on every directory read.
- **Tenancy:** platform tables with no `org_id`; a second definer function that reads `app.community_profiles` across organisations and returns only the title, description and logo key of live-listed communities; a third caller of `withUnscopedAppTransaction`, with the pin 40 scan widened by name (project owner's decision, ADR 0026 point 6).
- **Residency and privacy:** no personal data; no device location; the hint on the street address.
- **Gate:** two new public GET paths and one legacy path, allowed on the API hostname only and refused on the auth, webhooks and ops hostnames; no new hostname (A10d adds `communityhub.one`).

## Contracts

`packages/contracts/src/app-registry.ts`: the two public responses, the legacy array, and the ops bodies. Ops routes, all `POST`, ids in the body: `/v1/ops/apps/list`, `/v1/ops/apps/get`, `/v1/ops/apps/create`, `/v1/ops/apps/update`, `/v1/ops/apps/listings/list`, `/v1/ops/apps/listings/eligible`, `/v1/ops/apps/listings/set`. Errors: `community_not_eligible`, `entitlement_missing`, `community_suspended`, `location_required`, `unknown_community_type`, `alias_taken`, `version_conflict`.

## Risks

- **A community leaking into the wrong app** (rules 1–6). Contract tests per rule with a mosque, a non-AU fixture (inserted with the check deferred in the test), a draft, a hidden, a suspended and an unentitled church.
- **The definer function widening.** Tests that it returns nothing for an unlisted community, no column but the three, refuses inside a tenant scope, and refuses a null or oversized array.
- **A person's address published.** Suburb-level by default; the street address is optional with a hint; coordinates rounded in the database.
- **The installed app breaking on our shape** in A10d. A contract test pins the legacy array, including non-null `address` and `city` and string coordinates.
- **Load on a public route.** Cached; no personal data; one batched read per minute per task.
- **A failure emptying the app's list.** Failures are a 503, never an empty list, and never cached.
- **The legacy shape drifting from the real one.** The pinned fixture is taken from the shape of a live Control Panel response (field names and types only, values synthetic), not from the app's TypeScript types, which disagree with it (`id: number`, `is_verified: string`).

## Laravel parity

The registry lives in the Website Control Panel (`app/Http/Controllers/Api/V1/CommunityController.php`, `app/Http/Requests/CreateCommunityRequest.php`), not the Laravel Community Hub:

| Control Panel                                            | Here                                                                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Staff CRUD screens for communities                       | **Changed**: ops console → Mobile apps → Listings, with audit and a passkey.                                                                     |
| Every row public                                         | **Changed**: only live listings of eligible, entitled, unsuspended communities (§13.2).                                                          |
| `name`, `slug`, `type` (free text)                       | **Kept**; name is the community's label. The legacy array's `type` is the type's label ("Church"); the new route's `type` is the key (`church`). |
| `description`                                            | **Kept**, from the Site description (A10a).                                                                                                      |
| `site_url`, `api_url`                                    | **Changed**: derived from the slug (§13.6); `api_url` equals `site_url`, as the app never reads it.                                              |
| `address`, `city`, `state`, `country`                    | **Kept**; street address optional, suburb as `city`, country fixed.                                                                              |
| `latitude`, `longitude`                                  | **Changed**: rounded to about 1 km (owner decision).                                                                                             |
| `logo`, `logo_url`                                       | **Kept** as `logo_url` from the published logo; `logo` is null.                                                                                  |
| `is_verified`                                            | **Kept**, set by operators.                                                                                                                      |
| `?latitude&longitude` → `distance_km` sort on the server | **Dropped**: the app already sorts on the phone, so the server never gets the device's location.                                                 |
| `/communities/{slug}`                                    | **Dropped**: the installed app never calls it (A10d confirms before switching).                                                                  |

## Out-of-band

- No new AWS resource, vendor or cost.
- ADR 0038: the App Registry decisions (no server-side `near`, suburb precision, `verified` per listing, entitlement at read time, the definer read and the third unscoped caller, white-label deferred). `architecture.md` §13.1–13.3, ADR 0026 (a one-line amendment for the third caller) and `docs/ops-console.md` §8 updated in the same pull request.
- **Project owner decision (2026-12-16, Abdus Salam):** ADR 0026 point 6 is widened to a third unscoped caller, the directory (ADR 0038).
- Staging verification: the next lane A milestone proof.
