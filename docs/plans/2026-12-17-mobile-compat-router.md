# Plan: Mobile compatibility router and App Store review account (A10d2)

Spec: docs/specs/2026-12-17-mobile-compat-router.md
Status: approved (2026-12-18, Abdus Salam)
ADR: docs/adr/0041-community-hostnames.md (proposed)

Branch: `feat/2026-12-17-mobile-compat-router`, from `origin/main`. Sensitive (authentication; tenancy; children's data in the public reads): the full spec, the full plan and a second review.

Migration wave: one expand migration, `0053_review_accounts`. No backfill. No contract step.

Staging apply: the next staging apply (the milestone proof) shows the certificate as "create replacement, then destroy", plus two new domains, two mappings and two aliases. Nothing else is replaced. The runbook entry for that apply says so.

Rollback:

- Revert the merge.
- Drop `identity.review_accounts` using the migration's recovery note.
- Remove the two new custom domains and records with a Terraform apply of the reverted module. Production has `attach_public_dns = false`, so production has nothing to remove.

## Facts the tasks rely on

- **Ingress.**
  - In `infra/modules/aws-ingress/main.tf`, the custom domains, the mappings and the aliases come from `local.hostname_to_api_id`, built only when `attach_public_dns` is true.
  - The certificate's names are listed by hand (`main.tf` ~334–345).
  - The validation records are keyed by domain name. A wildcard and its apex share one validation record, so the wildcard is filtered out of the validation map (`if !startswith(option.domain_name, "*.")`). The existing keys stay, so staging's state moves nothing and needs no `moved` block.
  - Probe: the change and the asserts ran in a scratch copy (`terraform test`, `override_during = plan`), with a new run that mocks the shared validation options: 34 passed.
  - Must-fails seen: mapping the wildcard to the ops API failed an assert, and so did dropping the filter.
- **Hostname header.** API Gateway overwrites `x-community-hub-hostname` with `$context.domainName`. The gate reads that header (`apps/api/src/gate.ts`).
- **Slug lookup.** `findCommunityBySlug(sql, slug)` (tenancy, platform role) refuses a reserved or malformed slug through `isSlug` and returns `{id, organisationId, slug, region}`.
- **Target resolution.** `resolvePublicTarget` (`apps/api/src/public-submit-kit.ts`) does the entitlement, suspension and mode checks for a community id. The member handlers already call it (`member-routes.ts` ~248, 324, 409, 533), and so does the forms submit. The router only looks up the slug and passes the id on. It never calls `resolvePublicTarget` itself.
- **Gate and server limits.**
  - `assertRoutes` refuses `{` in patterns except checkout (`gate.ts` ~199–204), and `match()` compares exact paths (~310–320).
  - `server.ts` picks a POST body limit by exact pattern, and the default is 4,096 bytes. `FORMS_BODY_MAX_BYTES` is 65,536.
  - The gate's log `reason` union has five values (~117–122).
- **The member route wrapper.** `open()` (`member-routes.ts` ~181–192) checks the hostname, requires JSON (415) and gives 400 on a bad body. The router does not use it.
- **Forms submit.** In `forms-public-routes.ts`, Turnstile is checked inline (~222). The child branch, sealing, the no-confirmation rule and the contact save follow in the same closure (~265–340, ADR 0035). `splitUnder18` refuses an absent `under_18` (~98–105).
- **App answer keys.** The app sends `field_<id>`, and for a name question `field_<id>_first` and `_last` (`DynamicForm.tsx` ~138–158). Core's name answer is one `{first, last}` (`modules/features/forms/domain/answers.ts` ~113–116).
- **Member handlers.** A10d1's handlers live in `apps/api/src/member-routes.ts` as closures. Task 4 extracts their bodies so the router calls the same code with a community id from the host. The `/v1/member/*` routes keep their behaviour and their tests.
- **Public reads and projections.**
  - A10c's public reads are in `apps/api/src/mobile-home-public-routes.ts`.
  - Forms' public schema and submit are in `apps/api/src/forms-public-routes.ts`. `findActiveFormIn` and `projectPublicSchema` are exported from forms.
  - The engagement projections `toPublicEvents`, `toPublicBulletins`, `toPublicNotices` and `toPublicServiceTimes`, with their `PUBLIC_*_COLUMNS` allow-lists, are exported from `@community-hub/engagement`.

## Tasks

### Task 1: the review-account table

Files:

- `packages/db/drizzle/0053_review_accounts.sql`, with its meta snapshot and journal;
- `modules/core/identity/db/schema.ts`;
- `modules/core/identity/module.manifest.ts`, with the classes and the audit actions `identity.review_account.set`, `.disabled` and `.used`;
- `packages/db/test/review-accounts-migration.integration.test.ts`.

The table follows the spec's Data section:

- the primary key is `app_key`;
- checks: `octet_length(email_bidx) = 32`, `octet_length(code_hash) = 32`, and `app_key` matching the registry key pattern;
- the identity role gets SELECT, INSERT and UPDATE, and DELETE and TRUNCATE are revoked.

Test first. The migration test:

- shows the identity role can insert and update and cannot delete;
- shows the app and platform roles cannot read the table;
- checks a malformed row is refused.

Must-fail: grant DELETE, and see the test fail.

Rule kept: §1 rule 8. No clear address or code column.

### Task 2: community hostnames in the ingress module

Files:

- `infra/modules/aws-ingress/main.tf`;
- `infra/modules/aws-ingress/tests/ingress.tftest.hcl`.

Change, exactly as probed:

- add the locals `community_hosts = "*.${var.zone_name}"` and `directory_host = var.zone_name`;
- add both to `hostname_to_api_id` on the tenant API;
- add both to the certificate's `subject_alternative_names`;
- give the certificate `lifecycle { create_before_destroy = true }`. Adding names replaces it, and the custom domains must move to the new one before the old one is deleted, or ACM refuses the delete. Probed: 34 passed;
- keep the validation records keyed by domain name, and skip the wildcard (`if !startswith(option.domain_name, "*.")`), because it shares the apex's record;
- add `COMMUNITY_HOST_ZONE = var.zone_name` to the task environment.

Test first, extending the `staging_unset` and `staging_image_set` runs:

- six aliases and six domains;
- the wildcard and the apex map to `api-tenant`;
- the certificate names both;
- every domain is `REGIONAL`;
- every alias is an `A` alias to the regional domain name;
- a new run, `wildcard_shares_apex_validation`, mocks the certificate's validation options with a shared wildcard and apex record. It asserts two validation records, keyed by `au.api.<zone>` and `<zone>`.
- the environment list includes `COMMUNITY_HOST_ZONE`.

The `production_zone_only` run keeps zero certificates and zero aliases.

Must-fails, both already seen in the probe:

- map the wildcard to the ops API;
- drop the wildcard filter, which gives a duplicate key.

Rule kept: §1 rule 1. Regional endpoints and Route 53 only, with no CloudFront or Cloudflare resource. The existing "no CloudFront in front of the API" assert stays.

### Task 3: the community host class in the gate

Files:

- `apps/api/src/env.ts`, which validates `COMMUNITY_HOST_ZONE` as a hostname;
- `apps/api/src/gate.ts`:
  - a `compat?: true` route flag;
  - `isCommunityHost(host, zone)`: one label that is a valid unreserved slug, through tenancy's `isSlug`;
  - `isDirectoryHost`;
  - `assertRoutes` and `match()` accept single-segment `{name}` parameters on `compat` routes only;
  - the reason union gains `compat_route_on_other_hostname` and `other_route_on_community_hostname`;
- `apps/api/src/server.ts`: a `compat` route's POST body limit comes from the route itself (`bodyMaxBytes`). The form submit route sets `FORMS_BODY_MAX_BYTES`, and every other compat POST keeps 4,096;
- `apps/api/src/gate.test.ts`, `server.test.ts`, `env.test.ts` and `index.test.ts`, plus the production routes snapshot.

Rules:

- On a community host, only `compat` routes are served. Anything else is a bare 404, logged as `other_route_on_community_hostname`.
- On the directory host, only `GET /api/v1/communities` is served. Its `apiOnly` rule widens to "the API hostname or the directory host"; this is ADR 0041's amendment to ADR 0038 point 9.
- On the four regional hostnames, `compat` routes are refused.
- `assertRoutes` refuses a route that is both `compat` and `apiOnly`, and a parameter on any route that is not `compat`, except checkout's.

Test first:

- a table test over hosts × routes;
- `x.au.api.<zone>`, `au.api.<zone>`, `admin.<zone>`, a reserved slug and an uppercase slug are not community hosts.

Must-fails:

- let a `/v1` route through on a community host;
- let a `compat` route through on the API hostname;
- drop the reserved-word check;
- allow a parameter on a non-compat route;
- give the form submit route the 4,096 default, so a 5 KB answer fails.

### Task 4: the router for sign-in, register and delete

Files:

- `apps/api/src/member-routes.ts`, refactored to export `memberHandlers(deps)`. They take `{communityId}` plus typed input and return core results (status plus core error code). The `/v1/member/*` routes keep `open()` and wrap them unchanged. The handlers keep their own `resolvePublicTarget` call.
- `apps/api/src/compat/router.ts`. It covers:
  - slug resolution, with no target checks;
  - legacy body parsing: JSON, with no content-type demand, and none for delete;
  - the shared answers: `legacyError(status, message)`, the "not available" 404, and the 429 and 503 messages.
    The router never calls `open()`.
- `apps/api/src/compat/auth-routes.ts`, with send-otp, verify-otp, register and delete, at the `/api/...` and `/api/v1/...` paths.
- `apps/api/src/compat/auth-routes.integration.test.ts`.
- Wiring in `apps/api/src/index.ts`.

Test first, at the route level against a community host:

- every message and status in the spec's table;
- send-otp answers 200 for known and unknown addresses alike;
- a member token from community A gets 401 on community B's delete;
- an unentitled community and an unknown slug get the same 404 body;
- `/api/v1/...` matches `/api/...`;
- register:
  - drops `community_slug` and a phone over 30 characters before the call;
  - gives 422 for a name over 120 characters;
  - gives the legacy 422 body, not a 400 or 415, for a bad or non-JSON body;
- a locked-out verify gives the same 422 message as a wrong code.

The existing `member-routes` and `member-session-routes` suites stay green unchanged.

Must-fails:

- resolve the community from `community_slug` in the register body instead of the host;
- skip `resolvePublicTarget`;
- drop the token's community check.

### Task 5: the router for the home, screens, forms and community info

Files:

- `apps/api/src/compat/home-routes.ts`, with settings, custom-card and community/info;
- `apps/api/src/compat/form-routes.ts`, with the form schema by id-or-slug and submit;
- `apps/api/src/forms-public-routes.ts`, refactored. Steps 7 onward (~228–340) move into an exported `submitPublicForm(deps, {communityId, formSlug, origin, input, extraLimit?})`:
  - the target call (`resolvePublicTarget` with `module.forms`), so it owns the target check;
  - the limiter;
  - the version check, the answer validation, the child branch, sealing, the contact save and the mails.

  The web route keeps steps 1 to 6: the body, the configuration, the origin's syntax and Turnstile. It then calls `submitPublicForm` with its origin. The router calls it with `origin: undefined`, exactly as a web caller with no Origin header, plus its app limit. There is no second copy of the submit.

- `apps/api/src/compat/answer-keys.ts`, which maps app answer keys to core answers: plain fields, name `_first` and `_last`, checkbox arrays, repeater rows, and booleans. It is a pure function with a unit test for every core field type.
- tests beside each.

Mapping follows the spec's "Mapping the home" exactly. Field keys become `field_<key>` and come back the same way.

Submit:

- JSON `data` or a flat multipart body;
- a file part answers 422;
- `under_18` is passed as `false` explicitly, never read from the body;
- the target rule is `module.forms` in write mode, through `submitPublicForm`'s own `resolvePublicTarget` call;
- core's `409 form_changed` becomes the legacy 422 "This form has changed. Please open it again.";
- limits: the forms submission rule, plus `forms.app_submit` at 6 a minute, per address and community.

Test first:

- the full mapped shape for a home with every tile kind;
- a picture welcome and a text welcome;
- an unknown card;
- a form loaded by slug and by id;
- a submission saved and visible in Enquiries;
- a changed form refused with 422;
- the app limit returning 429;
- a file part refused;
- a name question sent as `_first` and `_last`, and a checkbox and a repeater, all saved correctly;
- an app submission with a date of birth under 18 is a child submission: sealed, no contact made, no confirmation mail, Community Admin only;
- the web submit's existing suites pass unchanged after the extraction.

Must-fails:

- set `under_18` from the body;
- skip the child branch for the app path; the date-of-birth test then fails;
- drop the app limit;
- show an unpublished form.

### Task 6: the public reads

Files:

- `modules/features/engagement/infrastructure/public-reads.ts`, exported: `listPublishedEventsIn`, `listPublishedBulletinsIn`, `listCurrentNoticesIn` and `readPublishedServiceTimesIn`. Each selects only its `PUBLIC_*_COLUMNS` and passes them through the existing `toPublic*` projections. If C2 has merged equivalent readers by then, use those instead and drop this file.
- `apps/api/src/compat/content-routes.ts`, with events, bulletins, notices, mass-timings, articles (empty) and notifications (empty).
- Tests: `public-reads.integration.test.ts` and `content-routes.integration.test.ts`.

The orders and limits copy Laravel's `MobileAppController` (`apiEvents`, `apiBulletins` and `apiNotices`, lines ~340 to 540): upcoming events by start date, the 20 latest published bulletins, and current notices with pinned ones first.

Test first:

- one test per read for the field mapping, the order and the limit;
- draft, unpublished, archived and other-community rows never appear;
- one must-fail fixture per read: the community holds a minor's contact, a guardian link and the minor's RSVP to a published event. The read's output carries only the projection's public keys, and none of the minor's values appear in it.
- `Cache-Control: public, max-age=60`, and the `mobile_home.read` limit.

Must-fails:

- add a non-public column to one select;
- drop the published filter.

### Task 7: the App Store review account

Files:

- `modules/core/identity/infrastructure/review-account.ts`, exported: `setReviewAccount`, `disableReviewAccount` and `isReviewAddress(sql, kms, keyArn, {appKey, communityId, email})`, which returns the code hash or null. It also has a variant of `startMemberSignIn` that stores the fixed hash and returns `send: null`. The tries, hourly codes and lockout are unchanged.
- `apps/api/src/member-routes.ts`: the deferred start step checks the review address first. For a match on the demo community, it makes sure the "App Reviewer" contact exists through `createPerson` with source `mobile_app`, stores the fixed hash and sends nothing. It writes `identity.review_account.used` with ids only.
- `apps/api/src/review-account.ts`, a one-off modelled on `member-close.ts`:
  - it reads `REVIEW_APP_KEY`, `REVIEW_COMMUNITY_ID`, `REVIEW_COMMUNITY_SLUG`, `REVIEW_EMAIL`, `REVIEW_CODE` and `REVIEW_ACTION` (set or disable);
  - it refuses unless the id and the slug name the same community, so a mistyped id cannot point the account at a real parish;
  - it prints only `set`, `disabled`, `env`, `refused` or the one-off failure words;
  - it refuses a code that is not 6 digits, and a community that is not a valid id.
- `apps/api/src/member-routes.ts` delete: no confirmation mail when the address is the review address of that community.
- The router passes the fixed app key `parish-hub-au` to the review check.
- `docs/runbooks/app-review-account.md`, which names the demo community and how to make it.
- Tests: `review-account.integration.test.ts` (identity), `review-account.test.ts` (one-off), and additions to the compat auth tests.

Test first:

- the review address gets the fixed code with no mail sent;
- a deleted review contact comes back;
- the same address on another community gets the normal flow;
- a disabled row means the normal flow;
- wrong fixed codes count toward the lockout;
- no clear value is stored or logged;
- the answer is the same as for any address;
- the one-off refuses an id and slug that do not match;
- deleting the review account sends no mail.

Must-fails:

- send the email for the review address;
- match the review address on any community;
- store the clear code.

### Task 8: architecture and ADRs

Files: `architecture.md`, `docs/adr/0041-community-hostnames.md` (to accepted at approval), and `docs/adr/0038-app-registry.md`. Point 9 gets an "Amended by ADR 0041" line, because the directory path is also served on the directory host.

In `architecture.md`:

- §13.6: community hosts, the router, and the paths it serves;
- §11.1: the review account row;
- line 80 and line 923: the review account is a hash-only row in core, set by a one-off;
- §7.1 (ingress): the wildcard and the apex.

Prettier only.

### Task 9: catalogue

Files: `docs/roadmap.md` (A10d2 done, snapshot) and `docs/work-split.md` (A10d2 done). Both also gain a new lane A row (Abdus), "Giving from the app" (`campaigns` and `donation` through the router). The cutover waits for it, with A10d3 and A3.

This is the last commit.

## Security settings and their must-fails

| Setting                                            | Test that pins it       | Source change that makes it fail                   |
| -------------------------------------------------- | ----------------------- | -------------------------------------------------- |
| Community hosts serve only `compat` routes         | gate host × route table | the gate lets a `/v1` route through                |
| Regional hosts refuse `compat` routes              | same                    | the gate lets a `compat` route through             |
| Reserved slugs are not hosts                       | gate test               | the `isSlug` check is dropped                      |
| Community from the host only                       | compat auth test        | register uses `community_slug`                     |
| Entitlement and suspension                         | compat auth test        | `resolvePublicTarget` is skipped                   |
| Token bound to its community                       | compat auth test        | the community check is dropped                     |
| Forms app limit                                    | compat form test        | the limit is removed                               |
| App child submissions sealed (ADR 0035)            | compat form test        | the child branch is skipped on the app path        |
| Form body limit on community hosts                 | server test             | the route falls back to 4,096                      |
| `under_18` fixed false                             | compat form test        | it is read from the body                           |
| Public columns only                                | public-reads test       | a non-public column is added                       |
| Published only                                     | public-reads test       | the published filter is dropped                    |
| Review address on the demo community only, no mail | review tests            | the community match is dropped; the mail is sent   |
| No clear review values                             | review tests            | the clear code is stored                           |
| Review account bound to the named community        | one-off test            | the id and slug check is dropped                   |
| Regional, Route 53 only                            | Terraform asserts       | the wildcard is mapped to ops or made non-regional |

The implementer runs each change once, sees the test fail, restores the source and reports it. The weakened tree is never committed.

## Staging

Covered by the next milestone proof. It will:

- unpark;
- check that `$context.domainName` carries `{slug}.communityhub-staging.net`;
- sign in on a community host;
- load the home and the reads;
- re-park.
