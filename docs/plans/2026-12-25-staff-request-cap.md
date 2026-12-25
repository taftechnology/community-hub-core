# Plan: Room for staff at the gateway

Spec: docs/specs/2026-12-25-staff-request-cap.md
Status: approved (2026-12-25, Abdus Salam)

Branch `feat/2026-12-25-staff-request-cap`, from `origin/main`. No migration.

## Task 1: `feat(ingress): give staff routes the read cap and sign-in its own`

- Files: `infra/modules/aws-ingress/main.tf`, `outputs.tf`, `tests/ingress.tftest.hcl`; `tooling/local-stack/src/proxy.ts`, `proxy.test.ts`. One commit, because the stand-in's test reads the Terraform.
- Tests first:
  - Terraform: 12 route keys. The eight staff keys are at 50 and 100. The four `POST` prefixes (`/api/`, `/v1/auth/`, `/v1/member/`, `/v1/public/`) are at 10 and 20. The output matches the stage. Ops is unchanged.
  - Stand-in: staff `POST`s pass 100 in a burst and the 101st gets 429. Sign-in passes 20 and the 21st gets 429, while a staff `POST` still passes. Its numbers and prefixes equal Terraform's.
- Must not break: every route key is a route on the tenant API with the same integration, so nothing changes in where a request goes.
- Checked in a scratch probe before approval is acted on: the Terraform asserts, with `override_during = plan`.

Settings to weaken once each, see the test fail, and restore:

| Setting                       | Change that must fail a test                      |
| ----------------------------- | ------------------------------------------------- |
| Sign-in keeps its own low cap | Remove `POST /v1/auth/{proxy+}` from the low list |
| The low cap stays 10 and 20   | Set it to 50 and 100                              |
| The staff cap is 50 and 100   | Set it back to 10 and 20                          |

## Task 2: `docs: record the gateway's new caps`

- Files: `architecture.md` (Rate limits row), `docs/adr/0009-personal-data-on-aws.md` (accepted risks, dated note), `docs/roadmap.md` and `docs/work-split.md` (row A20, done).

## Rollback

Revert the pull request and apply. The caps are settings on the stage, so nothing is lost.

## Checks

`pnpm gate`, then the independent check, and the second review because the chunk touches sign-in. The milestone proof `day-one-proof` covers it on staging.
