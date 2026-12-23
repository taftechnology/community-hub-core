# Plan: Settings the public and app routes need

Spec: docs/specs/2026-12-23-public-route-settings.md
Status: approved (2026-12-23, Abdus Salam)

Seven tasks, one commit each, each with its test first. There is no migration and no new dependency. Nothing is applied.

Every Terraform assertion below was run in a scratch copy on 2026-12-23, offline: db-secrets 2 passed, kms-envelope 6, ingress 44, region 16. The scratch copy isn't committed.

## Task 1: the form switches

- **Files:** `infra/modules/aws-ingress/{main,variables}.tf`, `infra/regions/au/{main,variables}.tf`, `infra/regions/au/env/staging.tfvars`, and both test files.
- `form_uploads_enabled` and `form_mail_enabled`, built as `support_requests_enabled` is: default false, true in `staging.tfvars`, not named in `prod.tfvars`. The uploads half is already written and tested as commit `2cc42913`, which is on a local branch only. It is cherry-picked to the chunk's branch once the plan is approved.
- **Tests:** each value into the task, each default, staging on, production's file doesn't mention them, and a production task carries `"false"`. The exact environment lists and the production count go up by two (27 to 29).

## Task 2: the two secrets and who reads them

- **Files:** `infra/modules/aws-db-secrets/{main,outputs}.tf`, `infra/modules/aws-kms-envelope/{main,variables}.tf`, `infra/modules/aws-ingress/{main,variables}.tf`, `infra/regions/au/{main,variables}.tf`, both var files, and the four test files.
- Secrets `<name>-rate-limit`, with an ephemeral 64-character `random_password` and a write-only version, and `<name>-turnstile`, with no version. Both ARN patterns join the KMS key policy's list. The rate-limit output has `depends_on` its version, so no task can start before the key exists.
- The envelope takes `public_route_secret_arns` and adds one statement, `ReadPublicRouteSecrets`, to the execution role's `execution-secrets` policy only.
- The ingress module takes `rate_limit_secret_arn` and adds `PUBLIC_RATE_LIMIT_KEY` to the container's `secrets`.
- The region passes the rate-limit ARN always, and the Turnstile ARN only when `enable_turnstile` is true. `turnstile_secret_arn` leaves the region and both var files. Staging sets `enable_turnstile = true` and Cloudflare's test site key, read from Cloudflare's testing page. Production sets `enable_turnstile = false` and names no site key.
- **Tests:** names, key and region; the rate-limit version is write-only; no version for Turnstile; the exact KMS list; the exact two ARNs on the execution role and neither on the task role; both names in `secrets` and neither in `environment`; the staging file's site key starts with `1x`, Cloudflare's always-pass form, and production's file has none. The region's four runs need `override_resource` blocks for the two new secrets, as the giving secret has. Compare lists of ARNs with `toset(...)` on both sides: a decoded policy gives a tuple, which never equals a list.
- **Must not break:** rule 8, and the task's start while the switch is off.

## Task 3: the gateway

- **Files:** `infra/modules/aws-ingress/{main,outputs}.tf` and its test file.
- `allow_origins = ["https://*"]`. Credentials, methods and headers don't change, and the ops API keeps no CORS block.
- `tenant_public_route_keys`: `POST /api/{proxy+}`, `POST /v1/member/{proxy+}` and `POST /v1/public/{proxy+}`, with the write rate and burst. The routes, the stage settings and the output use both lists.
- **Tests:** the exact CORS block; eleven throttled routes, the three new ones by name. The pin that `ADMIN_ORIGIN` equals the gateway's one allowed origin becomes a pin on the admin address itself.

## Task 4: the service's origin check

- **Files:** `apps/api/src/gate.ts`, `apps/api/src/index.ts` (it passes the admin address in), `gate.test.ts`, `auth-flow.integration.test.ts`, and the integration suites that send the local admin origin.
- One rule in the gate, after the host rules and before the handler, for every method but `GET`, `HEAD` and `OPTIONS`. No `Origin` passes. On the API, auth and webhooks hostnames it must equal `ADMIN_ORIGIN`, unless the matched route's pattern starts with `/v1/public/`; with `ADMIN_ORIGIN` unset, every `Origin` is refused. On a community or directory host, `Origin` must be exactly `https://` and the request's own hostname. The ops host keeps its own check. An empty `Origin` is refused like any other wrong one. A refusal is an empty 403, and its log line has a new fixed reason (`GateLogFields`) and never the origin.
- **Tests:** over every production write route on every host it is served from, another site's origin gets 403 and the handler isn't called, except on `/v1/public/`. The allowed origin and no origin reach the handler. `null`, another port on the admin address, a longer hostname, `http://` for the admin address, and another parish's address are refused. `POST /api/mobile/auth/send-otp` and `POST /v1/auth/email-otp/start` are named cases.
- **Existing tests that change:** `auth-flow.integration.test.ts` expects 401 for a cross-site call and now gets 403. About eight integration suites send `http://127.0.0.1:<port>` as the admin app's origin. `ADMIN_ORIGIN` accepts only `https://` with no port, so they send the test admin address from `testing.ts` instead, and pass it to the gate. `gate.test.ts`, `server.test.ts` and the harnesses in `testing.ts` pass the gate's new option. If any other expectation has to change, the implementer stops and reports it.
- **Must not break:** admin sign-in, the app, the give page's post, and both webhooks.

## Task 5: the giving checkout checks the website

- **Files:** `apps/api/src/giving-checkout-routes.ts`, the checkout function it calls, `apps/api/src/index.ts` for the wiring, and `giving-checkout-routes.integration.test.ts`.
- `POST /v1/public/giving/checkouts` reads `Origin` with `readOrigin` and checks it with `isAllowedOriginIn` in the community's own scope, as the form and RSVP routes do, and it treats a missing `Origin` as they do. A refusal is the route's own 404 for an unknown community, before anything is written or Stripe is called. The app's give page keeps its own path and is not checked twice.
- **Tests:** a listed website gets its checkout; another site, another parish's website and a malformed origin get the 404, with no donation row and no provider call; the app's checkout still works.

## Task 6: the local gateway stand-in

- **Files:** `tooling/local-stack/src/proxy.ts` and `proxy.test.ts`.
- It answers as the new gateway does: any `https://` origin gets the CORS headers, an `http://` one gets none, and CORS headers from the service are dropped, as the gateway drops them.
- **Tests:** the admin origin, a parish origin, an `http://` origin, and a service answer that carries its own CORS header.

## Task 7: documents (last commit)

- **Files:** `docs/runbooks/turnstile-setup.md`, `docs/runbooks/apply-staging-au.md`, `architecture.md`, `docs/roadmap.md`, `docs/work-split.md`.
- The Turnstile runbook: `enable_turnstile` replaces the ARN step; how to put the value in with `read -rs` and `file:///dev/stdin`; how to check that a value exists without printing it; the value goes in before the switch is on and a task runs.
- The staging runbook, before the next unpark: this chunk's apply, which also brings the bucket CORS rule, then the Turnstile value, then the task. Lines 1215, 1474 and 4274 there describe one allowed origin, and each is corrected. Proof 4 says another origin gets no allow-origin header. It becomes: another `https://` origin passes the preflight and gets 403 from a staff route.
- `architecture.md`: who may call the tenant API from a browser and what the service refuses, the public caps (its rate-limits row, and the public-writes row that calls them a project-owner item), and the two secrets.
- The roadmap row A19 done, with the snapshot, and the lanes table.

## Pins

Each is broken once in the source, seen to fail its test, and restored. The first six were already run this way in the scratch copy.

| #   | Setting                                                                 | Break                                                                        | Test that fails                              |
| --- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------- |
| 1   | CORS never allows credentials                                           | `allow_credentials = true`                                                   | ingress `staging_unset`                      |
| 2   | CORS allows `https://` origins only                                     | `["*"]`                                                                      | ingress `staging_unset`                      |
| 3   | Public writes have their own cap                                        | drop `POST /v1/member/{proxy+}`                                              | ingress `staging_unset`                      |
| 4   | Each secret goes to its own name                                        | the Turnstile ARN on `PUBLIC_RATE_LIMIT_KEY`                                 | ingress `public_route_settings_into_task`    |
| 5   | The execution role reads two named secrets                              | `Resource = ["*"]`                                                           | envelope `happy`                             |
| 6   | The KMS key policy names each secret                                    | `<name>-*`                                                                   | db-secrets `happy`                           |
| 7   | The rate-limit key is never in the state                                | `secret_string` in place of the write-only one                               | db-secrets `happy`                           |
| 8   | Production gets no Turnstile, form mail or uploads by default           | each default true, and each named in `prod.tfvars`                           | region `staging_happy` and `prod_image_set`  |
| 9   | A browser on another site can't reach a staff, sign-in or webhook route | remove the rule; widen its exception to `/v1/`; drop its community-host half | `gate.test.ts`, the route walk               |
| 10  | Only the parish's own websites can start its checkout                   | remove the website check from the checkout                                   | `giving-checkout-routes.integration.test.ts` |

## Cost and staging

Two secrets an environment, USD 0.80 a month each environment (spec, Cost). The chunk doesn't unpark staging and applies nothing. The next milestone proof covers it, with A10d3a–e and A10d4.

## Rollback

Revert the pull request and apply: the routes answer 503 again, as they do now. Secrets Manager keeps a deleted secret for its recovery window, so applying the chunk again inside that window needs the two secrets restored first.
