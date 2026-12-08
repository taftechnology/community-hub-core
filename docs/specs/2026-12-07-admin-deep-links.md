# Spec: Admin deep links

Slug: admin-deep-links
Status: approved (2026-12-07, Abdus Salam)
Supersedes (in part): docs/specs/2026-10-07-admin-shell.md, two lines only: line 28 ("no CloudFront function … A missing object stays a 403 or 404. It is not rewritten to `index.html`") and the Distribution row at line 115 ("no custom error rewrite to `index.html`"). The rest of that spec stands. The 2026-10-07 file is not edited; this spec is the record.
Architecture refs: §8.5 (Surfaces, Tenant admin row), §23.3 (testing); D16; AGENTS.md §3 (short form), §6 (Cost, staging steps)
Form: short. The plan file is a pointer, and the tasks are below.
Branch: `fix/2026-12-07-admin-deep-links`

## Problem

Staff can't reload, bookmark or share any admin page except `/`. The admin distribution has no fallback to the app. A path with no matching S3 object, such as `/contacts`, `/sign-in` or `/settings/users`, answers S3's `AccessDenied` XML with status 403.

After sign-out, the admin loads `/sign-in` as a new page (`apps/admin/src/sign-out.ts:77`) and gets the same 403 page. Chrome's XML viewer then adds an inline style, which the admin CSP (`style-src 'self'`) blocks. That is the "CSP inline style ×2 on `/sign-in`" finding from the A1 staging run.

The 2026-10-07 admin-shell spec chose no function and no error rewrite for the first, single-route shell. The roadmap has carried the 403 as an open item since then (`docs/roadmap.md:384`).

## Why the short form

AGENTS.md §3 allows the short form only if the chunk touches none of its list. Against each item:

- **Payments or money:** no. `?billing=` return URLs are unchanged and still land on `/`.
- **Children's data:** no.
- **Authentication (sign-in, sessions, second factor):** the chunk changes which static file CloudFront returns for the URL `/sign-in`, from S3's 403 XML to the same `index.html` that `/` returns today. It changes no sign-in, session, token or second-factor code, no route guard, no auth API and no cookie or header. The sign-in screen that loads is the one the app already shows at `/sign-in` after in-app navigation. The independent check pressed on this clause, and the chunk owner decided on 2026-12-07 that the chunk qualifies.
- **Encryption, residency, tenancy:** no. The function runs at CloudFront edges, as the distribution already does, and it sees only the request path. The admin holds no personal data (architecture §8.5), and the path carries none (§1 rule 5).
- **A new personal-data column, a migration, a public website collection, an outbound provider call:** no.
- **A resource billed by the hour or the month:** no. CloudFront Functions bill per invocation (see Cost).

## Scope

In:

- A CloudFront Function on the admin distribution's default behaviour, at `viewer-request`. It rewrites a page path to `/index.html`.
- The local rehearsal's static server takes the same rule, so the rehearsal mirrors staging.
- The proof harness drops its workarounds for the 403: the `SIGN_OUT_403` allow-list, the root-only rule in `openAdminRoot`, and the `signOut` detour through `/`.
- The runbook's apply note, the architecture row and the roadmap.

Out:

- Sending signed-out visitors to `/sign-in` from a deep page (Laravel's guest redirect). Today the admin has no route guard: a signed-out visitor at `/`, or one who navigates in the app to `/contacts`, sees the shell with its "Sign in" link and each screen's own refused-data state. This chunk keeps that behaviour and extends it to a reloaded deep link. The guard is a separate lane A chunk, by owner decision on 2026-12-07 (task 3 adds its row).
- Pointing Stripe and invitation return URLs at deep pages. They stay at the admin root.
- `custom_error_response`: rejected, because it would also answer HTML for a missing script or stylesheet.
- The ops console, which the regional service serves, not this distribution.
- Production. The admin distribution exists only in staging (`image_publish_count`).

## Behaviour

The function reads `event.request.uri` as CloudFront passes it (not decoded) and applies these rules in order:

1. `/` is passed through unchanged. `default_root_object` serves it, as today.
2. Any URI starting with `/assets/` is passed through unchanged. A missing build file never answers HTML.
3. Take the last segment, after the final `/`. If it contains `.`, or `%2e` in any letter case, the URI is passed through unchanged. Files such as `/favicon.svg`, `/index.html` and `/file%2Ejs` reach S3 as they are, and a missing one still answers 403.
4. Otherwise the URI becomes `/index.html`. That covers `/contacts`, `/contacts/` (empty last segment), `/settings/users`, `/sign-in` and `/groups/:id`.

- The query string is never changed. The admin reads `?billing=` on any route (`billing-status.tsx:48-56`).
- The response is `index.html` with status 200 and the distribution's existing response-headers policy (CSP, HSTS and the rest). The function adds no header and no body.
- **After sign-out:** the admin's own sign-in screen loads at `/sign-in`, with no XML page and no CSP violation.
- **Signed-out deep link:** as described under Out. It is the same as `/` today, with no new error state.
- **Invitation links** keep working at `/#invite=…`. `main.tsx:15-22` reads the fragment and keeps the path.

## Data

None. No table, column or stored value changes.

## Rules touched

- **CSP:** unchanged. The function changes only the request URI.
- **Cost:** CloudFront Functions bill USD 0.10 per million invocations. Staging traffic is a few thousand requests a month, well under one cent. Nothing is billed by the hour or the month.
- **Staging parking:** the admin module is gated on environment and GitHub ids only (`infra/regions/au/main.tf:13-15`, `481-483`), not on `enable_database` or `desired_count`. The apply leaves staging parked, and no unpark is needed.

## Contracts

- **Terraform** (`infra/modules/aws-admin-static`):
  - Adds `aws_cloudfront_function.admin_spa`, with `name = "${var.name}-admin-spa"`, `runtime = "cloudfront-js-2.0"`, `publish = true` and `code = file("${path.module}/spa-rewrite.js")`.
  - Adds one `function_association` (`event_type = "viewer-request"`) on the default cache behaviour.
  - There is still no `custom_error_response`, no Lambda@Edge, no WAF and no logging.
- **No API route, event, port, manifest key or website collection changes.**

## Risks

- **A missing file answering HTML.** Rules 2 and 3 prevent it. The handler test pins `/assets/…`, dotted names and `%2e`.
- **A page path with a dot.** It would not be rewritten, and would answer 403 as today. The handler test walks every path in the exported `router.routes`, so a future route with a dot fails the test.
- **The apply.** Staging only, with 1 to add and 1 to change in place. It is run by the project owner, or by their assistant in the owner's terminal with each command approved (AGENTS.md §6). The applied SHA is on origin first (AGENTS.md §5).

## Laravel parity

The Laravel Community Hub serves every page from the server, so its deep links already work. This chunk brings the admin up to that: kept.

Laravel also redirects a guest who opens a protected page to its login page. The admin has never done this, at `/` or anywhere else. This chunk neither adds nor removes it. It is a parity gap, and the owner scheduled it as its own lane A chunk on 2026-12-07 (see Out).

## Out-of-band

- **Legal sign-off:** none.
- **New vendor:** none. CloudFront is already in use.
- **Architecture:** no decision at ADR level. The Tenant admin row in `architecture.md` §8.5 gains one clause.

## Tasks

Each task is one commit, test first. Task 2 starts only after `fix/2026-12-07-proof-harness-races` (PR 115) is merged. Both change `screens.ts` and the invitation helpers. Amended 2026-12-07: the branch was opened from `origin/main` for task 1, and `origin/main` was merged in (f3a98f0d) after PR 115 merged, before task 2 started.

1. **Infra: the rewrite function.**
   - Files:
     - `infra/modules/aws-admin-static/spa-rewrite.js`. A plain script with one `function handler(event)`, because `cloudfront-js-2.0` has no modules.
     - `infra/modules/aws-admin-static/main.tf`: the function and its association.
     - `infra/modules/aws-admin-static/tests/admin.tftest.hcl`: a `mock_resource "aws_cloudfront_function"` with an `arn` default, and the assertions below.
     - `apps/admin/src/spa-rewrite.test.ts`: reads `spa-rewrite.js` from disk, evaluates it with `new Function(source + "; return handler;")`, and calls `handler`. It sits in the admin app so it can walk the exported `router.routes` from `shell.tsx`.
     - `eslint.config.js`: one block for that file only. It sets `sourceType: "script"`, turns off `projectService` for it (the root block's `allowDefaultProject` covers only `packages/db/src/plaintext.ts`), and allows the unused `handler`. There is no disable comment, which `@community-hub/no-restricted-disable` would refuse anyway.
   - Test first:
     - `admin.tftest.hcl` replaces today's "zero function associations" assertion (line 113) with these: exactly one association; it is `viewer-request`; it points at the mocked function ARN; the function runs `cloudfront-js-2.0`; it is published; and its code equals `file("${path.module}/spa-rewrite.js")`. The test still asserts no `custom_error_response`, no Lambda association and the same response-headers policy.
     - The handler test rewrites `/contacts`, `/contacts/`, `/settings/users`, `/sign-in` and `/groups/abc` to `/index.html`, with the query string unchanged. It leaves `/`, `/index.html`, `/favicon.svg`, `/assets/shell-abc.js`, `/assets/` and `/file%2Ejs` as they are.
     - The handler test also walks every path in `router.routes`, joining each child to its parent and filling `:id` with a sample. Each one is rewritten.
   - Weakenings, each run once, the test seen failing, and the source restored:
     - Rewrite every path: the asset and dotted cases fail.
     - Drop the `/assets/` rule: the `/assets/` case fails.
     - Remove the association: the Terraform test fails.
     - Add a `custom_error_response`: the Terraform test fails.
     - Change the runtime to `cloudfront-js-1.0`: the Terraform test fails.
     - Remove `response_headers_policy_id`: the Terraform test fails.
   - **Probe, run on 2026-12-07** in a scratch copy of the module, with `override_during = plan` and the module's existing providers: 2 passed. Removing the association, adding a `custom_error_response`, changing the runtime and removing `response_headers_policy_id` each failed the test. The independent re-check found that the first draft handler rewrote `/assets/`. With rule 2 added, a node run of the draft handler gives exactly the results in the handler-test bullet above, `/file%2eJS` included.
2. **Harness and local parity.**
   - Files:
     - `tooling/proof/src/static-server.ts` and `static-server.test.ts`. Today the server answers `index.html` for any path that is not a file, missing assets included (`static-server.ts:62-66`). It takes the function's rules, so `/assets/missing.js` and `/missing.svg` answer 404.
     - `tooling/proof/src/screens.ts` and `screens.test.ts`. `openAdminRoot` becomes `openAdmin(page, adminUrl, path = "/", fragment = "")`: a path must start with `/` and have no `..`, query or fragment. The fragment check from PR 115 stays. The root-only test (`screens.test.ts:296-310`) is replaced by tests of the new rule.
     - `tooling/proof/journeys/lib/sign-out-403.ts` is deleted, with its uses in `journeys/auth-invite-passkey.ts` and `journeys/auth-backup.ts`.
     - `tooling/proof/journeys/lib/sign-in.ts` and `sign-in.test.ts`. `signOut` clicks Sign out, waits for `/sign-in` and then for the sign-in form, and returns. It no longer calls `openAdminRoot` or `openSignIn`, whose shell link does not exist on `/sign-in`. The comment at `sign-in.ts:115-119` is rewritten.
   - Test first:
     - The static server answers `index.html` for `/contacts` and 404 for `/assets/missing.js`.
     - `signOut` makes no second navigation and ends on the sign-in form.
     - On the local target, a journey step opens `/contacts` directly and checks it with axe and the console.
   - Weakening: let the static server answer `index.html` for a missing asset, and its test fails.
3. **Docs and roadmap.**
   - The runbook gets a short "Admin deep links apply" note: the expected plan (1 to add, 1 to change, 0 to destroy), then `curl -s -o /dev/null -w '%{http_code}'` on `/contacts` (expect 200) and `/assets/missing.js` (expect 403). The hostname is held in a shell variable and never written down.
   - `architecture.md` §8.5: the Tenant admin row's "Static files from S3 and CloudFront" gains "with a viewer-request rewrite of page paths to `index.html`".
   - The roadmap marks this chunk done, removes the open item at line 384, and updates the snapshot.
   - `docs/work-split.md` gains a lane A row, **Admin guest redirect** (owner decision 2026-12-07): a signed-out visitor who opens a protected admin page is sent to `/sign-in`, as Laravel does. Not started.
4. **Staging apply and check.** This is not a code commit. It runs after task 3 is pushed (the applied SHA is on origin) and before the pull request merges. The project owner, or their assistant in the owner's terminal with each command approved, runs:
   - `terraform plan`, expecting 1 to add, 1 to change and 0 to destroy, and nothing else.
   - The apply.
   - The two status checks from task 3.
   - A browser load of `/contacts` and `/sign-in` signed in, and of `/sign-in` after sign-out. Each is screenshotted at desktop width (1280) and mobile width (375), and the console is checked for CSP errors. Chrome is never resized; the built-in browser's viewport emulation is used.
   - The results go in the PR body.

**Rollback:** revert the merge and apply again. That removes the function and the association. The harness gets its 403 workarounds back with the revert.
