# Plan: Room for staff at the gateway

Spec: docs/specs/2026-12-25-staff-request-cap.md
Status: approved (2026-12-25, Abdus Salam)

Branch `feat/2026-12-25-staff-request-cap`, from `origin/main`. No migration.

## Task 1: `feat(ingress): give staff routes the read cap and sign-in its own`

- Files: `infra/modules/aws-ingress/main.tf`, `outputs.tf`, `tests/ingress.tftest.hcl`.
- Test first: 14 route keys. The eight staff keys are at 50 and 100. The six low keys are at 10 and 20: `POST` and `DELETE` on `/api/`, and `POST` on `/v1/auth/email-otp/`, `/v1/auth/passkey/authenticate/`, `/v1/member/` and `/v1/public/` (two narrowed or added after the reviews). The output matches the stage. Ops is unchanged.
- Corrected while building: the plan also named the rehearsal's gateway stand-in, whose caps are only on `feat/2026-12-24-day-one-proof`. That branch takes this one in and changes the stand-in there.
- Must not break: every route key is a route on the tenant API with the same integration, so nothing changes in where a request goes.
- Checked in a scratch probe before approval is acted on: the Terraform asserts, with `override_during = plan`.

Settings to weaken once each, see the test fail, and restore:

| Setting                            | Change that must fail a test                                |
| ---------------------------------- | ----------------------------------------------------------- |
| Sign-in keeps its own low cap      | Remove `POST /v1/auth/email-otp/{proxy+}` from the low list |
| The low cap stays 10 and 20        | Set it to 50 and 100                                        |
| The staff cap is 50 and 100        | Set it back to 10 and 20                                    |
| Only plain addresses reach a route | Remove the check in `server.ts`                             |

## Task 2: `fix(api): refuse an address that is not written plainly`

- Added while building (a security point inside the chunk, AGENTS.md §12).
- Files: `apps/api/src/server.ts`, `server.test.ts`.
- Test first, over a real socket because clients tidy addresses themselves: `..`, `.`, their `%2e` forms and a backslash that lead to a route get the 404 of an unknown route, and the route's handler isn't called. The plain path, with and without a query, still works.
- Must not break: the health check, webhooks, the app's `/api/` routes with an id, and body limits.

## Task 3: `docs: record the gateway's new caps`

- Files: `architecture.md` (Rate limits row), `docs/adr/0009-personal-data-on-aws.md` (accepted risks, dated note), `docs/roadmap.md` and `docs/work-split.md` (row A20, done).

## Rollback

Revert the pull request and apply. The caps are settings on the stage, so nothing is lost.

## Checks

`pnpm gate`, then the independent check, and the second review because the chunk touches sign-in. The milestone proof `day-one-proof` covers it on staging.
