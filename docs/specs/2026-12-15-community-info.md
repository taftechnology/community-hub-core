# Spec: Community Info (A10a)

Slug: community-info
Status: approved (2026-12-15, Abdus Salam)
Architecture refs: §6.3 (app schema), §12.1 (classification); ADR 0025 (media storage), ADR 0026 (the communities list label, D1 and point 2); `docs/specs/2026-12-06-ops-communities.md` (what moved to A10); `docs/specs/2026-12-15-forms-enquiries.md` (O3); owner decisions 2026-12-15 (A10 is split into A10a–A10d; this is A10a)

## Problem

A community cannot record its own details in core. There is no address, phone, email, emergency number, logo or time zone. The sidebar and the community switcher show the slug, not the community's name. Notices and events use the browser's time zone, so a staff member in another state sees and saves times in the wrong zone; enquiry counts use `Australia/Sydney` for every community. The mobile contact panel (A10c) and the website (lane C) have nothing to read.

## Scope

In:

- Settings → General Settings: a **Community information** panel to view and edit the community's details.
- The community logo upload, published for public use.
- The community's name (Site Title, else the ops name, else the slug) becomes the label `POST /v1/access/communities/list` returns, in both its staff and support branches.
- Notices, events and enquiry counts use the community's stored time zone when one is set.
- A new permission `settings.manage`.
- The files module serves image purposes correctly (content type, signature, file name), not only PDFs.
- Row A10 split into A10a–A10d in `docs/work-split.md` and the roadmap.

Out:

- Any public or mobile read of these fields: the mobile contact panel is A10c, the app routes A10d, the website collections lane C (C2). Those rows read the stored time zone and the profile through this chunk's module's public interface, and reclassify fields to `public` when they publish them.
- The banner image and the website header logo settings.
- A community-wide list of form notification addresses (forms spec O3).
- Date format, time format, currency and language settings (see Laravel parity).

## Behaviour

### Who

- Reading and saving the profile needs `settings.manage` in that community. The permission is added to the catalogue (so `org_owner` and `org_admin`, which hold the whole catalogue, pass it), to the built-in `community_admin` role, and to the permissions a custom role may hold.
- Staff without it do not see the panel. The Billing panel is unchanged.
- Server-side readers (the label, the time zone) read the profile through the module's public interface, without the permission, because they reveal only the name and the zone.

### The panel

Settings → General Settings, above Billing. A read view, and **Edit**, which opens a form. All fields are optional except Site Title and Time zone:

| Field             | Rule                                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Site Title        | Required, 1–120 characters, trimmed.                                                                                                                                                   |
| Site description  | Up to 500 characters.                                                                                                                                                                  |
| Denomination      | One of Laravel's nine values, or none. A profile field only; the community type (ops console) still drives the vertical pack.                                                          |
| Mission statement | Up to 1,000 characters.                                                                                                                                                                |
| Description       | Up to 5,000 characters, plain text.                                                                                                                                                    |
| Physical address  | Up to 300 characters, multi-line.                                                                                                                                                      |
| Mailing address   | Up to 300 characters, multi-line.                                                                                                                                                      |
| Phone             | Up to 40 characters: digits, spaces, `+`, `(`, `)`, `-`.                                                                                                                               |
| Emergency phone   | Same rule. Its own field; the mobile panel (A10c) hides the emergency line when it is empty.                                                                                           |
| Fax               | Same rule.                                                                                                                                                                             |
| General email     | A valid email address, up to 254 characters.                                                                                                                                           |
| Website           | An `http://` or `https://` address, up to 300 characters.                                                                                                                              |
| Time zone         | Required. An IANA zone, checked on the server with `isValidTimeZone`; the picker lists the Australian zones first, then the rest, and shows the current local time in the chosen zone. |
| Logo              | PNG, JPEG or WebP, up to 2 MB. Shown at 64 px in the read view, with **Replace** and **Remove**.                                                                                       |

- **Hints:** under the contact fields, "Use the office's details, not a person's. These may later appear in the app and on the website." Under the logo, "Do not use a photo of a child."
- **No sample values.** Empty fields show "Not set" in the read view and are empty in the form.
- **First use:** "No community information yet" and **Add details**. Site Title starts from the ops name, else empty.
- **Save:** one request with every field. Each invalid field shows its message beside it, and nothing is saved. A version number stops a stale save ("Someone else changed these details. Reload to see their changes."). Two first saves at once: the second gets the same conflict message, not an error.
- **Logo:** uploaded through the files flow with a new purpose `community_logo`. It stays private until the form is saved. On save the file is published to the public bucket with its own content type, and its public key is stored. Replacing or removing it queues the old public copy for removal in the same transaction (ADR 0025 point 4), and the get and save routes drain queued removals.
- **Errors:** a load failure shows the message and **Retry**. A save failure keeps the form and its values.

### The label

`POST /v1/access/communities/list` returns as each community's label the Site Title if set, else the ops name, else the slug, from one shared function used by both the staff branch and the support branch. Nothing else in that route changes.

### Time zones

Notices (list, get, save), events (list, get, save) and enquiry counts use the community's stored zone when one is set; otherwise notices and events keep using the `timeZone` the admin sends, and enquiry counts keep `Australia/Sydney`, as today. The request field stays, so nothing breaks. Those screens show "Times in Australia/Perth" when the zone in use differs from the browser's.

## Data

Amended 2026-12-16: the action names follow the three-segment rule.

Migration `0049_community_info`, expand only. The table is owned by a new module `modules/features/community-info` (an `app` table needs a feature module; `core/tenancy` owns only `platform`).

`app.community_profiles`, one row per community:

| Column                                | Type                                  | Class                                        |
| ------------------------------------- | ------------------------------------- | -------------------------------------------- |
| `org_id`                              | uuid not null                         | internal                                     |
| `community_id`                        | uuid not null, unique                 | internal                                     |
| `site_title`                          | text not null (1–120)                 | internal (published later by A10c or lane C) |
| `site_description`                    | text null (≤500)                      | internal                                     |
| `denomination`                        | text null, check: the nine values     | internal                                     |
| `mission_statement`                   | text null (≤1000)                     | internal                                     |
| `description`                         | text null (≤5000)                     | internal                                     |
| `physical_address`, `mailing_address` | text null (≤300)                      | internal                                     |
| `phone`, `emergency_phone`, `fax`     | text null (≤40)                       | internal                                     |
| `general_email`                       | text null (≤254)                      | internal                                     |
| `website`                             | text null (≤300, `http(s)://`)        | internal                                     |
| `time_zone`                           | text not null                         | internal                                     |
| `logo_file_id`                        | uuid null, references the files table | internal                                     |
| `logo_public_key`                     | text null                             | internal                                     |
| `version`                             | integer not null default 1            | internal                                     |
| `updated_at`                          | timestamptz not null                  | internal                                     |
| `updated_by_user_id`                  | uuid not null                         | internal                                     |

- Everything is `internal` now, because nothing serves it to guests in this chunk (§12.1). A10c and lane C reclassify the fields they publish. The emergency phone may be a person's mobile, which is why the hint asks for the office's.
- Nothing is encrypted, and nothing is filtered or sorted except by `community_id`.
- RLS, `FORCE ROW LEVEL SECURITY`, the standard `org_id` policy, and `community_profiles_definer_read` (`FOR SELECT TO migrator USING (true)`), as migration 0030 does for the definer function's other tables (ADR 0026 point 3).
- The permission list: `settings.manage` is added to the `custom_role_permissions_permission` check, as migration 0045 did for `forms.manage`.
- The `communities/list` definer function is dropped and recreated (its `RETURNS TABLE` changes). It keeps `community_id` and `slug` first and adds `site_title` and `name`. It returns no other profile column. Its privileges are restored exactly as migration 0030 set them: owner `migrator`, `REVOKE ALL … FROM PUBLIC`, `GRANT EXECUTE … TO app`.
- The audit action `community_info.profile.saved` (IDs and the version only), and `community_info.permission.denied` when a caller without `settings.manage` is refused.

## Rules touched

- **Permission:** `settings.manage`, declared in the new module's manifest, added to the policy catalogue and `community_admin` (`packages/policy/src/decide.ts`), the capabilities list (`packages/contracts/src/access.ts`), the role permission list (`modules/core/access/domain/role.ts`) and the admin's role labels.
- **Tenancy:** a new `app` table, and a change to a SECURITY DEFINER function that reads across organisations. It returns two more name columns and nothing else.
- **Files:** a new purpose `community_logo`; publishing and opening take the file's own content type and name; PNG, JPEG and WebP signatures.
- **Children:** the logo hint. **Residency:** no outbound call; a published logo is public content (§1 rule 1).

## Contracts

`packages/contracts/src/community-info.ts`:

- `POST /v1/community-info/get` `{ communitySlug }` → `{ profile | null, opsName | null }`.
- `POST /v1/community-info/save` `{ communitySlug, version | null, …fields, logoFileId | null }` → the saved profile. 409 `version_conflict` (also for two first saves); 400 with field errors; unknown keys refused.
- The files contract's purpose list gains `community_logo`.
- `communities/list`: the label's source changes; its shape does not.

No event, entitlement key or website collection changes.

## Risks

- **Cross-organisation read.** Tests assert a user gets labels only for communities where they hold a role, that the function returns no other profile column, and that a site title really appears (the definer read policy).
- **A person's details or a child's photo.** The hints, and `internal` classification until a later row publishes.
- **A wrong saved zone** shifts every time on those screens. The picker shows the local time in the chosen zone.
- **Logo files.** The signature check refuses an SVG, a PDF or anything renamed. A published copy is served with its own type.
- **A replaced logo lingering.** Removal is queued in the save transaction and drained by this module's routes.

## Laravel parity

Laravel's General Settings → Community tab (`app/Http/Controllers/GeneralSettingsController.php`, `app/DTOs/Settings/GeneralSettingsSaveDTO.php`, `resources/js/Pages/GeneralSettings.jsx`), saved as one JSON blob:

| Laravel                                                                                                 | Here                                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `site_title` (required)                                                                                 | **Kept.** It now also labels the sidebar and switcher.                                                                 |
| `site_description` (max 500)                                                                            | **Kept.**                                                                                                              |
| `community_name`                                                                                        | **Kept** as the ops-console name (ops-communities spec).                                                               |
| `denomination` (nine values)                                                                            | **Kept**, as a profile field.                                                                                          |
| `mission_statement`, `community_description` (no limit)                                                 | **Changed**: limited to 1,000 and 5,000 characters, so a paste cannot bloat the app and website.                       |
| `community_logo`                                                                                        | **Kept**, as a published PNG, JPEG or WebP; SVG refused.                                                               |
| `banner_image`, `logo{text,image,useImage,width,height}`                                                | **Moved** to the website (lane C) and the mobile home (A10c).                                                          |
| `app_url` ("Site URL")                                                                                  | **Dropped**: core knows each community's own addresses.                                                                |
| `homepage_page_id`                                                                                      | **Moved** to the website (lane C).                                                                                     |
| `saturday_evening`, `sunday_morning`, `weekday_services`, `special_services`                            | **Moved** long ago to Mass Times (done).                                                                               |
| `theme`, `primary_color`                                                                                | **Moved** to the website (lane C).                                                                                     |
| `physical_address`, `mailing_address`, `phone_number`, `emergency_phone`, `fax_number`, `general_email` | **Kept**, with format checks.                                                                                          |
| `website` (`url` rule, `http` allowed)                                                                  | **Kept**, `http` and `https`.                                                                                          |
| `timezone` (required)                                                                                   | **Kept**, and now used by notices, events and enquiry counts.                                                          |
| `date_format`, `time_format`, `currency`, `language`                                                    | **Dropped**: core formats every date and time in en-AU and every amount in AUD; a setting nothing reads would mislead. |
| `form_notification_emails`                                                                              | **Changed**: per-form recipients (forms spec O3, owner decision).                                                      |
| Sample values in name, mission and description                                                          | **Dropped.**                                                                                                           |
| Unvalidated keys saved (`fromRequest` stores `$request->all()`)                                         | **Fixed**: a strict body.                                                                                              |
| Errors only in the console                                                                              | **Fixed**: each error beside its field.                                                                                |

## Out-of-band

- No new subprocessor, AWS resource or cost (ADR 0025's bucket and CloudFront).
- ADR 0026 gets a one-line amendment: point 2's function output gains `site_title` and `name`, as its D1 anticipated.
- Staging verification: the next lane A milestone proof.
