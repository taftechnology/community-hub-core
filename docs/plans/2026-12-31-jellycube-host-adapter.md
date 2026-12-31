# Plan: A website for each parish

Spec: docs/specs/2026-12-31-jellycube-host-adapter.md
Slug: jellycube-host-adapter
Status: draft

**Sensitive: authentication and tenancy.** Six parts, built one after another on the branch `jellycube-integration`. Each task is one commit, test first. Each part ends tested and usable, and the chunk owner agrees to the next one before it starts. The pull request needs a branch named `feat/2026-12-31-jellycube-host-adapter`, the approved spec and plan, and ADR 0052 accepted.

Existing code to follow: `membership` and `commerce` for a module, its routes and permission; `bulletin-timer.ts` for a timer over many communities; `form-origins.tsx` and `mobile-home.tsx` for the screens.

## Part 1: Create the website

### Task 1: Bring `main` into the branch

- A merge commit. `main` has migration 0079, so ours start at 0080. One conflict is known: the route list in `apps/api/src/index.test.ts`.
- **Test:** the API, access, contracts and admin suites, and `pnpm check:boundaries`, before anything new is written.

### Task 2: The table, the permissions and the module

- **Files:** new `modules/features/website` (schema, manifest, `domain/`, `public/`); migration 0080 with `app.websites`, the function that lists websites with work to do, and the wider permission check; the permission lists in `packages/contracts`, `packages/policy` and `modules/core/access`; `drizzle.schema.ts`, `pnpm-workspace.yaml`, `turbo.json`.
- **Test first:** RLS and `FORCE ROW LEVEL SECURITY`; one row per community; another community's row can't be read; who holds `website.manage` and `website.edit`; the database's permission list matches the code's.

### Task 3: The calls to Jellycube

- **Files:** `adapters/website-jellycube/src/sites.ts` and its test. Check an address, create, read, progress, delete. Each of Jellycube's refusals becomes one of a few answers of our own, and "can't be reached" is one of them.
- **Test first:** every refusal in the SDK's documentation; no message, key or address in what is logged; the community in each call is the one asked for.

### Task 4: Create, progress and remove

- **Files:** `modules/features/website/infrastructure/`, `apps/api/src/website-admin-routes.ts`, `website-timer.ts`, `env.ts`, `index.ts`, the route list, `apps/api/Dockerfile`, `tooling/local-stack` (it passes the Jellycube settings on when a developer has set them).
- The row is saved before Jellycube is asked, and the same key is sent on every retry. The timer finishes a build whose request was cut off. A read asks Jellycube for progress only while something is being built, and not more often than every three seconds.
- **Test first:** two people press Create at once; the service stops after the row, and after the call; address taken; a failed build tried again; a published website can't be removed; Jellycube down; no keys; without the permission, without the plan, in a read-only and in a suspended community, from another community, and in a support session.

### Task 5: The Website & CMS screen

- **Files:** `apps/admin/src/website.tsx`, `website-api.ts`, `nav.tsx`, `routes.ts`, `shell.tsx`, the permission labels in the role editor.
- **Test first:** each state in the spec's table; the menu shows only with one of the permissions; a `content_editor` sees no Create button.
- **Then by hand:** a real website from a small test template, in the website lane owner's own Jellycube account, and the screen at 1440, 768 and 390 pixels, light and dark.

### Task 5a: Website templates in the ops console

- **Files:** `packages/contracts/src/website-templates.ts`, migration `0082`, `modules/core/tenancy/infrastructure/website-templates.ts`, the operator event in `modules/core/identity`, `adapters/website-jellycube/src/templates.ts`, `apps/api/src/ops-website-template-routes.ts`, `gate.ts`, `server.ts`, `apps/ops/src/website-templates.tsx`.
- **Test first:** support reads and can't write; the event comes before the row; a wrong or missing piece; two templates at once; finish called twice; Jellycube refuses, is down, or fails the check; the service stops while sending; cancelled half way; no keys.
- **Then by hand:** a real template and cover from the console to the website lane owner's own Jellycube account.

## Part 2: Sign-in, roles and the editor

### Task 6: Sign-in and webhooks

- **Files:** `adapters/website-jellycube/src/handler.ts`, `apps/api/src/website-routes.ts`, `gate.ts`, `env.ts`; a migration with `platform.website_receipts` and the function that finds a website's community; `modules/core/access` for ending a session when a role goes.
- **Test first:** no session, an expired one, no second factor, a person of another community, a person of two communities, a custom role, a support session, a suspended community; the token holds no name or email; another origin is refused; a repeated webhook is dropped by a second copy of the service; webhooks in the wrong order end in the right state; a failed `sessions.revoke` doesn't fail the role change.

### Task 7: The editor in the admin

- **Files:** `apps/admin/src/website-editor.tsx`, `@jellycube/client`, the theme; `infra/modules/aws-admin-static` for the frame rule, and `infra/` for the two secrets. The Terraform checks are tried in a scratch probe first.
- **Test first:** the exact content policy; each error the editor can report has a message; the editor closes cleanly on leaving the page.
- **Then by hand:** open, edit, publish, and lose the role while the editor is open.

## Part 3: Readable page addresses

### Task 8: The address of an item

- **Files:** a migration with the three `slug` columns; `modules/features/engagement/domain/page-address.ts` and the saves of events, bulletins and notices; the adapter's `slug.ts`; `website-content.ts`.
- **Test first:** accents, no Latin letters, a long title, a taken address, two saves at once; a draft gets none; a renamed item keeps its own; items from before are filled in before a website is created.

### Task 9: View on website and Copy link

- **Files:** `event-view.tsx`, `bulletin-view.tsx`, their routes and contracts.
- **Test first:** shown only when the website is public and the item is on it.

## Part 4: The parish's own domain

### Task 10: Set, check and remove a domain

- **Files:** the adapter's `sites.ts`; a migration with `app.public_site_origins.managed`; `modules/features/forms/infrastructure/origins.ts`; the website routes and screen; `form-origins.tsx`.
- **Test first:** the address is saved before the webhook is answered; if saving fails, the webhook is refused; a managed address survives a save in Forms and doesn't count towards the 20; every problem Jellycube names has plain words.

## Part 5: Taking a website down and bringing it back

### Task 11: Follow the plan

- **Files:** `website-timer.ts`, `website-content.ts`, `docs/specs/2026-12-30-public-content-api.md` and its plan (the two lines on suspension).
- **Test first:** the plan ends, comes back, and can't be read; a suspended and a read-only community change nothing; a suspended community's content is still served.

## Part 6: Edit in Community Hub

### Task 12: The links

- **Files:** the adapter's `collections.ts`, `website-editor.tsx`, and opening an item from its address in the events, notices, bulletins and Mass times screens.
- **Test first:** each kind of item, one that is gone, a person without its permission, and the same address in two communities.

## Last

### Task 13: Documents

- `architecture.md` (§11, §12.1, §15.1, §15.2), a runbook for registering Community Hub in Jellycube and for changing a key, `docs/roadmap.md` (this row done, snapshot) and `docs/work-split.md`.

## Settings and the change that must fail each test

| Setting                                              | Weakened source                                                | Test that must fail                     |
| ---------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------- |
| Creating needs `website.manage`                      | Ask for `website.edit`                                         | A `content_editor` can't create         |
| Creating needs the plan                              | Drop the entitlement                                           | A community without `website.jellycube` |
| One website per community                            | Drop the unique key; make a new key on each retry              | Two presses at once; a lost answer      |
| A published website can't be removed                 | Skip the check                                                 | Remove after publishing                 |
| No support session writes or opens the editor        | Leave out the check, on the routes and on sign-in              | A support session, each                 |
| The token is for a person who may open that website  | Skip the permission; trust the found community without its row | A person of another community           |
| The token's role follows the permission              | Always send `community_admin`                                  | A `content_editor`'s token              |
| The token names nobody                               | Send the email as the id                                       | The token's exact contents              |
| Only the admin's origin may ask for a token          | Accept any origin                                              | Another origin                          |
| Losing a role ends the editor session                | Skip the call                                                  | Remove a role                           |
| A repeated signed request is refused by every copy   | Keep the numbers in memory                                     | Two copies of the service               |
| A page address never changes                         | Make it again on each save                                     | Rename a published event                |
| A draft's title never gets out                       | Make the address on the first save                             | Save a draft                            |
| The new domain is saved before Jellycube is answered | Answer first                                                   | Saving fails                            |
| Only a clear "no" takes a website down               | Read a failed plan check as "no"                               | The plan can't be read                  |
| The admin frames Jellycube's editor only             | Use `https:` in `frame-src`                                    | The exact content policy                |
| Secrets are never logged                             | Log the failed call's whole error                              | The log of a refused call               |

Each change is made once, seen to fail, and put back. The weakened tree is never committed.

## Migration wave

Expand only, one wave: new tables and functions, empty columns, and a wider permission check. Older code ignores them. Numbers move if another lane takes them first.

## Checks

- After each task: the suites it touches, format, lint, types and `check:boundaries`.
- After each part: the full admin and API suites, the part's settings above, and the screens in a browser.
- Before the pull request: `pnpm gate`, `terraform test`, and one independent check with a separate second review.
- No website for a real parish, and no real data, in any of these.

## Rollback

Take the Jellycube settings out of the environment and restart. Every new route answers 404 or "not set up", and the timer stops. Websites that exist stay public with their last content. Or deploy the version before: the tables and columns stay unused. Take the two new permissions off custom roles before that, because the older service doesn't know them.
