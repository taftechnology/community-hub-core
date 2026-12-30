# Spec: Website contract, matched to the Jellycube SDK

Slug: jellycube-sdk-contract
Status: draft
Architecture refs: §7.3, §8, §11, §12.3, §15, §21.1, §25, §26 Q2 and Q13; D9; ADR 0006; new ADR 0052. Work split row C1.

## Problem

Our documents describe a Jellycube contract that was agreed before the SDK was built. The SDK is now published, and it differs. A developer who follows architecture §15 today would build a sign-in, a role mapping and a notification that Jellycube does not accept.

The documents also leave the parish's website out of day one, although the first parish needs one.

## Scope

In:

- ADR 0052, which records the contract as the SDK has it and the owner's decisions.
- `architecture.md`: §15 and the lines elsewhere that repeat it.
- `AGENTS.md` §6: the three website rules that no longer match.
- `docs/roadmap.md` and `docs/work-split.md`: the website rows, and what day one needs.

Out:

- All code, tests, migrations and settings.
- The parish template, and registering core with Jellycube.
- The default domain for parish websites. The website lane's owner will name it. It is needed before the first real website, because a website keeps the domain it was created on.

## Behaviour

Nothing changes for anyone yet. This is what the later chunks build.

**Creating a website.** A community has one website, at most. Jellycube builds it from the parish template, usually in one to three minutes. It is private until someone publishes it. The adapter's spec decides whether turning on `website.jellycube` starts the build or a person presses a button, and how the address is chosen.

**Editing.** Website & CMS opens the editor inside the admin. People change words, pictures and links on the page.

| Role                                        | In the editor                                                         |
| ------------------------------------------- | --------------------------------------------------------------------- |
| `org_owner`, `org_admin`, `community_admin` | Edit, publish, share previews, restore versions, change site settings |
| `content_editor`                            | Edit and save, no publishing                                          |
| `staff`                                     | Cannot open it                                                        |

Core also decides who may create the website and set its domain: the first row only. When someone loses their role, core ends their editor session at once (`sessions.revoke`).

**Parish content.** Events, notices, bulletins and Mass times are changed in core only. On the page, "Edit in Community Hub" opens the item in the admin.

**Updates.** A saved change shows on the website within seconds, with nobody pressing publish. Some things change by themselves: a notice expires, a scheduled event or bulletin comes due, an event ends. A periodic check finds those and sends the same message.

**Own domain.** An admin types the domain, and core shows the two DNS records to add. When it works, the website opens on it and the default address redirects there. Any name the parish owns is fine, with or without `www`.

**If something fails.** If core is down, the website keeps showing the last content it had. If Jellycube is down, saving in core still works, and the message is sent again later. If the integration isn't set up in an environment, the admin says so and nothing else breaks.

## Data

No tables in this chunk. For the adapter's spec: one row per community holding the website's Jellycube id, address, status and own domain (`internal`, except the public addresses), unique on the community. The website's addresses go in the existing `app.public_site_origins`.

What Jellycube holds:

| Held by Jellycube                          | Notes                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------ |
| Pages, words and layout                    | Written by staff in the editor                                                       |
| Photos added in the editor                 | May be stored outside Australia. No children's-photo confirmation (ADR 0052 point 9) |
| A copy of each collection                  | `public` fields only, projected by core                                              |
| An opaque user id and a role name          | For editor sessions. No name, no email                                               |
| Nothing from forms, RSVPs, gifts, children | Those post from the browser straight to the Sydney hostname, through islands         |

## Rules touched

- **AGENTS.md §1 rule 4 and architecture §12.3 (children).** Unchanged for everything core serves. Core's collections still never carry a child, with a must-fail test each. Photos added in the website editor are outside core, and this chunk adds no check on them. That narrows A-Q1 of `docs/specs/2026-12-13-events.md`, which named the public website. The gallery in the Content chunk is served by core, so A-Q1 still binds it. The confirmations on event pictures and life event photos do not change.
- **Residency (§7.3).** Website photos are a new exception, and the project owner approves it.
- **Entitlement:** `website.jellycube`, as today.
- **Secrets:** the Jellycube key and the sign-in key are secrets of the regional service. They are never logged and never in the repository.

## Contracts

**Direction 1: Jellycube calls core.** One handler, at `<public URL>/jellycube`, on the regional service. The SDK checks every signature.

| Call        | Core answers                                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------- |
| Sign-in     | `getUser`: `{ id, tenantRef, siteRef, role }` for the signed-in staff member, or nothing                              |
| Collections | `list` (paged) and `get` (by slug) for each key                                                                       |
| Islands     | Tag, version, script address, integrity hash, the origins it may call, and its settings                               |
| Theme       | Colours, font, logo and product name, for status pages and the editor. The website's own look comes from its template |
| Webhooks    | `onEvent`: published, suspended, deleted, address changed, domain changed, content removed                            |

`tenantRef` is the community's id. It comes from the verified signature, so collections need no host-to-community lookup. The public writes that islands make still find the community from the request's `Origin`.

**Direction 2: core calls Jellycube.** `sites.create`, `get`, `progress`, `checkAddress`, `suspend`, `resume`, `delete`; `sites.setDomain`, `getDomain`, `removeDomain`; `sessions.revoke`; `templates.upload`; `notifySourceChanged`.

**What differs from the old §15:**

| Old §15                                                        | The SDK                                                                                                                                                                |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core is Jellycube's OIDC provider                              | The SDK signs a five-minute token after core checks its own session                                                                                                    |
| `mapRoles(claims)` in core                                     | A role table in Jellycube: full, editor or viewer for each role name                                                                                                   |
| A JSON Schema for each collection                              | A flat list of fields: `text`, `longText`, `number`, `boolean`, `date`, `url`, `email`, `image`, `choice`, `tags`                                                      |
| Items with `html`                                              | One Markdown `body` per item, so the adapter converts core's cleaned HTML                                                                                              |
| Items found by `id`                                            | Items found by `slug`: lowercase letters, digits and hyphens, 80 at most. `id` and `publishedAt` cannot be field names                                                 |
| Filters and sorts asked of core                                | Jellycube reads the whole collection (5,000 items at most) and sorts and limits it on the page                                                                         |
| `{ hostRef, communityId, source, ids, contentVersion }`        | The same event name. The body is `{ source, ids, contentVersion }`, and the community is in the signed headers. `ids` are slugs, and `contentVersion` must always rise |
| Jellycube re-renders the affected pages after about 30 seconds | Jellycube fetches the changed items, and pages show them on the next visit. It also reads everything again about every six hours                                       |
| The editor binds collections and picks an island's form        | The template places both. An island's settings come from the template or from the item it sits on                                                                      |
| Island scripts from any address                                | From the public URL's own origin, so the regional service serves them                                                                                                  |
| Block packs                                                    | Not in the SDK                                                                                                                                                         |

**How the open collections fit.** The schemas in `packages/contracts` stay as they are, and the adapter maps them. Three things need care, and the Public Content API's spec settles them:

- `engagement.events` has a `gallery`, a list of pictures with descriptions. There is no field type for that.
- `giving.campaigns` has `splits`, a list of names and descriptions. The donate island can read them from core instead.
- `engagement.service_times` is one block of text with no id. It becomes one item with a fixed slug.

**One website per community** is a check in core and a unique constraint, because Jellycube allows more than one.

**Domain changes.** Core saves the new address in `app.public_site_origins`, then answers the `site.domain_changed.v1` webhook. Jellycube starts the redirect only after that answer. Doing it in the other order would break forms on the new address.

## Risks

- **A field leaks into a collection.** Same guard as before: allow-list projections with a must-fail test.
- **A removed item stays on a website.** The six-hour read is the last resort. So collections go to real websites only together with the update messages, and a failed message is retried.
- **The SDK is an alpha.** Pin the exact version. A new version is a pull request of its own.
- **Forms need to know who the website is.** `forms.embed` must be told which form to show. With no picker in the editor, each parish's forms need another way to be chosen. This is open, and the islands' spec settles it.
- **Website limit.** Jellycube allows 25 websites per host until it is raised.

## Laravel parity

- **Deferred:** the visual design of lists and pages by parish staff. The template sets the layout.
- **Changed:** the contact form, RSVP and donate parts are islands that post to core, as ADR 0006 already says.
- No other feature changes, because this chunk builds none.

## Out-of-band

- **Project owner approves:** ADR 0052, and above all point 9 (website photos leave core and may leave Australia, with no children's-photo confirmation) and point 10 (what day one needs).
- **Website lane's owner provides:** the default domain for parish websites.
- **Before the first real website:** Jellycube's entry in the subprocessor register gains website photos.
