# ADR 0038: The App Registry and the public app directory

- Status: accepted (2026-12-16, Abdus Salam)
- Date: 2026-12-16
- Spec: docs/specs/2026-12-16-app-registry.md
- Plan: docs/plans/2026-12-16-app-registry.md
- Extends: [ADR 0026](0026-community-memberships-and-session-record.md) point 6 (the repository scan of `withUnscopedAppTransaction`)
- Definer precedent: [ADR 0026](0026-community-memberships-and-session-record.md) point 2
- Amends: architecture §13.1 to §13.3

## Context

Core had no record of which store apps exist or which communities each one lists. The installed Parish Hub app reads its community list from the Website Control Panel, where every row is public, nothing checks a community's plan and nothing stops a draft or a mosque from showing. The legacy compatibility router (A10d) cannot move the app to core until core can answer which communities Parish Hub lists, and where they are.

## Decision

1. **Two platform tables.** `platform.mobile_apps` (key, aliases, name, mode, region, community types, vertical, bundle IDs, push app ID, minimum version, version) and `platform.app_listings` (one row per community per app: status `draft`, `live` or `hidden`, featured, sort order, suburb, state, postcode, street address, coordinates, `verified`, version). No `org_id`, no personal data. `mode` is checked to `directory` and `region` to `au` until white-label apps and other regions are decided. Migration `0050_app_registry` seeds `parish-hub-au` with the alias `parish-hub`.
2. **The directory is exactly the live listings.** `GET /v1/apps/info` and `GET /v1/apps/communities` return a community only when its listing on that app is `live`, its region and type are the app's, it is not suspended and it holds `mobile.listing` now. A lapse drops the community without an operator action. Entitlements for the whole list are read in one batched query set in `core/entitlements`, which gives the same answer as `loadSnapshot` and `evaluate`, not one read per community.
3. **No server-side `near`.** The architecture's `?near=` is dropped. The installed app already sorts by distance on the phone, so the device's location never reaches the server. Architecture §13.2 rule 4 and the flow in §13.3 are amended to say so.
4. **Suburb-level precision.** Coordinates are stored `numeric(5,2)`, about one kilometre, so a parish is not pinpointed. The street address is optional and carries the hint "Only if the parish asks for it to show in the app". A listing cannot be `live` without a suburb, a state and coordinates (a check on the table and a refusal in the route).
5. **`verified` lives on the listing.** It is set by operators per app, not once per community, so one app can verify a parish another does not.
6. **Entitlement at write and at read.** Going live reads `mobile.listing` fresh and refuses `entitlement_missing`. The directory checks it again on every read, and `Cache-Control: public, max-age=300` with a one-minute per-task list cache bounds a lapse to six minutes.
7. **One narrow definer function.** `app.app_directory_profiles(uuid[])` returns the Site Title, Site description and logo key of communities with a live listing, and nothing else. It follows ADR 0026 point 2: owned by `migrator`, `SECURITY DEFINER`, `search_path = pg_catalog, app`, raises on a null argument, refuses to run when `app.org_id` or `app.community_id` is set, caps the array at 1,000 ids, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO app`. It reads `app.community_profiles` through A10a's definer read policy. The three profile columns became `public` in the community-info manifest, as they are served to guests.
8. **A third caller of `withUnscopedAppTransaction` (project owner's decision, 2026-12-16).** ADR 0026 point 6 allowed two named callers. The directory reader, `apps/api/src/app-directory.ts`, is the third, because the public route has no tenant and the function needs the unscoped transaction. Pin 40 in `apps/api/src/ops-isolation.test.ts` is widened by that name only, and a fourth caller still fails the scan.
9. **Fixed public paths on the API hostname only.** `GET /v1/apps/info`, `GET /v1/apps/communities` and the legacy `GET /api/v1/communities` are marked `apiOnly` in the gate, so the auth, webhooks and ops hostnames refuse them (log reason `api_only_route_on_other_hostname`). They are `billing: "exempt"`, take no sign-in, answer 400 for a bad or extra query, 404 for an unknown app and 503 for a failed read, never an empty list, and never cache a failure. Amended by [ADR 0041](0041-community-hostnames.md): the legacy `GET /api/v1/communities` is also served on the directory host (the zone apex).
10. **The legacy shape is pinned.** `GET /api/v1/communities` returns the installed app's Control Panel array for `parish-hub-au`. Field names and types come from a live response, with synthetic values in the fixture: `id` as a string (the community id), `is_verified` as 0 or 1, `logo` null, coordinates as strings, and `address` and `city` never null, because the app lower-cases them and shows `{address}, {city}`. With a street address, `address` is the street and `city` the suburb. Without one, `address` is the suburb and `city` the state. A10d only points `communityhub.one` at core.
11. **Ops.** Seven `POST` routes under `/v1/ops/apps` (list, get, create, update, listings list, listings eligible, listings set). Reads need `ops.apps.view` (`platform_admin`, `platform_support`); writes need `ops.apps.manage` (`platform_admin`) and a ticket reference, with no fresh passkey, as `/v1/ops/communities/update` takes none: this is directory metadata. Every write records its operator event before it changes anything, with IDs and a ticket only (`app_create`, `app_update`, `app_listing_set`, the new nullable `target_app_id`). A version number refuses a stale save.

## Consequences

- **Accepted residual: a third caller of an unscoped transaction.** The control is the repository scan, as for the other two. Loosening it again is a decision for the project owner.
- **A lapse shows within six minutes**, not at once. That is the cache, and it is named in the spec.
- **White-label apps, other regions and per-app branding are deferred.** The checks on `mode` and `region` are widened by a later migration.
- **The coordinates are coarse by design.** An operator who types more digits sees the rounded value after saving.
- **Verified on the staging hostname on 2026-12-26,** in the milestone proof `day-one-proof`: an app and its listing were made in the console, and the app's routes answered for the listed parish. Logos were not visible in the admin, because its content policy refused them; that has its own fix.
- **No new AWS resource, vendor or cost.**
- **Rollback.** Revert the merge. Migration `0050` is expand-only. A hand rollback drops only the two tables and the function; the audit column and widened check values stay, because operator events are append-only and old code accepts them.

## Alternatives considered

- **Keep `?near=` on the server.** Rejected: it sends the device's location to us for a sort the app already does.
- **Exact coordinates.** Rejected: a parish, a presbytery or a school could be pinpointed.
- **`verified` on the community.** Rejected: one app's verification is not another's.
- **A tenant-scoped read per community.** Rejected: a public route has no tenant, and a read per community does not scale.
- **A second definer function for entitlements.** Rejected: entitlements are `platform` and `app` reads the `platform` role already makes; the batch lives in `core/entitlements`.
