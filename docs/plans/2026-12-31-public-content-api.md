# Plan: Parish content for websites

Spec: docs/specs/2026-12-30-public-content-api.md
Slug: public-content-api
Status: draft

**Sensitive: tenancy.** No migration, Terraform, new permission or new entitlement. One new dependency, `@jellycube/server` at exactly `1.0.0-alpha.10`. Nothing changes in the admin or the app, and all three routes answer 404 until an environment has Jellycube's keys.

This plan was written after tasks 1 to 3 were built on the branch `jellycube-integration`, so for them it records what is there. They still need the independent review that a sensitive chunk gets. The pull request needs a branch named `feat/2026-12-30-public-content-api`, this plan and its spec approved, and ADR 0052 accepted.

## Tasks

Each is one commit.

### Task 1: Turn core's items into website items (`3ab3ad1f`)

- **Files:** the new package `adapters/website-jellycube` (`collections.ts`, `items.ts`, `slug.ts`, `text.ts` and their tests), `pnpm-workspace.yaml`, `pnpm-lock.yaml`.
- **Test first:** each collection's fields from a full and an almost empty item; text that looks like Markdown or HTML stays as typed; a text over the limit is shortened and reported; an item that breaks its contract is left out.
- **Must not break:** only this package imports the SDK, and it is given projection output only.

### Task 2: Read one community's public content (`16ca22ac`)

- **Files:** `apps/api/src/website-content.ts`, `apps/api/src/due-event-pictures.ts`, `apps/api/src/compat/content-routes.ts`, `modules/features/engagement/infrastructure/public-reads.ts`, `modules/features/engagement/public/index.ts`, `apps/api/src/website-content.integration.test.ts`.
- **Test first,** on a real database: two communities; what is hidden and what is shown, in a list and one by one; paging while content changes; each step failing in turn; no child, person, author, count or private file key; the time of a read with thousands of old rows.
- **Must not break:** the app's own reads, which now share the step that copies a new event's pictures.

### Task 3: The signed routes (`f7ead25b`)

- **Files:** `adapters/website-jellycube/src/handler.ts` and `testing.ts`; `apps/api/src/website-routes.ts`, `gate.ts`, `env.ts`, `index.ts`; `packages/observability/src/logger.ts`; their tests; the production route list.
- **Test first:** a missing, wrong, old, early or repeated signature is refused before any database read; the signed community is the only one read; a failure is an error; no keys means 404; half the keys stop the start; no other path, method or hostname is served; the log holds no message, community or title.
- **Must not break:** every other route's place in the gate.

### Task 4: Documents

- **Files:** this plan, `docs/roadmap.md`, `docs/work-split.md`. The rows say **in progress** until the pull request is ready, and its last commit marks them **done** and updates the snapshot.

## Settings and the change that must fail each test

| Setting                                             | Weakened source                                                  | Test that must fail                                        |
| --------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------- |
| The community comes from the signature only         | Take it from the address when it is there (`handler.ts`)         | Reads with the signed community, whatever the address says |
| The signed community reaches the read               | Pass a fixed community (`handler.ts`)                            | The same                                                   |
| The API hostname only                               | Drop the `apiOnly` condition (`gate.ts`)                         | The gate refuses the paths on the other hostnames          |
| No keys, no routes                                  | Answer 200 in place of 404 (`website-routes.ts`)                 | 404 on all three, signed or not                            |
| A malformed key stops the start                     | Skip the check of the secret's shape (`env.ts`)                  | The start refuses it                                       |
| A failed read is an error                           | Turn it into an empty page (`handler.ts`)                        | Answers an error when a read fails                         |
| An unknown or suspended community is an error       | Answer "nothing" (`website-content.ts`, each in turn)            | An error for an unknown or suspended community             |
| A failed plan check is an error                     | Read it as "no" (`website-content.ts`)                           | An error, never an empty list, whichever step fails        |
| The plan must hold `website.jellycube`              | Ask for `module.engagement` only (`website-content.ts`)          | Sends nothing when the plan lacks the website              |
| No column that isn't public                         | Select the author's id as a bulletin's title (`public-reads.ts`) | Never sends a child, a person, an author                   |
| No unapproved notice                                | Drop the condition in the query **and** in the projection        | Sends only what is public now                              |
| Nothing is skipped or repeated when content changes | Page by number (`public-reads.ts`)                               | Reads every item once, page by page                        |
| The log holds no message                            | Log the error's message as its class (`handler.ts`)              | Reports its class and code without its message             |
| Text can't become a link, a heading or code         | Stop escaping typed HTML (`text.ts`)                             | Text stays as typed                                        |

Each change was made once, seen to fail, and put back. None was committed.

Three settings have more than one guard, so dropping one alone changes nothing:

- **An unapproved notice:** the query and the projection both refuse it.
- **A draft event:** the query, the projection, and the database's own check `events_publish_at`, which refuses a draft with a publish time.
- **Tenancy:** each query names the community, and RLS holds the transaction to it.

## Checks

- `pnpm gate`, and the API's integration suite: website content, the app's compatibility routes, mobile home, app directory and public events.
- **With Jellycube itself.** Jellycube's own reader read two synthetic communities from these routes over HTTP, on a real test database, before this plan was sent for approval. That run needs Jellycube's code, so it is not part of this repository. What it showed:
  - The four collections were found, and 633 items of the first community (131 notices, 500 bulletins, one event, one Mass times) arrived with every field and text as sent. Jellycube refused none.
  - Neither community had anything of the other's. No draft, past, pending or expired item arrived.
  - Reading again with no change wrote nothing. One changed event and one withdrawn notice were each updated alone.
  - With the database down, the community suspended, or a wrong key, Jellycube kept its last copy, and read well again after.
  - Without the website plan the items went, and they came back with it.

## Rollback

Take the four `JELLYCUBE_` settings out of the environment and restart: the routes answer 404 again. Or revert the pull request. There is no data to undo. A website already reading would keep its last copy, but no real website reads these routes before the freshness chunk (C6).
