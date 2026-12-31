# Plan: A website for each parish

Spec: docs/specs/2026-12-31-jellycube-host-adapter.md
Slug: jellycube-host-adapter
Status: draft

**Sensitive: authentication and tenancy.** Six parts, built one after another on the branch `jellycube-integration`. Each task is one commit, test first. Each part ends tested and usable, and the chunk owner agrees to the next one before it starts. The pull request needs a branch named `feat/2026-12-31-jellycube-host-adapter`, the approved spec and plan, and ADR 0052 accepted.

Existing code to follow: `membership` and `commerce` for a module, its routes and permission; `bulletin-timer.ts` for a timer over many communities; `form-origins.tsx` and `mobile-home.tsx` for the screens.

## Part 1: Assign the website

**Changed 2027-01-01:** the Community Hub team builds websites in Jellycube and assigns them. Creating one from the admin, and the template library in the ops console, were built and taken out again. Tasks 3 to 5 say what is left, and task 5b is the assigning.

### Task 1: Bring `main` into the branch

- A merge commit. `main` has migration 0079, so ours start at 0080. One conflict is known: the route list in `apps/api/src/index.test.ts`.
- **Test:** the API, access, contracts and admin suites, and `pnpm check:boundaries`, before anything new is written.

### Task 2: The table, the permissions and the module

- **Files:** new `modules/features/website` (schema, manifest, `domain/`, `public/`); migration 0080 with `app.websites`, the function that lists websites with work to do, and the wider permission check; the permission lists in `packages/contracts`, `packages/policy` and `modules/core/access`; `drizzle.schema.ts`, `pnpm-workspace.yaml`, `turbo.json`.
- **Test first:** RLS and `FORCE ROW LEVEL SECURITY`; one row per community; another community's row can't be read; who holds `website.manage` and `website.edit`; the database's permission list matches the code's.

### Task 3: The calls to Jellycube

- **Files:** `adapters/website-jellycube/src/sites.ts` and its test. It reads a website.
- **Test first:** a website that is gone, and an answer that must never be taken for "gone"; no message, key or address in what is logged; the community in each call is the one asked for.

### Task 4: Read and follow

- **Files:** `modules/features/website/infrastructure/`, `apps/api/src/website-admin-routes.ts`, `website-timer.ts`, `env.ts`, `index.ts`, the route list, `apps/api/Dockerfile`, `tooling/local-stack` (it passes the Jellycube settings on when a developer has set them).
- The timer asks Jellycube about each website every 15 minutes. A screen only shows what is known.
- **Test first:** a publish; a website that is gone; Jellycube down; an answer that comes after the community has another website; no keys; without the permission, without the plan, from another community, and in a support session.

### Task 5: The Website & CMS screen

- **Files:** `apps/admin/src/website.tsx`, `website-api.ts`, `nav.tsx`, `routes.ts`, `shell.tsx`, the permission labels in the role editor.
- **Test first:** each state in the spec's table; the menu shows only with one of the permissions; nothing on it creates or removes a website.

### Task 5b: Assign and remove a website in the ops console

- **Files:** `packages/contracts/src/website.ts`; `@jellycube/server` 1.0.0-alpha.11 and the adapter's `sites.ts`; the module's `service.ts` and `websites.ts`; `apps/api/src/ops-website-routes.ts`; migration 0082 with the two operator events; `apps/ops/src/organisation-website.tsx`.
- **Test first:** an answer that got lost, for both changes; two operators at once, on one community and on one website; a page that is out of date; a community of another organisation; each role; a change that can't be recorded isn't made; nothing is sent before the confirmation; every refusal has words.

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
| Seeing the website needs the plan                    | Drop the entitlement                                           | A community without `website.jellycube` |
| One website per community, one community per website | Drop either unique key                                         | A second row of each kind               |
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
