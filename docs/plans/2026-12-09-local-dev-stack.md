# Plan: Local dev stack and missing lookup keys

Spec: docs/specs/2026-12-09-local-dev-stack.md
Status: approved (2026-12-09, Abdus Salam)
Branch: `feat/2026-12-09-local-dev-stack`
Migration wave: none.
Rollback: revert the merge commit. No data, migration or infrastructure to undo.
Reviews: independent check on a model other than the implementer's and the reviewer's; second review (sensitive: payments, authentication) started when the pull request opens (AGENTS.md §2).

Each task is one commit, test first. Implementers: Sonnet sub-agents, one per task. Reviewer: the session (Opus), diff only. Local gate before each report: `pnpm gate`. Tests that need Docker run in CI if the local Postgres port is held.

## Task 0: the approved spec and plan

Files: `docs/specs/2026-12-09-local-dev-stack.md`, `docs/plans/2026-12-09-local-dev-stack.md`, both with `Status: approved (…)` as a plain line.

- The first commit on the branch, so traceability and the later tasks point at approved documents.

## Task 1: a missing lookup key is a per-plan answer (billing, contracts, API)

Files:

- `modules/core/billing/infrastructure/price-operations.ts` and its integration test;
- `modules/core/billing/public/index.ts` (types only);
- `packages/contracts/src/ops.ts`;
- `apps/api/src/ops-billing-routes.ts`, `apps/api/src/ops-billing-routes.test.ts`, and the routes' integration test if it covers tag.

One task, because the new error code changes the exhaustive `OPERATION_STATUS` record and the contract enum together, and `pnpm gate` typechecks.

- **Test first, integration** (`price-operations.integration.test.ts`). Starter is keyed. Growth is set up two ways in turn: its row present with `stripe_lookup_key` null, then no row at all.
  - `tagCurrentPrices` returns `starter: tagged`, `growth: no_lookup_key`, `setup_fee: tagged`. The fake Stripe records no call for Growth.
  - `createPrice` for Growth returns `{ ok: false, error: "no_lookup_key" }`, writes no history row and makes no Stripe call.
  - `changePrice` for Growth: with no history it returns `not_tagged`, as today. With a history row seeded first, and the key then cleared, it returns `no_lookup_key` with no Stripe call.
  - `previewSync` returns Growth's row with `lookupKey: null`, `stripe: null`, `differs: false`. The other rows are unchanged.
  - `recordSync` for Growth returns `no_lookup_key`.
- **Test first, routes** (`ops-billing-routes.test.ts`):
  - Tag answers 200 with the per-plan status.
  - Create, change and record answer 409 `no_lookup_key`.
  - The sync preview's null row parses against the contract.
  - A thrown non-`Refused` error still answers 503 `unavailable`.
  - A bad passkey assertion on a keyless plan answers as today, before any operation runs.
- **Change:**
  - `lookupKeyFor` returns `string | null`.
  - Tag returns `no_lookup_key` for null.
  - `writePrice` and `recordSync` throw `Refused("no_lookup_key")`. The check order is the one the spec gives.
  - `previewSync` builds the null row.
  - Add `no_lookup_key` to `TagStatus`, `PriceOperationErrorCode`, `OPS_TAG_STATUSES` and the ops billing error enum.
  - Map it to 409 in `OPERATION_STATUS`.
  - Make the sync row's `lookupKey` nullable in the contract.
- **Must not break:** every existing tag, create, change and sync test passes unchanged.

## Task 2: the ops console says what is wrong

Files: `apps/ops/src/messages.ts`, `apps/ops/src/plans-and-prices.tsx`, `apps/ops/src/plans-and-prices.test.tsx`.

- **Test first:**
  - A list row with `lookupKey: null` shows "No Stripe lookup key. Set it with `billing-admin plan`." and no Create or Change button.
  - The Tag result line reads "Growth: it has no Stripe lookup key. Set it with billing-admin plan."
  - A 409 `no_lookup_key` on create or change shows the spec's message.
  - The sync preview row shows "No lookup key" and offers no Record for it.
  - axe passes in each state.
- **Change:** the messages, the Actions cell, and the sync row rendering.

## Task 3: the local seed sets up Growth

Files: `tooling/local-stack/src/seed.ts`, `tooling/local-stack/src/server.test.ts` (its Docker block).

- **Test first:**
  - After `seedBilling`, `platform.plans` has Growth with `stripe_lookup_key = 'growth_monthly'`, `trial_eligible = false`, and Starter's entitlements.
  - Running `seedBilling` twice still leaves one row.
- **Change:** `upsertPlan` and `setPlanBilling` for Growth, as `billing-admin plan` does.

## Task 4: the local stack can serve the ops console

Files: `tooling/local-stack/src/server.ts`, `tooling/local-stack/src/server.test.ts`, `apps/api/src/local-seams.ts`.

- **Test first,** in the Docker block (`skipIf`, so it runs in CI):
  - With `opsStaticDir` pointing at a folder holding `index.html`, `GET https://ops.localhost/` through the proxy answers 200 with that file.
  - Without the option it answers 404, as today.
- **Change:**
  - `startLocalStack({ opsStaticDir })` passes `loadOpsStatic(opsStaticDir)` to `buildRoutes`.
  - `local-seams` exports `loadOpsStatic` and `runOpsOperator`.
- **Must not break:** the rehearsal (`rehearse-stack.ts`) passes no `opsStaticDir` and behaves as today.

## Task 5: `pnpm dev:local`

Files:

- new: `tooling/proof/src/dev-local.ts`, `tooling/proof/src/dev-local.test.ts`, `tooling/proof/src/dev-stack.ts` (the real stack);
- changed: `tooling/proof/src/cli.ts`, `tooling/proof/src/cli.test.ts`, root `package.json`.
- not changed: `tooling/proof/src/helpers-output.test.ts`. The raw writer is injected, so `dev-local.ts` and `dev-stack.ts` never spell `console.` or `process.stdout`/`process.stderr`, not even in a comment.

- **Test first** (unit, with fakes for the stack, the builds, the browser and the clock, as `rehearse.test.ts` does):
  - **Ready block:** it names the ops and admin URLs, the operator's and owner's addresses and codes, and the known limits, all written through the injected raw writer.
  - **Mail:** each mail-sink record is printed once, in order.
  - **Clean-up:** Ctrl-C, the browser's `disconnected`, and the context's last page closing each run every clean-up exactly once, in reverse order. A second signal does nothing.
  - **Failures:** a failing step prints its one word (`docker`, `port-busy`, `openssl`, `chrome`, `build`, `hostname`), cleans up what started, and exits 1.
  - **Must fail:** a hostname override that is not `.localhost` is refused before anything starts.
  - **Browser:** it is launched headed with `channel: "chrome"`, through `createLocalTarget`, whose resolver rules list `.localhost` names only.
  - **Passkey devices:** the security key has no presence until the built-in device reports an ops credential. Then the built-in device is held back until the key reports one. Then both answer. Admin credentials change nothing.
  - **Passkey mirroring:** a credential saved in one tab is added to the same kind of device in every open tab and in each new tab. The presence state is shared.
  - **Sign counters:** after an assertion in tab A (`WebAuthn.credentialAsserted`), tab B's copy carries the new sign counter, and a new tab is seeded from the latest copy.
  - **No echo:** a credential added by mirroring is not mirrored again (matched by credential ID).
  - **Output** (`cli.test.ts`): only the `dev` command receives the raw writer. `go`, `run`, `rehearse`, `preflight` and `report` get the filtered `out`.
- **Change:**
  - `dev-stack.ts` composes what `rehearse-stack.ts` uses: `createRehearsalCerts`, `startPostgres`, `startLocalStack` with `opsStaticDir`, `seedBilling`, `runProvisionOwner`, `setMode`, plus `runOpsOperator`. It builds admin and ops with `vite build --outDir <temp>`.
  - `dev-local.ts` holds the orchestration, the ready block, the mail stream, the passkey-device rule and the clean-up.
  - `cli.ts` gains `dev`, builds the raw writer in that branch only, and mutes the API's request lines as `rehearse` does.
  - The root `package.json` gains `"dev:local": "node --import tsx tooling/proof/src/cli.ts dev"` (one process: the `tsx` command's parent SIGKILLs a child that does not confirm a relayed signal within 30 ms, which would kill the clean-up).
- **Must not break:** `rehearse`, `go`, `run`, `preflight`, `report` and `selftest` parse and run as today, per the existing `cli.test.ts`.

## Task 6: docs and catalogue (last)

Files: `docs/local-dev.md` (new), `architecture.md` (one sentence after line 1383), `docs/roadmap.md`, `docs/work-split.md`.

- **`docs/local-dev.md`:**
  - what it needs;
  - the one command;
  - signing in to ops and admin in the window;
  - the limits;
  - how to stop it.
- **Roadmap:**
  - A15 done, with this spec and plan;
  - the snapshot updated;
  - three open items from the 2026-12-09 local walk: clashing 8-character IDs on Operators and Audit, raw keys on Module Toggles, no prices on the admin plan chooser.
- **work-split:** a new A15 row.
- **Verification for the pull request body:**
  - `pnpm proof rehearse` passes locally.
  - `pnpm dev:local` was run end to end, with screenshots:
    - ops enrolment with two passkeys, then sign-in;
    - sign-in in ops tab A, then in a second ops tab B, then a passkey-checked write in tab A (catches a stale sign counter);
    - Tag current Prices with Growth keyed;
    - Growth's key cleared in the local database, showing the per-plan line and the hidden buttons;
    - admin sign-in and checkout.

## Security-relevant settings and the test that pins each (AGENTS.md §4 Phase 2)

| Setting                                     | Test                                                                | Source change that makes it fail                                          |
| ------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Only `.localhost` names                     | Task 5 must-fail test, and the existing `assertLocalHostnames` test | Skip the `assertLocalHostnames` call in `dev-local.ts`                    |
| Resolver rules list `.localhost` names only | Task 5 browser test                                                 | Add `MAP * 127.0.0.1:8443` to the rules                                   |
| Unfiltered output only for `dev`            | Task 5 `cli.test.ts` output test                                    | Pass the raw writer to `rehearse`                                         |
| A keyless plan never reaches Stripe         | Task 1: the fake Stripe records no Growth call                      | Call `findPriceByLookupKey("")` before the null check                     |
| Writes still check the passkey first        | Task 1: a bad assertion on a keyless plan answers as today          | In `write`, return 409 `no_lookup_key` before `verifyAssertionAndRecheck` |

The implementer runs each change once, sees the test fail, restores the source, and reports it. The weakened tree is never committed.

## No Terraform

The chunk changes no Terraform, so there are no asserts to probe.
