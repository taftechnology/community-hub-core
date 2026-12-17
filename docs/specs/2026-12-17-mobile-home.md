# Spec: Mobile app home (A10c)

Slug: mobile-home
Status: approved (2026-12-17, Abdus Salam)
Architecture refs: §13.3 (flow: the home screen), §13.6 (compatibility), §12.1 (classification), §15 (public reads), §6 (tenancy); ADR 0025 (public media); ADR 0038 (App Registry); `docs/specs/2026-12-15-community-info.md` (A10a: logo, contact details); `docs/specs/2026-12-16-app-registry.md` (A10b); owner decisions 2026-12-15 (A10 split; keep the Expo app; OneSignal)

## Problem

A parish cannot set up its Parish Hub app's home in core: the welcome banner, the top-bar logo, the quick access tiles, the custom screens (Sacraments, Services, Ministries, Contact, Parish registration), the bottom navigation and the Community Feed posts. Laravel keeps all of this in one `website_settings` JSON row, edited on Dashboard → Mobile App, and serves it at `/api/mobile-app/settings` and `/api/mobile-app/custom-card/{id}`. A10d cannot move the installed app to core until core holds and serves this content.

## Scope

In:

- Admin **Settings → Mobile app**, with three tabs as in Laravel: **Latest Updates** (app logo, welcome banner, Community Feed posts), **Screens** (quick access tiles and custom screen content) and **Navigation** (bottom bar).
- Two tables in the `app` schema, `app.mobile_home` (one row per community) and `app.mobile_home_posts`, with `org_id`, RLS and `FORCE ROW LEVEL SECURITY`.
- Pictures (app logo, welcome picture, post pictures) through the files service, published on save as A10a's logo is (ADR 0025).
- Two public reads on the API hostname: `GET /v1/public/app-home?community=<uuid>` (the home: banner, logo, tiles, navigation, posts) and `GET /v1/public/app-home/screen?community=<uuid>&screen=<id>` (one custom screen's content). The contact screen merges the Community Info address, phone, emergency phone and email, as Laravel merges General Settings.
- Reclassifying A10a's `physical_address`, `phone`, `emergency_phone` and `general_email` to `public`, because this chunk publishes them.

Out:

- The legacy `/api/(v1/)mobile-app/*` paths and shapes the installed app calls (`settings`, `custom-card/{id}`, `services`, `sacraments`, `ministries`, `registration`, `contact-info`, `form/{id}`, `mass-timings`, `events`, `bulletins`, `notices`, `articles`, `notifications`): A10d's compatibility router maps them onto these reads and the existing public reads.
- Everything a signed-in parishioner does in the app: member sign-in, account self-deletion (`DELETE /api/(v1/)mobile/account`), mobile RSVP, `my-status` and My RSVPs. They need member sessions and move to A10d with the router; the roadmap row is updated.
- `push_notifications` and the notifications inbox: A10d and the Announcements row (OneSignal).
- Importing a parish's Laravel `mobile_app_settings` row and its pictures: the Laravel import.
- Which default bar the installed app shows when it cannot reach the server (its built-in fallback is Home, Events, Schedule, Give, Sacraments): A10d.
- Giving, tickets, products and campaigns screens: their own rows.

## Behaviour

### Who

- Staff with `settings.manage` (A10a) see **Settings → Mobile app** and can change everything on it. Others do not see the item; the API refuses them (403, audited as `mobile_home.permission.denied`).
- When the community does not hold `mobile.listing`, the page shows "Your plan does not include the Parish Hub app" with no form (AGENTS §6: no control that only 403s), and the admin routes refuse with `entitlement_missing`. The public reads return 404.
- Laravel hid "Add custom screen" and "Delete" behind a developer flag that its server did not enforce. Core has no developer role, so anyone with `settings.manage` may add and delete custom screens. The seven **app screen** tiles (below) can be renamed, re-iconed, hidden and reordered, never deleted, because the app opens its own screen for them. The five **default custom screens** (Services, Ministries, Sacraments, Parish Registration, Contact Information) are custom screens like any other and can be deleted, as Laravel's developers could; the hint warns that the app's Registration and Contact buttons then show "Nothing here yet".

### Latest Updates tab

- **Pictures** (logo, banner, posts) are uploaded from the computer: PNG, JPEG or WebP, up to 2 MB, the Community Info logo's rule. A failed or refused upload shows the reason beside the picture ("Use a PNG, JPEG or WebP picture up to 2 MB") and keeps the old picture. Laravel's media library also accepted a pasted web address; that is dropped (see parity).
- **App logo:** optional picture shown in the app's top bar. Change and Remove buttons, a 64 px preview. Hint: "If you leave this empty, the app uses your Community Info logo." Hint: "Do not use a photo of a child."
- **Welcome banner:**
  - Switch "Show the welcome banner" (default on). Off hides the banner in the app and keeps the text and picture.
  - Style: **Text banner** or **Picture** (radio). The style is stored, not inferred.
  - Text: title (up to 80 characters) and description (up to 300). Empty boxes show the defaults as placeholders, "Welcome Home" and "Connect, engage, and grow with your local community."; hint "If a box is empty, the app shows the default text you can see in it." A stored value equal to the default shows as an empty box.
  - Switch "Show the 'Parish Hub' tag" (default on), shown with the Text style only.
  - Picture: a wide picture (hint: about 2:1). With Picture chosen and no picture, Save is disabled and the note reads "Choose a picture, or switch back to Text banner, before saving." Choosing Text keeps the picture stored but unused.
- **Community Feed** (shown in the app as Latest Updates):
  - List: picture thumbnail, title and text, date, Edit and Delete (with a confirmation). Newest first. Empty state "No posts yet. Start by creating your first update!"
  - Create and edit in a dialog: title (required, up to 120, placeholder "Post Title or Author Name"), text (required, up to 5,000, plain text) and an optional picture. The date is the creation time; editing does not change it. A post is live once saved, as in Laravel.
  - A community keeps at most 200 posts; the 201st is refused with "Delete an older post first". The app is sent the newest 50.
- **Errors:** a failed save shows "Your changes were not saved." with each problem beside its field and a list at the top, as Laravel does since 2026-11-30. Success: "Mobile app settings saved."

### Screens tab

- **Quick access tiles:** a list in display order. Each tile: icon, title, subtitle, an on/off switch, Edit, and Up/Down buttons to reorder (keyboard accessible; Laravel used drag and drop). Custom tiles that are not links also have **Manage content**.
- **Edit tile:** title (required, up to 60), subtitle (up to 80), icon (from the tile icons below, shown as a picker) and, for custom tiles, the type: **List / Cards**, **Contact + Form** or **Website link**. A Website link needs an `http://` or `https://` address, up to 2,048 characters.
- **Add custom screen:** a new tile of one of those three types, added at the end.
- **Default tiles**, in Laravel's order, titles, subtitles and icons: Events, Bulletin, Services, Notices, Mass Timings, Articles, Ministries, Sacraments, Donate, Gift Shop, Parish Registration, Contact information.
  - **App screen tiles** (kind `builtin`): `events`, `bulletin`, `notices`, `mass_timings`, `articles`, `donate`, `gift_shop`. The app opens its own screen for each key. They have no content and no `/screen` read.
  - **Default custom screens**: `services`, `ministries`, `sacraments` (List / Cards) and `parish_registration`, `contact_info` (Contact + Form). They start empty and are served by `/screen` like any custom screen.
  - Mass Timings' default icon is `Clock`: Laravel's `Church` is not an icon the app has, so the app showed a star.
- **Custom screen keys** are generated (`custom_` and 8 lowercase letters or digits) and never change.
- **Contact information** keeps the word "Contact" in its title (the installed app finds its contact screen by it); the form refuses a title without it, with the message "Keep the word Contact in this title so the app shows call and email buttons".
- **Manage content, List / Cards:** items, each with title (required, up to 80), icon, subtitle (up to 120), a description in the existing rich-text editor (bold, italic, lists, headings; no links, pictures or code, as Laravel's toolbar), and an optional form. Items can be added, edited, reordered (Up/Down) and deleted. At most 50 items.
- **Manage content, Contact + Form:** rows, each with title (required, up to 80), value (up to 200), subtext (up to 120) and icon, and one optional form for the whole screen ("Attach form for submissions"). At most 30 rows. The hint says the app offers Call, Email and Map from the row's title and value, so a phone row's title should say "Phone", an email row's "Email" and an address row's "Address".
- **Contact information** also shows, read only, what the app adds from General Settings → Community Info, with a link there: rows **Parish address**, **Phone** and **Email**, and the **emergency phone**, which the app shows as its "Emergency Pastoral Care" call button. Each appears only when set.
- **Forms** offered are the community's published forms (Forms + Enquiries). With none, the select shows "No published forms yet" and a link to Forms. A form that is later unpublished or deleted is left out of the public read; the editor shows "This form is no longer published".
- **Empty content:** a screen with no items shows "Nothing here yet. Add the first item." in the editor; the app shows its own "Nothing here yet".
- **Save settings** on this tab saves the tiles and their content together, and nothing from the other tabs. Content edits are not saved until then, as in Laravel; leaving the page with unsaved changes asks for confirmation.
- At most 40 tiles.

### Navigation tab

- Bottom bar items: label (required, up to 20), icon, action, on/off. Add, edit, delete (with a confirmation) and reorder with Up/Down. At most 6 items (the bar shows five comfortably).
- **Action** is chosen from the actions the installed app understands: Home, Events, Services, Sacraments, Schedule (Mass Times), Give, My Parish, Bulletins, Notices, Articles, Registration, Gift Shop (`home`, `events`, `services`, `sacraments`, `schedule`, `donate`, `my_parish`, `bulletins`, `notices`, `articles`, `registration`, `gift_shop`; the app also accepts `give` and `parish` as synonyms, which the editor does not offer). Laravel accepted free text, which the app silently ignored when unknown.
- **Icon** is chosen from the navigation icons below.
- **Default bar** (Laravel's): Home (`home`, Home), Events (`events`, Calendar), Schedule (`schedule`, Clock), Give (`donate`, Heart), My Parish (`my_parish`, BookUser). Laravel's Schedule opened Services (`services`); here it opens Mass Times (`schedule`), which its label promises.
- Deleting every item and saving stores an empty list; the read then sends the default bar, as Laravel does. The editor says so: "With no items, the app shows the default bar." A Save button on this tab saves only the navigation.

### Icons

- **Tile icons** (the app's home map): Calendar, FileText, Shield, Bell, Home, BookOpen, Users, Droplet, Heart, ShoppingBag, UserPlus, Phone, Star, MessageSquare, MapPin, Info, Clock, Music, Sun, Globe, Briefcase, Smartphone. Content items and contact rows use the same list.
- **Navigation icons** (the app's bar map): Home, Calendar, Clock, Heart, Grid, LayoutGrid, FileText, Bell, BookOpen, Users, ShoppingBag, UserPlus, Phone, MessageSquare, MapPin, Info, Star, Shield, Droplet, Sparkles, HelpCircle, Mail, AlertCircle, BookUser.
- A stored icon outside its list is refused on save. The contract holds both lists.

### Saving

- Each tab's Save sends only that tab's fields: Latest Updates the logo and banner, Screens the tiles and their content, Navigation the bar. One version number on `app.mobile_home` stops a stale save on any of them: "Someone else changed these settings. Reload to see their changes." Posts are saved one at a time and do not touch the settings row (Laravel's post save wiped the navigation; that bug is not carried).
- A first visit has no row; the page starts from the defaults and the first save creates it.
- If the page cannot load, it shows "We couldn't load the mobile app settings. Try again." with a Try again button, and no form.

### The public reads

Served on the API hostname only, no sign-in, routes flagged `billing: "exempt"` (they write nothing; the read mode below is what lets a read-only community through), `Cache-Control: public, max-age=60`. They name the community by id, as the public forms routes do (the app has the id from the A10b directory). They find the community, check `mobile.listing` and suspension, and read in a tenant-scoped transaction, through `resolvePublicTarget` with a new read mode that skips the read-only and origin steps, which are for writes: a community whose billing is read-only still serves its home, as its website does. Unknown community, a suspended one, or one without `mobile.listing` → 404. A database failure → 503, never an empty home. Rate limited per address and community as the public forms schema read is.

`GET /v1/public/app-home?community=<uuid>` →

```
{ logoUrl, welcome: { show, style: "text" | "picture", title, description, showTag, pictureUrl },
  tiles: [{ key, title, subtitle, icon, kind: "builtin" | "cards" | "contact" | "link", link, enabled }],
  navigation: [{ key, label, icon, action, enabled }],
  posts: [{ id, title, text, pictureUrl, createdAt }] }
```

- `logoUrl` is the app logo, else the Community Info logo, else null. `title` and `description` are the stored text or the defaults, never empty. `pictureUrl` is null unless `style` is `picture` (the app shows any picture it is sent). With no saved row, the read sends the defaults: the welcome defaults, the 12 default tiles, the default bar and no posts. Picture URLs are the media CDN base plus the public key (ADR 0025), or null. Disabled tiles and items are sent with `enabled: false`, as Laravel does, so A10d can map the shape exactly.

`GET /v1/public/app-home/screen?community=<uuid>&screen=<key>` → `{ key, kind, title, items: [{ id, title, subtitle, icon, descriptionHtml, value, subtext, form }], form, emergencyPhone }`, where each `form` is `{ id, slug }` or null (the app fetches a form by id and submits by slug; A10d maps both onto the public forms routes).

- It serves custom screens of kind `cards` and `contact`, including the five default custom screens. A `builtin` or `link` tile, a disabled tile, or an unknown key → 404.
- `form` is null when none is attached or the form is not published.
- For `contact_info`, the Community Info rows come first, titled "Parish address", "Phone" and "Email" with ids `community_address`, `community_phone` and `community_email`, each only when set. `emergencyPhone` is the Community Info emergency phone, or null; it is set only on `contact_info`. The app supplies the panel's title and text.

## Data

Migration `0051_mobile_home`, expand only. Owned by `features/mobile-home` (a new module).

`app.mobile_home`: `org_id`, `community_id` (primary key `(org_id, community_id)`, as `app.community_profiles`), `logo_file_id` and `logo_public_key`, `welcome_show` (boolean, default true), `welcome_style` (`text` | `picture`), `welcome_title`, `welcome_description` (nullable text), `welcome_show_tag` (boolean, default true), `welcome_picture_file_id` and `welcome_picture_public_key`, `tiles jsonb`, `navigation jsonb`, `version`, `updated_at`, `updated_by_user_id`. Checks: lengths; `welcome_style`; `jsonb_typeof` array for `tiles` and `navigation`. The tile and navigation shapes are validated by the contract on save; SQL never filters, sorts or aggregates inside them.

`app.mobile_home_posts`: `id` (uuid), `org_id`, `community_id`, `title`, `text`, `picture_file_id` and `picture_public_key`, `created_at`, `updated_at`, `created_by_user_id`. Index on `(community_id, created_at desc)`.

Each picture is a nullable file id and public key pair, as A10a's logo: a check that a key needs its file id, and a composite foreign key `(org_id, community_id, file_id)` to `app.files` with `ON DELETE restrict`. Both tables: RLS, `FORCE ROW LEVEL SECURITY`, the standard `org_id` and community policies, grants to `app` as the other `app` tables.

`app.files`: purpose `mobile_home_picture` (PNG, JPEG or WebP, signature checked, as `community_logo`), added to `files_purpose` and to the `files_purpose_content_type` pairing check.

Classification (§12.1): `public`: `logo_public_key`, `welcome_show`, `welcome_style`, `welcome_title`, `welcome_description`, `welcome_show_tag`, `welcome_picture_public_key`, `tiles`, `navigation`, and the posts' `id`, `title`, `text`, `picture_public_key`, `created_at`. `internal`: `org_id`, `community_id`, every `*_file_id`, `version`, `updated_at`, `updated_by_user_id`, `created_by_user_id`. A10a's `physical_address`, `phone`, `emergency_phone` and `general_email` become `public` in the community-info manifest's `dataClasses`, by the project owner's decision (2026-12-17, Abdus Salam; Laravel already serves them to the app). A10a noted that the emergency phone may be a priest's mobile; its hint asks for the office's details, and the Community Info panel gains a line under the four fields: "These show in the Parish Hub app."

No `is_minor` data. No encrypted column. Nothing in these tables is personal data except that a post's or a card's text could name a person, including a child; staff write it for publication, as a notice's text, and the post and content editors carry the hint "Do not name or show a child".

Down: expand only. A hand rollback drops the two tables; the widened file checks stay until no row holds the new purpose.

## Rules touched

- **Permission:** `settings.manage` (existing) for every admin read and write.
- **Entitlement:** `mobile.listing` for the page, the admin routes and the public reads.
- **Modules:** mobile-home reads the community's logo key and contact fields through a new `community-info` public reader, `readAppContact(tx, scope)`, and published forms through the forms module's public interface. No cross-module table access.
- **Tenancy:** two new `app` tables with `org_id`, RLS and FORCE RLS; every query through `packages/db` helpers with the tenant scope set per transaction. The public reads use the existing scoped public path; no definer function and no unscoped transaction.
- **Children:** the logo and picture hints; nothing reads people or households.
- **Public content:** picture files are published to the public bucket only on save; drafts never are. The rich-text description is sanitised on save with the allow-list notices use (`sanitiseServiceTimesHtml`), and again on read.
- **Audit:** `mobile_home.settings.saved`, `mobile_home.post.created`, `mobile_home.post.updated`, `mobile_home.post.deleted`, `mobile_home.permission.denied`; IDs and versions only, never field text.
- **Gate:** two new public GET paths on the API hostname only, CORS not needed (the app is not a browser).

## Contracts

`packages/contracts/src/mobile-home.ts`: the settings body and response, tile, item and navigation schemas (icon and action enums), post bodies, the two public responses. Admin routes, all `POST`, ids in bodies: `/v1/mobile-home/get`, `/v1/mobile-home/save`, `/v1/mobile-home/posts/list`, `/v1/mobile-home/posts/create`, `/v1/mobile-home/posts/update`, `/v1/mobile-home/posts/delete`, and picture upload through the files service's upload flow that A10a's logo uses, with purpose `mobile_home_picture`. Errors: `version_conflict`, `entitlement_missing`, `form_not_found`, `too_many_posts`, `picture_required`, `contact_title_required`, `validation_failed`.

`features/mobile-home/module.manifest.ts`: the two tables in `dataClasses`, the audit actions, the entitlement `mobile.listing`.

## Risks

- **Another community's content in the app.** Tenant-isolation tests on both tables and both public reads (two organisations; the read with community A's id never returns B's tiles, posts or pictures).
- **A child named or shown in public text or pictures** (rule 4). The hints on every picture, post and content field; staff publish deliberately, as with notices.
- **The emergency phone being a person's mobile.** The Community Info hint and the new "shows in the app" line; the owner's decision above.
- **A draft picture made public.** Published on save only, removed from the public bucket when replaced or deleted (A10a's removal queue); the hints. A must-fail test that an unsaved upload is not public.
- **Script in rich text.** Sanitised on save and on read; a must-fail test with `<script>`, `onerror` and a `javascript:` link.
- **A broken app home from bad JSON.** The contract validates every save; the public read re-parses and drops an invalid tile rather than failing the whole home, logging the class only.
- **Unknown icons or actions** making dead tiles. Enums in the contract, matching the app's lists.
- **Load.** One indexed read per request plus the posts query; one-minute caching; rate limit.

## Laravel parity

Laravel: `app/Http/Controllers/MobileAppController.php`, `resources/js/Pages/MobileApp/Settings.jsx`, `website_settings` key `mobile_app_settings`, the `/api/mobile-app/*` reads.

| Laravel                                                                      | Here                                                                                                                                                   |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Dashboard → Mobile App, `System Settings Management` permission              | **Kept** as Settings → Mobile app, `settings.manage`.                                                                                                  |
| Three tabs: Latest Updates, Mobile App Screens, Navigation                   | **Kept**.                                                                                                                                              |
| App logo with fallback to the community list's logo                          | **Kept**; the fallback is the Community Info logo, which is what the community list now serves (A10b).                                                 |
| Welcome banner: title, description, defaults, show switch, tag switch        | **Kept**, with length limits added (Laravel had none).                                                                                                 |
| Banner as a picture from the media library                                   | **Kept**. **Changed:** the style is stored, not inferred from whether a picture is set.                                                                |
| Community Feed posts: title, text, picture, created time, edit, delete       | **Kept**, with length limits and a 200-post cap. **Changed:** the app gets the newest 50 (Laravel sent all).                                           |
| Quick access tiles: reorder, on/off, title, subtitle, icon, link             | **Kept**. **Changed:** reorder by Up/Down buttons rather than drag and drop (keyboard accessible, WCAG 2.2 AA).                                        |
| Custom screen types List / Cards, Contact + Form, Website link               | **Kept**.                                                                                                                                              |
| Add custom screen and delete, developer-only in the UI                       | **Changed:** anyone with `settings.manage`; core has no developer role, and Laravel's server never enforced it.                                        |
| Card items with rich-text description and an optional form                   | **Kept**, sanitised; at most 50 items.                                                                                                                 |
| Contact rows, attached form, General Settings rows merged on read            | **Kept**, merged from Community Info, with Laravel's row titles. **Changed:** Laravel always dropped `emergency_ext`; Community Info has no extension. |
| Emergency phone as the app's call panel (`emergency_phone`)                  | **Kept** as `emergencyPhone` on the contact screen.                                                                                                    |
| Default tiles' order, titles, subtitles and icons                            | **Kept**. **Changed:** Mass Timings' icon `Church`, which the app lacks, becomes `Clock`.                                                              |
| Default bar: Home, Events, Schedule (`services`), Give (`donate`), My Parish | **Kept**. **Changed:** Schedule opens Mass Times (`schedule`), as its label says.                                                                      |
| Empty navigation falls back to the default bar                               | **Kept**.                                                                                                                                              |
| Pasted web address for the logo, banner or a post picture                    | **Dropped**: pictures are uploaded, so they are signature-checked and published from our bucket.                                                       |
| Navigation: add, edit, toggle, delete; free-text action and icon             | **Kept**. **Changed:** actions and icons from the app's lists; reorder added; at most 6 items.                                                         |
| Default custom screens deletable (they are `is_custom`)                      | **Kept**, with a hint about the app's Registration and Contact buttons.                                                                                |
| Errors listed on a failed save                                               | **Kept**.                                                                                                                                              |
| Media library upload, any file up to 50 MB, SVG and GIF allowed              | **Changed:** PNG, JPEG or WebP pictures through the files service, signature checked, the same limit as the Community Info logo.                       |
| Post save sent no navigation and wiped it                                    | **Dropped** (bug).                                                                                                                                     |
| `/api/mobile-app/settings`, `custom-card/{id}` and the per-card reads        | **Changed:** served as `/v1/public/app-home` and `/screen`; A10d maps the legacy paths and shapes onto them.                                           |
| `push_notifications` flag, notifications inbox                               | Moved to A10d and Announcements.                                                                                                                       |
| `DELETE /api/mobile/account`, mobile RSVP, My RSVPs                          | Moved to A10d (need member sessions).                                                                                                                  |
| Mass Timings editor (`/dashboard/timings`)                                   | Already in core (Mass Times); the Mass Times tile opens the app's schedule screen.                                                                     |

## Out-of-band

- No new AWS resource, vendor, subprocessor or cost.
- **Project owner decision (2026-12-17, Abdus Salam):** Community Info's address, phone, emergency phone and email are published in the app (they were `internal` in A10a).
- No ADR: the reads follow the existing public-read pattern and §13.3 already names the home screen. `architecture.md` §13.3 is updated to the real paths (`/v1/public/app-home`, `/screen`, by community id, as the public forms routes; §13.3's `/v1/c/{slug}/...` member paths are A10d's), and the roadmap and work-split rows move the member features to A10d.
- Sensitive for review: tenancy (two new `app` tables and a public read of tenant content) and public publishing of pictures. A second fresh-context review runs on the pull request.
- Staging verification: the next lane A milestone proof.
