# Spec: Proof-run automation

Slug: proof-run-automation
Status: approved (2026-12-07, Abdus Salam)
Amended 2026-12-07 after review: the Risks note on an operator with their own environment is corrected, and the local rehearsal's inbox domain is `inbox.proof.localhost`, so it has the staging shape.
Architecture refs: §23.3 (testing), §23.1 (no production data outside production), §12.3 (no personal data in logs); D16; AGENTS.md §6 (milestone proofs), §8
Work split: lane A, row A13. Sensitive: authentication. It adds a way to give a synthetic staging owner a set-up code without an operator, and it includes a migration.

## Problem

The first harness milestone proof (A1, 2026-12-07) ran 11 times in one unpark. Staging was up 6 h 6 m, against a 4 h target. Most of that time went on manual steps and on debugging the harness against live staging. Each run needed:

1. The owner's assistant runs `provision-owner`: it creates a secret by hand, runs the one-off, deletes the secret and copies the owner's address to the clipboard.
2. The owner opens the ops console, pastes the address, types a ticket, approves the passkey and copies the set-up code.
3. The owner clears the clipboard and types the code at a hidden prompt.
4. The run pauses before billing. Someone runs `billing-admin mode <slug> self_serve` and then presses Enter. Pressing Enter too early broke run 9.
5. When one journey failed, nothing could be re-run without a fresh owner from step 1. Run 10 lost its owner to one mistyped code.
6. Every harness bug was found on staging. Timing races and selector mistakes would have shown up in a local run before the unpark. Stripe-page problems (the embedded iframe) would not, because only real Stripe has that page.

## Owner decisions

**Decided by the project owner (2026-12-07): D1 to D3 as written, and D4 to D8 as recommended.**

| #   | Question                                          | Decision or recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Alternative                                                                                                                                     |
| --- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | How does the harness get the owner's set-up code? | **Decided: the harness makes it.** It generates the code and puts it in the provision secret, which is encrypted under the staging secrets key. `provision-owner` stores only the code's HMAC, as the other paths do. It does so only on staging, with the proof inbox domain configured, for a proof-owner address on that domain. The code is never printed, logged or emailed.                                                                                                                 | Email the code to the proof inbox, or keep the ops console.                                                                                     |
| D2  | Local rehearsal                                   | **Decided: in this chunk.** A local stack runs the real API routes and the real admin build on the developer's Mac, so every journey can run locally before a staging run.                                                                                                                                                                                                                                                                                                                        | A separate row, or no rehearsal.                                                                                                                |
| D3  | Where `--resume` keeps the run's state            | **Decided: a file in the evidence folder.** A 0600 file inside the 0700 `ch-proof-<run>` folder in the temp directory, never in the repo. It holds synthetic staging or local values only.                                                                                                                                                                                                                                                                                                        | Memory only.                                                                                                                                    |
| D4  | How the service knows the proof inbox domain      | **A new env var, `PROOF_INBOX_DOMAIN`.** Terraform sets it on the task only when `environment == "staging"`, from A1's `proof_inbox_domain` local. `readServiceEnv` refuses it when `COMMUNITY_HUB_ENVIRONMENT` is `prod`. `terraform test` pins both. `provision-owner` refuses a proof request unless it is set and the address is on it.                                                                                                                                                       | Derive it from `ADMIN_ORIGIN`. That needs no Terraform, but production would then have the same value available.                                |
| D5  | The local database connection                     | **TLS Postgres, with a CA made for each rehearsal.** The local stack starts its own Postgres container with TLS, using a certificate from a CA that `openssl` generates for that rehearsal in a 0700 temp folder, as `packages/db/test/fixtures/tls-fixture.ts` already does. The local root passes that CA to the existing connection code. No lint rule's scope changes.                                                                                                                        | Widen the `no-db-plaintext-import` and `no-crypto-testing-import` rules to cover the local stack. Less code, but it weakens two security rules. |
| D6  | Local hostnames and passkeys                      | **`https://*.localhost` through a loopback proxy on port 8443.** Chromium launches with `--host-resolver-rules` mapping each `.localhost` name to `127.0.0.1:8443`. The page origin stays `https://admin.localhost` with no port, so the passkey origin check is unchanged and nothing needs root. The checker verified this in Playwright's Chromium. The proxy adds `x-community-hub-hostname` and the admin CORS headers, as API Gateway does. Only the local target sets `ignoreHTTPSErrors`. | Port 443 (needs root on macOS), or change the passkey origin check (authentication code changed for a local-only reason).                       |
| D7  | Local Stripe                                      | **A local fake Checkout.** A fake `StripeBilling` port returns `https://checkout.localhost/pay/cs_test_local_<id>`. The page has one "Pay" button. It sends a `checkout.session.completed` event, signed with a per-rehearsal `whsec_`, to the local webhook route, and the fake answers `retrieveSubscription`. The staging target keeps A1's real-Stripe guard unchanged, and each target refuses the other's checkout host.                                                                    | Real Stripe test mode from the Mac. That needs a key and a public webhook endpoint.                                                             |
| D8  | How this chunk is proven on staging               | **No dedicated unpark.** The local rehearsal proves the journeys, the resume and the in-process provisioning. It cannot exercise `go`'s AWS steps (secret, one-off, log read) or the real Stripe page. Those first run at the next milestone proof, which also runs A2's Bulletins check. If `go` fails there, `pnpm proof run` still works as in A1.                                                                                                                                             | Unpark once in this chunk (about 4 h, under US$1.20), just to prove `go`.                                                                       |

The owner chose one chunk for all five parts on 2026-12-07, although it spans more than two modules (AGENTS.md §3). The parts ship together, and the PR says so. Part two of the A13 row, "self-serve billing mode set at provisioning", is delivered as "set automatically at the run's billing step". Setting it at provisioning would break the first journeys: invitations need a billing-writable organisation, and a self-serve organisation with no subscription is not writable (`billing/domain/writable.ts`). The PR updates the row's wording.

## Scope

In:

1. **A staging-only set-up code from `provision-owner`.**
   - The provision secret may carry `proof: { setupCode }`. Any other key under `proof` is refused as `shape`.
   - `provision-owner` honours it only when all of these hold. Otherwise it prints `proof`, exits 1 and does nothing:
     - `COMMUNITY_HUB_ENVIRONMENT` is `staging`;
     - `PROOF_INBOX_DOMAIN` is set;
     - the address matches `proof-owner-<4 to 20 lower-case letters>@<that domain>` exactly;
     - the code is in the product's set-up code format.
       These checks run before any database work.
   - The order of steps:
     1. `findOrCreateUserByEmail` (identity connection, unchanged), which marks the user `setup_code_required`.
     2. A new identity function, `issueSetupCodeForProvision`, runs in its own identity transaction under `lockSecondFactor`. It writes the code only if the user is still awaiting a set-up code (`isAwaitingSetupCodeInTx`); otherwise it returns `setup_code_not_required` and writes nothing. It stores the code's HMAC with a 7-day expiry, single use, with 5 wrong tries, replacing any earlier code. It writes `setup_codes.issued_by` as the user's own id, since the column is not null and no operator or admin acts. It also writes a `second_factor_events` row with the new event `setup_code_issued_by_provision`, with no actor and no operator event.
     3. `bootstrapOwner`, in the app transaction, unchanged.
   - If step 2 fails, `bootstrapOwner` does not run: the app transaction aborts and stderr says `proof_code`. If step 3 fails after step 2 committed, a code row exists for an owner who isn't bootstrapped yet. A rerun with the same secret finds the user, replaces the code and bootstraps. `already_bootstrapped` with `proof` issues nothing.
   - This is a third way to issue a set-up code, after the tenant admin path and the support path.
2. **Self-serve billing set automatically at the run's billing step.**
   - `go` uses the runner's existing pause hook. Before the first `needsSelfServe` journey, it runs the `billing-admin mode <slug> self_serve` one-off on staging and requires its output to be the billing state `none` (self-serve, no subscription yet).
   - `rehearse` calls billing's public `setMode` in-process at the same point.
   - On a resume, the mode step is skipped if the saved state shows `billing-checkout` finished. Otherwise it still requires `none`.
   - `provision-owner` never touches billing.
3. **One command per staging run: `pnpm proof go [--keep] [--only <journey>]`.** It takes no typed values. It needs only the owner's AWS profile, and it never stops for input. It does the following:
   - Derives the inputs:
     - the account from STS;
     - the zone from `main.tf`;
     - the URLs from the zone;
     - the inbox bucket, as the only bucket with the `ch-staging-proof-inbox-` prefix.
   - Runs A1's preflight. Older inbox messages are deleted without a prompt and their count is printed, since they are synthetic staging mail. Because the account comes from STS, the account check can't catch a wrong account. What ties the run to staging is the hosted-zone check plus a new check that the staging service's task definition sets `PROOF_INBOX_DOMAIN` (`inbox-domain-not-configured`).
   - Generates the owner address, the slugs and the code in memory, and registers the code with the output filter.
   - Provisions the owner:
     1. Waits until the fixed provision secret name is free (up to 60 s, else `secret-name-busy`).
     2. Creates the secret under the staging secrets key.
     3. Runs the `provision-owner` one-off with the service's subnets and security group.
     4. Reads only the result word from the log, and requires `created`.
     5. Force-deletes the secret and polls until it is gone (up to 60 s, else `secret-not-deleted`).

     The delete also runs on failure and on Ctrl-C: the cleanup awaits async work before the process exits, capped at 15 s.

   - Runs the journeys. The billing step is automatic (scope 2).

   `pnpm proof run` is unchanged, for a manual run.

4. **`--resume <journey>`.**
   - The run writes `state.json` (0600) in its evidence folder after the owner journey and after each journey after that. It holds:
     - the run id, the owner address and the slugs;
     - each identity's TOTP secret, its unused backup codes, its email-code starts with their times, and its exported passkey credentials;
     - unused invitation links;
     - each journey's result.
   - It never holds the set-up code, which is spent before the file is first written.
   - If any journey fails, or the run is interrupted (Ctrl-C or SIGTERM), the evidence folder and `state.json` are kept, even without `--keep`. Both are deleted only after a run in which every journey finished, unless `--keep` is given.
   - `pnpm proof go --resume <journey> --out <folder>` loads the state and re-runs from that journey onwards, in order, signing in again with the saved identities. A journey that finished counts as finished for `needs`.
   - Resuming `auth-owner` is refused with `resume-owner`, because a failed owner journey needs a fresh run.
   - The state is refused when:
     - the file is missing (`state-missing`);
     - it is not 0600 (`state-mode`);
     - its folder is not 0700 or is inside the repo (`state-repo`);
     - it was written for another zone or target (`state-zone`).
   - Every loaded secret is registered with the output filter. A resumed identity that has already used 4 email-code starts in the last hour waits for a free start, and prints the wait.
5. **A local stack and `pnpm proof rehearse`.**
   - **API seams, with no behaviour change:**
     - `index.ts`'s route list moves into an exported `buildRoutes(services)`;
     - `bindServices` takes optional injected ports;
     - `startServer` takes a `host` (default `0.0.0.0`, as today).
       Tests pin that production wiring is unchanged.
   - **`tooling/local-stack`** starts, in one process:
     - Postgres with TLS (D5), on its own port, from its own compose file, separate from the integration-test database;
     - the migrations;
     - the API on `127.0.0.1` only, through a local composition root using `buildRoutes` and `bindServices` with these ports:
       - an in-memory KMS port (the key lives only for that rehearsal);
       - an in-memory mail sink implementing `OtpMail`, `InvitationMail` and `SecondFactorNotice`;
       - the fake Stripe (D7);
       - no files ports;
     - the proxy (D6);
     - the admin build with `VITE_API_ORIGIN` and `VITE_AUTH_ORIGIN` set to the local names.
   - It refuses to start if any configured hostname does not end in `.localhost`.
   - **`pnpm proof rehearse`:**
     1. Starts the stack.
     2. Seeds the billing settings, the starter plan and the test catalogue in-process, with the functions `billing-admin` uses.
     3. Provisions the owner in-process through `provision-owner`'s core, with the same proof checks. The core imports `issueSetupCodeForProvision` itself, so `tooling/` never imports it.
     4. Runs every journey. The harness reads codes and links from the mail sink's structured records (no MIME and no DKIM headers locally) and pays on the fake page.
     5. As a self-check of resume, runs `--resume engagement-public` against the state it just wrote.
     6. Stops the stack and drops its data.

     Its report is marked `target: local`.
6. **Runbook:** the "Milestone proof (harness)" section becomes: once per unpark (applies, `db-bootstrap`, `db-migrate`, and the billing `settings`, `plan` and `seed-test-catalogue` one-offs), then `pnpm proof rehearse`, then `pnpm proof go`, then park. The line "A human runs every step. An agent does not." is replaced to match AGENTS.md §6: the owner's assistant may run staging steps that the owner approves. The section stays at most about 150 lines.

Out:

- Folding the once-per-unpark one-offs into the harness. A later row may do this. The operator grant is no longer needed for a proof run, and the runbook says so.
- Bulletins in the local stack. No journey uploads files yet.
- The ops console in the local stack.
- Any change to production behaviour.
- Run 11's product findings. Each has its own `fix/` branch.

## Behaviour

- **`go`** prints only lengths, booleans and result words, as A1 does. For example:
  - `provision: created`
  - `secret deleted=true`
  - `mode: none`
  - then the journey table.

  On a failure before the journeys it deletes the secret and prints one word: `proof`, `proof_code`, `provision-failed <word>`, `secret-name-busy`, `secret-not-deleted`, `inbox-domain-not-configured` or `bucket-not-unique`. On a failed mode step it prints `mode-failed <word>` and skips the billing journeys and their dependants, as `needs` already does.

- **`provision-owner` with `proof`:** refused (`proof`, exit 1, nothing written) in prod, without the domain, for a non-proof address and for a malformed code. Without `proof`, it behaves exactly as today.
- **Resume:** the refusal words above. It waits for a free email-code start when it must. A finished resume overwrites `state.json`.
- **Rehearse:** prints `docker` if Docker isn't running, `port-busy <port>` if a port is taken, and `openssl` if the `openssl` CLI is missing. Evidence follows A1's temp-folder rules. It works offline once the images and dependencies are present.

## Data

| Change                                                                       | Classification (§12.1)                            | Notes                                                                                                                                                                                    |
| ---------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity.second_factor_events.event` gains `setup_code_issued_by_provision` | internal (event name)                             | An expand-only migration (`0029`) drops and re-adds that one check, as `0026` did. The new value is in neither the actor list nor the operator-event list, so both columns must be null. |
| `identity.setup_codes` row on the proof path                                 | unchanged columns                                 | `issued_by` is the user's own id. The `setup_code_issued_by_provision` event says who issued it.                                                                                         |
| Provision secret field `proof.setupCode`                                     | secret (synthetic, staging only)                  | Lives in Secrets Manager under the staging secrets key while the one-off runs, then is force-deleted, with the delete verified.                                                          |
| `state.json`                                                                 | secret (synthetic, staging or local), not in repo | Kept after a failed run, deleted after a clean one unless `--keep` is given. `ch-proof-*/` is gitignored (A1).                                                                           |

No new personal-data column, no new `app` table and no encrypted-column change.

## Rules touched

- **Authentication:** the third set-up code path. It needs staging, the inbox domain and a proof-owner address. Each refusal has a must-fail test. All three read configuration, so they guard against misconfiguration. They are not a boundary against someone who can already run a production one-off with their own environment; such a person has database-level power anyway. Such a person can also point `PROOF_INBOX_DOMAIN` at a domain they receive mail on, so the address check does not hold against them either. The path is acceptable because it gives them nothing new: they can already bootstrap a fresh community with an address they control. (Amended 2026-12-07 after review.) The owner still signs in with an email code, enters the set-up code and sets up TOTP, as on the other paths.
- **Audit:** every proof-path code writes `setup_code_issued_by_provision`. `access.owner.bootstrapped` is unchanged.
- **Billing:** `self_serve` is set only by the harness at the billing step, on staging through `billing-admin` and locally in-process. Production provisioning is unchanged.
- **Secrets (rule 8):** the code exists in harness memory and, briefly, in the encrypted secret. It is never in `state.json`, a log or output. Every loaded or generated secret is registered with the output filter.
- **Residency (rule 1):** every new AWS call is pinned to `ap-southeast-2`: Secrets Manager create, describe and delete; ECS `RunTask`, `DescribeTasks`, `DescribeServices` and `DescribeTaskDefinition`; CloudWatch Logs `GetLogEvents`; and S3 `ListBuckets`. The local stack makes no AWS call.
- **Rule 7:** the local stack holds only what the harness creates. `go` keeps A1's production-zone refusal and adds the task-definition check.

## Contracts

- **Provision secret:** `{ organisationSlug, communitySlug, email, proof?: { setupCode } }`, additive.
- **Env:** `PROOF_INBOX_DOMAIN`, optional. It must match `^inbox\.[a-z0-9-]+(\.[a-z0-9-]+)+$`. When `COMMUNITY_HUB_ENVIRONMENT` is `prod`, `readServiceEnv` returns not-ok.
- **Identity public API:** `issueSetupCodeForProvision(sql, kms, keyArn, { userId, code, now })` returns `issued` or `setup_code_not_required`. Its only caller is `provision-owner`, pinned by a boundary test. Inside, `writeSetupCodeTx` is split so that a given code can be stored: the existing generate-then-store paths still generate.
- **API package:** exports `buildRoutes`, `bindServices` and `startServer` for the local stack. The image is unaffected: the API does not depend on `tooling/local-stack`, and the image is built with `pnpm deploy --prod` of the API package, which a test pins.
- **Harness CLI:** `go [--keep] [--only <journey>] [--resume <journey> --out <folder>]` and `rehearse [--keep] [--only <journey>]`.
- **AWS permissions for the owner's profile, beyond A1's:**
  - Secrets Manager: `secretsmanager:CreateSecret`, `DescribeSecret` and `DeleteSecret` on `ch-staging-provision-owner*`.
  - KMS: `kms:GenerateDataKey` and `kms:Decrypt` on the staging secrets key.
  - ECS: `ecs:RunTask`, `DescribeTasks`, `DescribeServices` and `DescribeTaskDefinition`.
  - IAM: `iam:PassRole` for the staging task roles.
  - CloudWatch Logs: `logs:GetLogEvents` on the service log group.
  - S3: `s3:ListAllMyBuckets`.

  The owner's administrator profile has all of these.

- **New dev dependencies:** `@aws-sdk/client-secrets-manager` and `@aws-sdk/client-cloudwatch-logs` for `tooling/proof`, on the repo's SDK line, each justified in the PR. The certificates use the `openssl` CLI, as the existing TLS fixture does. No other new library.
- **No events, manifest keys, website collections, islands or blocks.**

## Cost

- **Staging:** nothing billed by the hour or the month. Each run adds two Fargate one-offs (provision and mode), about a minute in total, which costs a fraction of a cent.
- **Local:** nothing.

## Risks

| Risk                                                                                     | Mitigation                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The proof path issues a set-up code in production through misconfiguration               | Three refusals, each with a must-fail test: the env reader, Terraform (a validation plus `terraform test` on the prod plans), and `provision-owner`. The address must be on the staging-only inbox domain. Production provisioning stays an owner-only one-off. |
| The code leaks                                                                           | Never printed, logged, emailed or saved to `state.json`. It is in an encrypted secret for about a minute, and that secret is force-deleted with the delete verified, including on failure and on Ctrl-C. It is single use and expires in 7 days.                |
| `state.json` leaks synthetic secrets                                                     | It is 0600 in a 0700 folder outside the repo. It is refused if its mode or place is wrong, and it is gitignored. It holds staging or local values only.                                                                                                         |
| The local composition root reaches the image or a production process                     | It lives in `tooling/local-stack`. The API package doesn't depend on it, and the image is built with `pnpm deploy --prod` of the API alone, which a test pins. It binds `127.0.0.1` only and refuses names that don't end in `.localhost`.                      |
| A security lint rule is weakened                                                         | Not under D5. A test pins `isTestFile` and the ESLint ignores to their state on `main`.                                                                                                                                                                         |
| The local and staging Stripe guards blur                                                 | Each target refuses the other's checkout host, with must-fail tests both ways. A1's staging guard tests are unchanged.                                                                                                                                          |
| Rehearsal passes but staging fails (CloudFront, CSP, SES, real Stripe, `go`'s AWS steps) | Rehearsal finds harness bugs; it is not a proof. The staging run is still the milestone proof. If `go` fails there, `pnpm proof run` is the fallback.                                                                                                           |
| The refactor of `index.ts` and `bindServices` changes production behaviour               | It has its own task. Tests pin that `buildRoutes` returns the same route list in the same order as before, that `bindServices` with no overrides builds the same adapters, and that `startServer` still binds `0.0.0.0` by default.                             |

## Laravel parity

None. This is internal tooling and a staging-only provisioning path.

## Out-of-band

- **Legal:** none.
- **Architecture:** one paragraph in §23.3. No ADR is needed: the set-up code design is the 2026-12-02 spec's, extended to staging provisioning.
- **New subprocessor:** none.
- **Applies:** none in this chunk. The Terraform change takes effect at the next unpark apply, which the project owner runs.
