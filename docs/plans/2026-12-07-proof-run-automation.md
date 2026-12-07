# Plan: Proof-run automation

Spec: docs/specs/2026-12-07-proof-run-automation.md
Status: approved (2026-12-07, Abdus Salam)
Branch: feat/2026-12-07-proof-run-automation

Twelve tasks, one commit each, in order. Each task starts with a test that fails, and runs `pnpm gate` before it reports. Task 1 holds the only migration, and it is expand-only.

## Tasks

### Task 1 — identity: store a given set-up code for provisioning (migration, expand)

- **Files:**
  - `modules/core/identity/db/schema.ts` and a generated `packages/db/drizzle/0029_*.sql`: add `setup_code_issued_by_provision` to the `second_factor_events_event` check only, dropped and re-added as in `0026`.
  - `modules/core/identity/infrastructure/setup-code.ts`: split `writeSetupCodeTx` into `storeSetupCodeTx(tx, keys, { userId, code, issuedBy, now })`, internal, which normalises, takes the HMAC, replaces the row and clears accepted sessions. The existing function becomes generate-then-store and still returns the generated code.
  - Add `issueSetupCodeForProvision(sql, kms, keyArn, { userId, code, now })`. It derives the keys, then inside `sql.begin` it does this under `lockSecondFactor`:
    - if `isAwaitingSetupCodeInTx` is false, returns `setup_code_not_required`;
    - otherwise stores the code with `issuedBy: userId`, appends the new event with no actor and no operator event, and returns `issued`.

    A code that fails `normaliseSetupCode` throws `invalid_input` before the transaction.

  - `second-factor.ts`: add the event to the union.
  - `public/index.ts`: export the new function.
- **Test first (integration, Docker test database):**
  - `issued`: one `setup_codes` row whose HMAC matches, `issued_by` equal to the user, one event with a null actor and a null operator event. `enterSetupCode` then accepts the code once and refuses it a second time.
  - A user who isn't marked gets `setup_code_not_required` and nothing is written.
  - A malformed code throws and nothing is written.
  - Inserting the new event with an actor fails the database constraint.
  - The existing tenant and support tests pass unchanged.
- **Must not break:** the two existing paths and their events.
- **Rollback:** a later migration can drop the value, after deleting its rows, which exist only on staging.

### Task 2 — env: `PROOF_INBOX_DOMAIN`, refused in prod

- **Files:** `apps/api/src/env.ts` and `env.test.ts`.
- **Behaviour:** the variable is optional and must match `^inbox\.[a-z0-9-]+(\.[a-z0-9-]+)+$`. When `COMMUNITY_HUB_ENVIRONMENT` is `prod`, its presence makes `readServiceEnv` return not-ok. It is exposed as `proofInboxDomain?: string`.
- **Test first:**
  - staging with the variable set: ok, with the value;
  - staging without it: ok, undefined;
  - prod with it: not ok;
  - each of upper-case, a non-`inbox.` value, a trailing dot and a value with a scheme: not ok.
- **Must not break:** the existing env rules.

### Task 3 — Terraform: set `PROOF_INBOX_DOMAIN` on the staging task only

- **Files:**
  - `infra/modules/aws-ingress/variables.tf`: a new `proof_inbox_domain` variable. It is null, or, on staging only, `inbox.<lower-case zone>`.
  - `infra/modules/aws-ingress/main.tf`: one conditional environment entry.
  - `infra/regions/au/main.tf`: `proof_inbox_domain = var.environment == "staging" ? local.proof_inbox_domain : null`.
  - Module tests: `proof_inbox_domain_into_task`, `proof_inbox_domain_unset_absent`, `proof_inbox_domain_in_prod_fails` and `proof_inbox_domain_malformed_fails`.
  - Root tests: an assert in `staging_image_set`, and a `!contains` assert in `prod_image_set`.
- **Probed before approval** in a scratch worktree with `override_during = plan`. The diff stays in session scratch.
  - Module: 30 passed. Root: 16 passed.
  - Each of these weakenings fails a named test, and each was restored afterwards:
    - dropping `environment == "staging"` from the validation fails `proof_inbox_domain_in_prod_fails`;
    - removing the entry fails `proof_inbox_domain_into_task`;
    - setting the domain at the root for every environment fails `prod_tfvars`.
- **Must not break:** every existing run. There is no apply in this chunk.

### Task 4 — provision-owner: the proof path

- **Files:** `apps/api/src/provision-owner.ts` and its tests, and `apps/api/src/provision-only-imports.test.ts`.
- **Behaviour (spec scope 1):**
  - `ProvisionOwnerDeps` gains `COMMUNITY_HUB_ENVIRONMENT` and `proofInboxDomain`. The core calls `issueSetupCodeForProvision` through its own import (not an injected dependency), so the in-process call from `rehearse` doesn't make `tooling/` import it.
  - Order: the proof checks, then `findOrCreateUserByEmail`, then `issueSetupCodeForProvision`, then `bootstrapOwner`. The last two run inside today's app-transaction callback, so a failed issue aborts it with `proof_code`. A result of `setup_code_not_required` also gives `proof_code`.
  - `already_bootstrapped` issues nothing.
  - Any other key under `proof` is refused as `shape`.
- **Test first:**
  - Unit refusal matrix. Each case prints `proof` and makes no database call:
    - prod;
    - a missing domain;
    - the domain as a suffix without `@`, such as `x@evilinbox.<domain>`;
    - a subdomain of the domain;
    - a domain whose dot is unescaped, such as `inboxX<domain>`;
    - an upper-case address;
    - a non-proof local part;
    - a malformed code.

    An extra key under `proof` prints `shape`.

  - A secret without `proof` behaves as today, and the existing tests are unchanged.
  - Integration:
    - the code row and the event exist;
    - stdout is only `created`;
    - neither stdout nor stderr holds any 4-character run of the code;
    - an issue that throws leaves no owner grant, and a rerun completes.
  - Boundary test: only `provision-owner.ts` imports `issueSetupCodeForProvision`, across `apps/`, `modules/`, `packages/` and `tooling/`.
- **Must not break:** the normal path, `access.owner.bootstrapped`, and every existing failure word.

### Task 5 — API seams for a local root (no behaviour change)

- **Files:**
  - `apps/api/src/index.ts`: the route list moves into an exported `buildRoutes(services)`, and `bindServices` takes optional `overrides` for its ports (KMS, mail, notice, invitation mail, Stripe billing, object store, CDN, and the checkout's `readSecret`).
  - `apps/api/src/server.ts`: `startServer` takes an optional `host`, default `0.0.0.0`.
  - `apps/api/package.json`: `exports` for those three functions.
  - Tests.
- **Test first:**
  - `buildRoutes` returns the same route set in the same order as a snapshot taken from `main` before the change.
  - `bindServices` with no overrides builds the AWS adapters exactly as before.
  - `startServer` with no host binds `0.0.0.0`, and with `127.0.0.1` binds loopback.
  - The `pnpm deploy --prod` output of `@community-hub/api` contains no `tooling/` path. This is pinned by a test of the deploy file list or of `package.json` dependencies, whichever the repo's tooling allows offline.
- **Must not break:** any route, adapter or listener in production.

### Task 6 — harness: `pnpm proof go`

- **Files:**
  - `tooling/proof/src/go.ts`.
  - `tooling/proof/src/aws.ts`: adds Secrets Manager, ECS run-task, describe task definition, Logs and S3 `ListBuckets`, each pinned to `ap-southeast-2`.
  - `tooling/proof/src/cli.ts`.
  - `tooling/proof/src/evidence.ts`: async cleanup before exit, capped at 15 s.
  - Tests.
  - `package.json`: two SDK clients.
- **Behaviour (spec scope 2 and 3):** preflight with no prompt; the task-definition check; the generator; provisioning with the name-free wait, create, one-off, result word, `finally` delete and gone poll; then the journeys. The runner's pause hook runs the `billing-admin mode` one-off and requires `none`.
- **Test first (fake clients):**
  - The happy path runs in this order: preflight, name-free, create, run, wait, read, delete, gone, journeys, with the mode one-off before `billing`.
  - A one-off that prints `proof` stops before the journeys, and the secret is deleted.
  - A one-off whose wait throws still deletes the secret.
  - Ctrl-C during the wait (a signal) awaits the delete before exit.
  - A delete that is never confirmed prints `secret-not-deleted`.
  - A name that stays busy prints `secret-name-busy`.
  - Two buckets print `bucket-not-unique`.
  - A task definition without the domain prints `inbox-domain-not-configured`.
  - Mode output other than `none` prints `mode-failed` and skips the billing journeys.
  - On a resume with `billing-checkout` already finished, the mode step is skipped.
  - No output line holds the code, the zone or the account.
- **Must not break:** `pnpm proof run`, including its prompts and pause.

### Task 7 — harness: `--resume`

- **Files:**
  - `tooling/proof/src/state.ts`.
  - `tooling/proof/src/passkey.ts`: export and import through CDP `WebAuthn.getCredentials` and `addCredential`.
  - The runner, `go.ts`, `evidence.ts` (keep on failure) and tests.
- **Behaviour:** spec scope 4.
- **Test first:**
  - The state round-trips.
  - Each refusal word.
  - `resume-owner`.
  - After load, the filter refuses the TOTP secret, a backup code and an invite token.
  - The written state never contains the set-up code.
  - A failed run keeps the folder without `--keep`, and so does an interrupted one (signal). A clean run deletes it.
  - Resuming at `people-family` skips earlier journeys and counts `billing-checkout` as finished.
  - The selftest gains a check: a passkey exported from one context signs in a second context in local Chromium.
- **Must not break:** `pnpm proof run`, which writes no state.

### Task 8 — local stack: certificates, TLS Postgres, KMS, mail sink and proxy

- **Files:**
  - A new workspace package, `tooling/local-stack`, added to `pnpm-workspace.yaml`. It contains:
    - `certs.ts`: `openssl` makes a CA and certificates for `admin`, `api`, `auth`, `webhooks`, `ops` and `checkout.localhost`, plus Postgres, into a 0700 temp folder for each rehearsal.
    - `compose.yml`: Postgres 17 with TLS on its own port, with an init script modelled on `postgres-tls-entrypoint.sh`.
    - `kms.ts`: an in-memory `KmsPort` using AES-GCM with the key id and context as AAD.
    - `mail-sink.ts`: structured records for codes, links and notices.
    - `proxy.ts`: a loopback HTTPS proxy on 8443 that adds the hostname header and the admin CORS headers.
  - Tests.
- **Test first:**
  - The proxy refuses a non-loopback bind and a name that doesn't end in `.localhost`, forwards with the right hostname header, and answers OPTIONS with the admin CORS headers.
  - The KMS round-trips a key and rejects a wrong context.
  - The certificate folder is 0700, outside the repo, and removed at stop.
  - The sink records a code and an invite link.
  - `isTestFile` and the ESLint ignores match their state on `main` (a snapshot).
- **Must not break:** the integration-test database and its ports.

### Task 9 — local stack: composition root and fake Stripe

- **Files:**
  - `tooling/local-stack/src/server.ts`: builds `ServiceEnv` directly, with staging, `inbox.proof.localhost` (amended 2026-12-07 after review), the `.localhost` hostnames and the rehearsal CA. It also sets `ADMIN_ORIGIN=https://admin.localhost` and a placeholder `BILLING_SECRET_ARN` of the right shape. `bindServices` gives invitations and billing their admin origin only when a billing secret ARN is set. The secret is never read, because Stripe and `readSecret` are overridden. It calls `bindServices` with the local ports, then `buildRoutes`, then `startServer` on `127.0.0.1`.
  - `stripe-fake.ts`: serves the checkout URL and the page through the proxy. "Pay" sends a signed `checkout.session.completed` to `webhooks.localhost`, and `retrieveSubscription` is answered from memory.
  - `tooling/local-stack/src/seed.ts`: the billing settings, the starter plan and the catalogue, using the functions `billing-admin` uses.
  - Tests.
- **Test first (Docker):**
  - Start the stack, then request a sign-in code: the code is in the sink.
  - Seed, then fake checkout, then Pay: the organisation's subscription is active, and `waitForActiveSubscription`'s endpoint reports it.
  - A webhook with a wrong signature is refused.
  - The stack refuses to start on a non-`.localhost` name.
- **Must not break:** production wiring, which task 5's tests pin.

### Task 10 — harness: targets

- **Files:**
  - `tooling/proof/src/target.ts`: holds the staging and local values: URL rules, the inbox source (S3 or sink), the Stripe guard and payment step, the browser launch arguments (`--host-resolver-rules` for local only) and `ignoreHTTPSErrors` (local only).
  - `journeys/lib/stripe.ts`: split per target.
  - The runner and `live.ts` take a target.
  - Tests.
- **Test first:**
  - The staging target refuses `checkout.localhost`, and the local target refuses `checkout.stripe.com`.
  - The local target refuses any name that doesn't end in `.localhost`.
  - The staging target has no `ignoreHTTPSErrors` and no resolver rules.
  - The staging inbox source still applies A1's DKIM, DMARC, spam and virus checks.
  - A1's staging guard tests are unchanged.
- **Must not break:** staging `run` and `go`.

### Task 11 — harness: `pnpm proof rehearse`, run end to end

- **Files:**
  - `tooling/proof/src/rehearse.ts`.
  - The admin build with the local origins, into the rehearsal temp folder.
  - In-process provisioning through `provision-owner`'s core, with an in-memory secret reader.
  - In-process `setMode` at the pause.
  - Tests.
- **Test first:**
  - Prints `docker` when Docker is down.
  - Prints `port-busy`.
  - Prints `openssl`.
  - The report says `target: local`.
- **Then run `pnpm proof rehearse`:**
  - Every journey finishes its flow, and the resume self-check finishes.
  - Product findings are recorded, not fixed.
  - The table goes in the PR body.
- **Must not break:** anything above.

### Task 12 — docs, roadmap, work split

- **Files:**
  - `docs/runbooks/apply-staging-au.md`, "Milestone proof (harness)": rewritten to spec scope 6, at most about 150 lines.
  - `architecture.md` §23.3: one paragraph.
  - `docs/roadmap.md`: A13 done, with the snapshot.
  - `docs/work-split.md`: A13 done, with part 2's wording updated as the spec explains.
- **Test:** `pnpm gate`, which includes Prettier and traceability.

## Security-relevant settings

For each setting below, the implementer makes the source change once and sees the named test fail. Then the source is restored and the failure reported. The weakened tree is never committed.

| Setting                                   | Test                                                       | Source change that must fail it                               |
| ----------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------- |
| Proof path only on staging                | task 4 matrix, "prod"                                      | Remove the environment check                                  |
| Proof path needs the domain               | task 4 matrix, "missing domain"                            | Treat a missing domain as allowed                             |
| Address exactly on the domain             | task 4 matrix, suffix and subdomain cases                  | Compare with `endsWith(domain)` instead of an anchored match  |
| Address dot escaped                       | task 4 matrix, unescaped-dot case                          | Build the regex from the domain without escaping              |
| `PROOF_INBOX_DOMAIN` refused in prod      | task 2, "prod with it"                                     | Drop the prod refusal                                         |
| Terraform staging-only                    | `proof_inbox_domain_in_prod_fails`, `prod_tfvars` (probed) | Drop `environment == "staging"` in the validation or the root |
| Code never printed                        | task 4 integration, "no 4-character run"                   | Write the proof object to stderr on success                   |
| Single caller                             | boundary test                                              | Import the function in `access-routes.ts`                     |
| Event has no actor                        | task 1 constraint test                                     | Add the event to the actor-required list                      |
| Not-awaiting user gets no code            | task 1, "not marked"                                       | Skip the `isAwaitingSetupCodeInTx` check                      |
| Secret deleted on failure                 | task 6, "wait throws"                                      | Move the delete out of `finally`                              |
| Secret deleted on Ctrl-C                  | task 6, "signal during wait"                               | Call `exit()` without awaiting cleanup                        |
| Run tied to staging                       | task 6, `inbox-domain-not-configured`                      | Skip the task-definition check                                |
| State file mode and place                 | task 7 refusals                                            | Write the file 0644, or skip the repo check                   |
| State never holds the code                | task 7, "no set-up code"                                   | Save the `SecretStore` whole                                  |
| Loaded secrets registered with the filter | task 7, "filter refuses after load"                        | Skip registration on load                                     |
| Local API on loopback only                | task 5, `startServer` host                                 | Ignore the `host` option                                      |
| Proxy loopback and `.localhost` only      | task 8 proxy tests                                         | Bind `0.0.0.0`, or drop the name check                        |
| Lint scope unchanged                      | task 8 snapshot                                            | Add `tooling/local-stack` to `isTestFile`                     |
| Production wiring unchanged               | task 5 snapshots                                           | Drop a route from `buildRoutes`                               |
| Image free of tooling                     | task 5 deploy test                                         | Add `@community-hub/local-stack` to the API's dependencies    |
| Targets refuse each other's checkout host | task 10                                                    | Let the staging predicate accept `checkout.localhost`         |
| Staging never ignores HTTPS errors        | task 10                                                    | Set `ignoreHTTPSErrors` on both targets                       |
| Staging inbox checks unchanged            | task 10, plus A1's inbox tests                             | Use the sink source for staging                               |

## Rollback

Revert the merge commit.

- Migration `0029` is harmless if left in place. A later migration can remove it, after deleting its staging-only rows.
- The Terraform variable defaults to null, so the next staging apply drops the environment entry.
- `provision-owner` without `proof` was never affected.
- Task 5's seams don't change behaviour.

## Order

Tasks 1 to 4 run in order. Task 5 follows them. Task 6 needs 4, and task 7 needs 6. Task 8 can run in parallel with 6 and 7, since they touch disjoint files. Task 9 needs 5 and 8, task 10 needs 7, task 11 needs 9 and 10, and task 12 comes last.
