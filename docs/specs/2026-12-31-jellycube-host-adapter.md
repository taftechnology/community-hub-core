# Spec: A website for each parish

Slug: jellycube-host-adapter
Status: draft
Architecture refs: §8, §11, §12.1, §15.1, §15.2, §15.4, §17; ADR 0025, ADR 0027, ADR 0052. Work split row C4, and the editor's screen from row C7. **Sensitive: authentication** (the editor's sign-in) **and tenancy** (which person may open which website), so it uses the full spec, plan and second review.

## Problem

Jellycube can read a parish's events, notices, bulletins and Mass times (`public-content-api`), but no parish can have a website. Nothing creates one, nobody can open the editor, and the pages would have codes for addresses.

## Scope

Six parts, built and tested one at a time, in this order:

1. **Create the website** and show its status.
2. **Sign-in and roles**, and the editor opened inside the admin.
3. **Readable page addresses**, such as `/events/parish-picnic`.
4. **The parish's own domain.**
5. **Taking a website down and bringing it back.**
6. **"Edit in Community Hub"** links from the editor to the right item.

The editor's screen is here, not in C7, because sign-in and the edit links can't be tried without it, and a website isn't public until someone presses Publish in it.

Out:

- The parish template and its design (C7). Until then a small test template is used.
- Telling Jellycube that content changed (C6). **No real parish gets a website before C6 ships.**
- Forms, RSVP and donations on the website (C5). Blog, gallery, team and media (C3).
- Closing a community, which isn't built yet. That chunk deletes the website.
- Redirects from old Laravel addresses (Phase 5, see part 3).

## Behaviour

**Website & CMS** appears in the sidebar for a person who holds one of the two website permissions. Its screens use the admin's existing panels, badges, alerts and dialogs. Without the plan, the page shows the same upgrade prompt as the other modules.

### 1. Create the website

An owner or admin sees one field, the website's address, filled in with the community's own slug, and **Create website**. A person presses the button. Nothing is created by turning a plan on.

| State               | The screen shows                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| No website          | The address field and Create website. A `content_editor` reads that an admin has to create it                                           |
| Address taken       | "That address is taken", with Jellycube's suggestions to choose from                                                                    |
| Being built         | A progress bar and the current step, usually for one to three minutes. Leaving the page doesn't stop it                                 |
| Build failed        | "The website couldn't be built" and **Try again**                                                                                       |
| Built, not public   | "Not published yet", and Open editor                                                                                                    |
| Public              | The address as a link, when it was last published, and Open editor                                                                      |
| Jellycube is down   | "The website service can't be reached. Try again soon." The last known state stays, and the public website is not affected              |
| Not set up here     | "Websites aren't set up yet." for an environment with no Jellycube keys                                                                 |
| Website limit found | "No more websites can be created right now. Contact support." and an alert to us, because the limit of 25 is raised by asking Jellycube |

One community has one website. Pressing twice, two admins at once, or a lost answer never makes a second one.

A website that was never published can be removed and created again, for example to change its address. **A published one can't be deleted from the admin**, because Jellycube then holds its address for 12 months. That goes through support.

### 2. Sign-in and roles

**Open editor** opens the website inside the admin. There is no Jellycube account or password.

| Permission       | Who has it                                  | Can                                                                                         |
| ---------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `website.manage` | `org_owner`, `org_admin`, `community_admin` | Create the website, set its domain, edit, publish, share previews, restore earlier versions |
| `website.edit`   | The same three, and `content_editor`        | Edit and save. No publishing                                                                |

Both can be given to a custom role, as other permissions can. The editor opens for nobody else. It also stays closed:

- in a support session, because a support operator doesn't edit a parish's website;
- while the community is suspended or read-only for billing, because its staff can't write anywhere else either.

When someone loses their role, core ends their editor session at once. If that call fails, the session ends by itself within 15 minutes, because the editor has to ask core again.

The editor and Jellycube's status pages carry Community Hub's name, colours and logo.

### 3. Readable page addresses

| Item     | Address                                                         |
| -------- | --------------------------------------------------------------- |
| Event    | `/events/parish-picnic`                                         |
| Bulletin | `/bulletins/weekly-bulletin-2026-12-06`: the title and its date |
| Notice   | Stored the same way. Notices have no page of their own today    |

- The address is made from the title when the item is first published, scheduled or approved, so a draft's title never gets out. It **never changes** after that, even if the title does, so shared links keep working.
- If it's taken, it gets a number: `parish-picnic-2`. A title with no Latin letters becomes `event-2026-12-20`.
- Items published before this chunk get theirs before that community's website is created.
- While the website is public and the item is on it, its page in the admin gains **View on website** and **Copy link**.
- An event that has ended leaves the website, and its page answers "not found".

### 4. The parish's own domain

An admin types a domain, with or without `www`. Core shows the two DNS records to add, each with a copy button, and what is still missing in plain words. When it works, the website opens on the parish's domain, and the default address sends visitors there.

- A domain that another website uses is refused.
- To change it, the admin removes the old one first. Removing asks for confirmation, and the website goes back to its default address.
- If the domain stops working later, the screen says which record is missing.

### 5. Taking a website down and bringing it back

| What happened                                        | The website                                                                              |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| The community is suspended in the ops console        | **Stays up**, for every reason. ADR 0027 says a suspension doesn't block the public site |
| Billing is read-only                                 | Stays up                                                                                 |
| The plan no longer has `website.jellycube`           | Shows "unavailable" within a few minutes. Nothing is deleted                             |
| The plan has it again                                | Comes back as it was, and reads all content again                                        |
| Jellycube's own team took it down or removed content | The screen says so, with the reason Jellycube gave                                       |
| It was deleted at Jellycube                          | The screen offers Create website again                                                   |

### 6. Edit in Community Hub

Parish content is read-only in the editor. **Edit in Community Hub** opens that event, notice, bulletin or the Mass times in the admin, in the same community. With no single item chosen, it opens the list. A person without that item's permission sees the admin's usual "no access" message, and an item that is gone shows "not found".

### Website templates (ops console)

Added while part 1 was tested, at the website lane owner's request. Without it, a new template means a change of settings and a restart.

**Website templates** in the ops console shows the templates as cards: cover, name, file and state. A `platform_admin` uploads one with a .zip, a name and an optional cover, edits its name and cover, or deletes it after a confirmation. Websites made from a template keep their own copy. Details are in `docs/ops-console.md`, area 9.

- **This is in Lane A's area**: a screen in the ops console, two tables in `core/tenancy` and one operator event. It needs that lane's review.
- **The zip travels in pieces of 1 MB** through our own API, and waits in Postgres until it has been sent. The Files bucket was the other way, but it is per organisation, and the ops console would need a wider content policy, CORS and IAM for one rare upload.
- **Sending runs after the answer**, because it can take longer than a request may. If the service stops while sending, the template shows as failed after five minutes and is uploaded again.
- **The cover stays with us.** The browser makes it a JPEG of up to 512 KB first. It is drawn on a canvas, so the console's content policy doesn't change.
- **Not in this piece:** renaming and removing a template, and a community choosing one. **Create website** still uses the template in the settings.

## Data

One migration wave, additive only. Nothing here is personal data.

| Table or column                                                          | Holds                                                                                                                                                                                            | Class                                     |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| `app.websites`, new, in a new module `website`                           | One row per community, unique on it: our reference and Jellycube's id, the label, address, status, first and last publish, own domain and its status, the time of the last event, who created it | `public`: addresses. `internal`: the rest |
| `platform.website_templates` and `platform.website_template_pieces`, new | The ops console's template library, and a zip on its way to Jellycube                                                                                                                            | `internal`                                |
| `platform.website_receipts`, new                                         | Used signature numbers and webhook ids, with an expiry. Expired rows are deleted                                                                                                                 | `internal`                                |
| `app.events.slug`, `app.bulletins.slug`, `app.notices.slug`, new columns | The readable address, unique in the community                                                                                                                                                    | `public`                                  |
| `app.public_site_origins.managed`, new column                            | True for an address the website put there                                                                                                                                                        | `internal`                                |

- `app.websites` has `org_id`, RLS and `FORCE ROW LEVEL SECURITY`.
- The editor's sign-in call names only the website, so a database function answers which community it belongs to, and nothing else. Core then checks the person's permission in that community, **and** that the community's own row names the same website.
- A `managed` address shows in Forms → Website addresses as part of the website. It can't be removed there, and it doesn't count towards the 20.

## Rules touched

- **Authentication (§11).** The editor's token needs the same staff session and second factor as every admin call. It lasts five minutes, for one community and one website. It carries an opaque user id and a role name, never a name or an email.
- **Tenancy (§1 rule 2).** A person gets a token only for a community where they hold a website permission. Every signed call to Jellycube names the community of the row being worked on, never one from the request.
- **No personal data in URLs (§1 rule 5).** A page address is made from the title of an item that is already public. A title can hold a person's name, as in a funeral notice. Laravel has readable addresses too. It still needs the project owner's word, because the rule says "ever". Core's logs keep the route's pattern, never the address.
- **Children (§1 rule 4).** Nothing new is sent. Photos added in the editor follow ADR 0052 point 9.
- **Entitlement:** `website.jellycube`. **Permissions:** `website.manage` and `website.edit`, new.
- **Audit:** website created, removed, domain added, domain removed, taken down, brought back. Edits and publishes are in Jellycube's own history.
- **Secrets:** the key secret and the sign-in key are in Secrets Manager in Sydney. The admin gets only the host id and the editor's address, which aren't secret.

## Contracts

**Admin routes,** by community, with the usual write guard:

| Does                                           | Permission                         |
| ---------------------------------------------- | ---------------------------------- |
| Read the website's state and progress          | `website.edit` or `website.manage` |
| Check an address, create, remove (unpublished) | `website.manage`                   |
| Set, check and remove the domain               | `website.manage`                   |

**Routes for Jellycube and the editor,** added to the three in `public-content-api`, all on the API hostname and answered by the SDK's handler:

| Route                                             | For                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------- |
| `POST` and `OPTIONS /jellycube/token`             | The editor's sign-in. Only the admin's own origin may call it       |
| `GET /jellycube/.well-known/openid-configuration` | How Jellycube checks the token                                      |
| `GET /jellycube/.well-known/jwks.json`            | The public key                                                      |
| `POST /jellycube/webhooks`                        | What happened to a website                                          |
| `GET /jellycube/theme`                            | Name, colours, logo. The logo is served from the admin's own origin |

**The role sent to Jellycube** follows the permission: `community_admin` for `website.manage`, `content_editor` for `website.edit`. Both names are in the role table of ADR 0052, and this is what lets a custom role work.

**Creating.** Core saves the row first, then calls `sites.create` with a key that is the same on every retry. If the service stops in between, the timer below finishes the job. A new attempt after a failed one gets a new reference.

**Webhooks** can arrive late and out of order. For each one, core asks Jellycube for the website's current state and saves that.

**Own domain, in this order:** the domain works → core saves it in `app.public_site_origins` → core answers the webhook → Jellycube starts the redirect. The other order would break forms on the new address.

**A timer,** like the existing ones, compares each website with what it should be: a build that stopped halfway, a plan that ended or came back, a domain that changed, a webhook that never came. A failed call is tried again, and never blocks a person's save, an ops action or a billing webhook.

**Repeated requests.** `platform.website_receipts` replaces the SDK's own memory, so a repeated signed request is refused by every running copy of the service. `public-content-api` left this for here.

**A correction to `public-content-api`.** That spec and its code answer an error for a suspended community, and expect this chunk to suspend the website. ADR 0027, decided by the project owner, says public content is unaffected by a suspension. So content is served as usual, and the code, its test and those two lines change here.

**Content security policy.** The admin may show Jellycube's editor address in a frame, and nothing else. This is a Terraform change.

**New settings,** all or none with the four that exist: the sign-in key and the test template's id.

**New dependency:** `@jellycube/client`, at the same exact version as `@jellycube/server`. MIT, our own product, no dependencies.

## Risks

| Risk                                               | What limits it                                                                                                                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Someone opens another parish's website             | Permission checked in the community's own transaction, and the community's own row must name the website. Tests with two communities, a person in both, and a person in one |
| Someone keeps editing after losing their role      | The session is ended at once, and ends by itself within 15 minutes                                                                                                          |
| Two websites for one community                     | Unique row, saved before the call, and the same key on every retry                                                                                                          |
| A webhook in the wrong order leaves a wrong state  | The current state is read each time, and the timer checks it again                                                                                                          |
| Forms stop working on a new domain                 | The address is saved before the answer. A test fails if the order changes                                                                                                   |
| A page address changes after people shared it      | Never changed after it's set. A test renames a published event                                                                                                              |
| A website goes down because a plan check failed    | A failed check is "unknown", and changes nothing. Only a clear "no" takes a website down                                                                                    |
| A parish starts on a default address we don't keep | A website keeps its default domain for good, so no real website is created before that domain is chosen                                                                     |

## Laravel parity

| Laravel                                         | Core                                                                                                                           |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Readable addresses for events and bulletins     | Kept, and never changed after that, as with Laravel's notices                                                                  |
| "View public page" and "Copy URL"               | Kept, once the website is public                                                                                               |
| Old `/notices/{slug}` links                     | **Moved** to the Phase 5 import, which can carry the old address into the new column. A new parish has none                    |
| A past event keeps its page                     | **Changed:** the page answers "not found". Past events are never sent to a website, as already agreed. Needs the project owner |
| Organiser's name on an event, a notice's author | Not sent, as `public-content-api` says                                                                                         |
| In-core page builder                            | Dropped already. It is the Jellycube editor                                                                                    |

## Out-of-band

**The chunk owner approves this spec.** At more than 800 lines and four modules it is larger than §3 of `AGENTS.md` suggests. The parts can ship as one pull request, or part 3 can be cut out into its own chunk, because nothing in it needs Jellycube. The plan decides.

**For the project owner:**

1. ADR 0052, still proposed. No code here merges before it is accepted.
2. A title that may hold a person's name in a public page address.
3. A past event's page answers "not found".
4. A website goes "unavailable" when the plan no longer includes it.
5. On staging, then production: the two secrets, and the admin's content policy.

**For the website lane's owner:**

- Register Community Hub in Jellycube, one registration for each environment, with the role table above.
- The default domain for parish websites, before the first real one.
- Ask Jellycube to raise the limit of 25 websites before it is needed.

No new cost or subprocessor beyond what ADR 0052 lists.
