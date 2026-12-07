Spec: docs/specs/2026-12-06-staging-proof-harness.md

# Plan: Staging proof harness

Slug: staging-proof-harness
Status: approved (2026-12-06, Abdus Salam)
Amended 2026-12-07 after review: the inbox bucket is a generated `ch-staging-proof-inbox-<suffix>` name, given to the harness as `PROOF_INBOX_BUCKET`; the server's email-code limit is 5 starts per address and purpose in any 60 minutes (`modules/core/identity/infrastructure/email-otp.ts`, `CODES_PER_HOUR`), and the harness stops itself at 4, one start short; the promise to retry a failed journey once with a fresh invitee was consciously dropped (a re-run needs a fresh owner, and `--resume` is planned in lane A row A13).
Branch: feat/2026-12-06-staging-proof-harness
Sensitive: yes (authentication, as it signs in as synthetic staff). The owner's assistant runs the second review in a fresh session when the PR opens.

This plan assumes the spec's recommended answers to D1 to D4. A different answer to D1 or D2 changes tasks 1 to 3.

## Shape

| #   | Task                                                  | Main files                                                                      |
| --- | ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| 1   | Staging-only SES inbox                                | `infra/regions/au/proof-inbox.tf`, `infra/regions/au/tests/cell.tftest.hcl`     |
| 2   | `tooling/proof` package, safety checks, output filter | `tooling/proof/`, `pnpm-workspace.yaml`, root `package.json`, `pnpm-lock.yaml`  |
| 3   | Helpers: inbox, TOTP, passkey, screens                | `tooling/proof/src/*.ts` and tests                                              |
| 4   | Journey runner and sign-in journeys (1 to 3)          | `tooling/proof/src/runner.ts`, `journeys/auth-*.ts`                             |
| 5   | People, Mass Times and billing journeys (4 to 7)      | `tooling/proof/journeys/*.ts`                                                   |
| 6   | Runbook section                                       | `docs/runbooks/apply-staging-au.md`                                             |
| 7   | Unpark for the first run                              | `infra/regions/au/env/staging.tfvars`                                           |
| 8   | Fixes from the first run, if any, then re-park        | `tooling/proof/**` (only if needed), `infra/regions/au/env/staging.tfvars`      |
| 9   | Architecture note, roadmap and work split             | `architecture.md` §23.3, `docs/roadmap.md`, `docs/work-split.md`, `AGENTS.md:9` |

**Migration wave:** none. There is no database change.

**Rollback:**

- Revert the merge.
- The owner applies, which removes the inbox resources: the bucket has `force_destroy = true`, since it only ever holds a day of synthetic mail.
- The active receipt rule set is deactivated with it.

**Test runner:** Vitest, as in the rest of the repo. Every test that `pnpm gate` runs is browser-free. Journeys and the real-browser self-test run only through `pnpm proof`, never in the gate or CI.

## Task 1: Staging-only SES inbox

**Files:** `infra/regions/au/proof-inbox.tf`, exactly as probed. Every resource has `count = local.ses_enabled ? 1 : 0` (3 for the DKIM records).

- The bucket, with a generated `ch-staging-proof-inbox-<suffix>` name:
  - public access blocked, bucket-owner-enforced ownership, SSE-S3;
  - objects expire after 1 day;
  - the policy allows only `ses.amazonaws.com` to `PutObject` under `mail/`, with `aws:SourceAccount` and the receipt rule's ARN, and denies non-TLS requests.
- An SES v2 domain identity for `inbox.<staging zone>`, with three DKIM CNAMEs.
- An MX record `10 inbound-smtp.ap-southeast-2.amazonaws.com`.
- A receipt rule set, set active, and one rule:
  - recipients `inbox.<staging zone>`;
  - scanning on, TLS required;
  - an S3 action with the prefix `mail/`.

**Test first:** asserts in `cell.tftest.hcl`, as probed:

- `staging_happy` gets an `override_resource` for the bucket's `arn` and `id` (`override_during = plan`), plus three asserts.
- `prod_tfvars` gets one assert that none of the inbox resource types exists: bucket, public access block, ownership, encryption, lifecycle, bucket policy, identity, DKIM records, MX record, rule set, active rule set and rule.

| Spec setting                          | Assert                                                                                                                                                | Must-fail change (run once, never committed)                                                           |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1. Staging only                       | prod has zero of each inbox resource                                                                                                                  | bucket `count = 1`; rule set `count = 1`                                                               |
| 2. Bucket locked to this receipt rule | one Allow, for `ses.amazonaws.com` `s3:PutObject`, with `aws:SourceAccount` and the rule's ARN; a TLS deny; public access fully blocked; 1-day expiry | remove `aws:SourceAccount`; `restrict_public_buckets = false`; `SecureTransport = "true"`; `days = 30` |
| 3. Receipt rule                       | recipients exactly `inbox.<staging zone>`; `scan_enabled`; `tls_policy = "Require"`; Sydney; MX record                                                | `scan_enabled = false`; recipients set to the whole zone                                               |

**Proof:** `terraform test` in `infra/regions/au` (16 passed in the probe). `pnpm check:boundaries` is clean: every region is `var.aws_region`, and the terraform-invariants checker accepts the probe tree.

**Must not break:**

- Staging stays parked: no `tfvars` change in this task.
- Only one receipt rule set can be active in the account and Region. Today there is none. The runbook pre-check written in task 6 confirms it before the task 7 apply.

## Task 2: `tooling/proof` package, safety checks and output filter

**Files:**

- `pnpm-workspace.yaml` gains `tooling/proof`.
- `tooling/proof/package.json`: `@community-hub/proof`, private, `"type": "module"`.
  - Scripts `lint` (`eslint .`), `typecheck` (`tsc --noEmit`) and `test` (`vitest run --config vitest.config.ts`), as `tooling/checks/gate/package.json` has, so turbo runs them in the gate.
  - Dev dependencies, as the spec's Contracts list: `@playwright/test`, `@axe-core/playwright`, `@aws-sdk/client-sts`, `client-ecs`, `client-ses`, `client-s3` and `client-route-53` (amended 2026-12-07), plus the repo's existing `axe-core`, `jsdom` and `vitest` versions.
- `tooling/proof/tsconfig.json` and `vitest.config.ts`. Lint uses the root ESLint config, as `tooling/checks/gate` does. There is no `playwright.config.ts`: the harness drives Chromium through the Playwright library API (`chromium.launch`), with no trace, no video and no automatic screenshots; it takes masked screenshots itself.
- `src/cli.ts`, `src/preflight.ts`, `src/zones.ts`, `src/filter.ts`, `src/out.ts`.
- Root `package.json`: `"proof": "tsx tooling/proof/src/cli.ts"`, as `gate` and `check:boundaries` run. Imports use `.js` specifiers, as the rest of the repo does.
- `pnpm-lock.yaml`.

**`src/zones.ts`** reads `infra/regions/au/main.tf` and takes the two zone literals from the line `zone_name = var.environment == "prod" ? "<prod>" : "<staging>"`. The pattern is anchored to that ternary, because other lines in the file also contain `zone_name =`. It throws if no line or more than one line matches.

**Inputs.** `preflight` and `run` ask at hidden prompts (via `node:readline`, with output muted), or read from shell variables:

- `PROOF_ACCOUNT_ID`, `PROOF_ZONE`, `PROOF_API_URL`, `PROOF_ADMIN_URL`;
- `AWS_PROFILE`.

Nothing is read from a committed file except the zone literals.

**Checks, in this order, each fail-closed.** The first failure stops with a named reason.

1. `PROOF_ZONE` is not the production zone from `zones.ts`, and equals the staging zone.
2. Both URLs are `https`, and their hosts end with `.${PROOF_ZONE}`.
3. STS `GetCallerIdentity` account equals `PROOF_ACCOUNT_ID`.
   3b. Zone ownership (amended 2026-12-07): Route 53 `ListHostedZonesByName` for the staging zone literal (`MaxItems 1`) returns exactly that name, trailing dot ignored, as a public zone. This ties the run to the account that owns the staging zone. Every S3 call also names the caller's account as `ExpectedBucketOwner`.
4. ECS `DescribeClusters` for `ch-staging` is `ACTIVE`, with a running task count of at least 1.
5. SES `DescribeActiveReceiptRuleSet` returns `ch-staging-proof`, with a rule whose recipients are exactly `inbox.${PROOF_ZONE}`.
6. The inbox bucket holds no message older than the run start (SES's set-up test object, `AMAZON_SES_SETUP_NOTIFICATION`, is ignored), or the owner confirms clearing it.

`run` calls `preflight()` itself before starting a browser.

**`src/filter.ts`** is the single output filter (spec setting 5). It throws on any string containing:

- an 8-digit run (`(?<!\d)\d{8}(?!\d)`);
- a 6-digit run (`(?<!\d)\d{6}(?!\d)`), except in a field declared as a duration or count;
- a 12-character backup code (the product's base32 alphabet);
- a base32 run of 16 or more characters;
- a JWT (`eyJ…\.…\.…`);
- an `@`;
- `PROOF_ZONE`;
- a UUID.

**`src/out.ts`** is the only way the harness prints. Every log line, every report field and every thrown error's message passes through `filter.ts`. A refused error is replaced with its class name and the journey step.

**Test first:**

- `zones.test.ts`: reads the real `main.tf`; a changed line shape throws.
- `preflight.test.ts`, with stubbed clients:
  - The happy path passes.
  - Each of these fails with its named reason, and no AWS call is made after the failing one:
    - the production zone;
    - a zone that is not the staging zone;
    - an `http://` URL;
    - a URL outside the zone;
    - a prod account ID;
    - cluster `ch-prod`, or `ch-staging` with no running task;
    - no active rule set, or a rule with other recipients.
  - `run` with a failing check starts no browser (the browser launcher is a stub that records calls).
  - Captured stdout contains only lengths and booleans.
- `filter.test.ts`: one refused case per pattern, plus allowed cases (a declared `durationMs: 123456`, and a journey name).
- `out.test.ts`: an error whose message contains a URL is printed as its class name only.
- `no-browser-in-images.test.ts`: the Dockerfile and the `apps/api` and `apps/admin` `package.json` files never name `@playwright/test`.

**Security settings pinned:**

| Spec setting               | Test                            | Must-fail changes (run once each, never committed)                                                                                                                                                       |
| -------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4. Refuses all but staging | `preflight.test.ts` cases above | drop the production-zone refusal; drop the account compare; drop the cluster name check; allow `http`; drop the zone-suffix check; drop the recipients compare; remove the `preflight()` call from `run` |
| 5. Output filter           | `filter.test.ts`, `out.test.ts` | remove each pattern in turn (eight changes); print one error without `out.ts`                                                                                                                            |

**Must not break:**

- Rule 8: nothing secret is written to disk.
- The gate needs no browser: `pnpm test` passes on a machine with no Playwright browsers installed.

## Task 3: Helpers

**Files:** each with its own browser-free test.

- `src/inbox.ts`:
  - lists `mail/` newest first;
  - reads one message for one recipient and one kind. It accepts the message only if:
    - the From is the product's sending address on `mail.${PROOF_ZONE}`;
    - `Authentication-Results` contains `dkim=pass` with a signing domain inside `mail.${PROOF_ZONE}`, and `dmarc=pass`;
    - `X-SES-Spam-Verdict` and `X-SES-Virus-Verdict` are `PASS`;
  - two kinds:
    - **sign-in:** subject "Your sign-in code"; extracts the 8-digit code from the plain-text body;
    - **invitation:** subject starting "You're invited to"; extracts the `#invite=` link. The invitee's browser opens the admin root, then the harness sets `location.hash` to the token in-page, which is what following the link does, so `screens.ts`'s no-path rule holds;
  - decodes quoted-printable and base64 with no new library;
  - deletes the object;
  - polls every 2 seconds for up to 60 seconds.
- `src/limits.ts`: counts email-code starts per address in the last hour, and throws before a fifth.
- `src/totp.ts`: RFC 6238 SHA-1, 30-second step, 6 digits, from a base32 secret. It remembers the last step used per identity and waits for the next step instead of reusing one.
- `src/passkey.ts`: adds a CDP virtual authenticator (`ctap2`, `internal`, resident keys, user verification on, `isUserVerified: true`) to a page, and removes it.
- `src/secrets.ts`: an in-memory store keyed by journey identity, holding the TOTP secret, backup codes, invite links and the set-up code. It is never serialised.
- `src/capture.ts`: reads `{ secret }` from the TOTP start response and `{ backupCodes }` from the confirm response with `page.waitForResponse`, and hands them to `secrets.ts`.
- `src/screens.ts`:
  - opens the admin at its root only, and moves between screens through the nav. It never calls `page.goto` with a path, because deep links answer 403 on reload. It never reloads during sign-in, because the second-factor step lives in page memory.
  - creates each browser context with its colour scheme set (`colorScheme: "light"` at 1280 × 800, `"dark"` at 375 × 812) before the first load, because a stored theme overrides it afterwards;
  - runs axe (`@axe-core/playwright`) with WCAG 2.2 AA tags and colour contrast;
  - checks there is no sideways scroll (`scrollWidth <= clientWidth`);
  - counts console errors and failed requests against a journey's allow-list;
  - takes failure screenshots with `mask` on the set-up key, the backup-code list and every code input.
- `src/evidence.ts`: creates the evidence folder with mode 0700 under `${PROOF_OUT:-$TMPDIR/ch-proof-<run>}`, writes `proof-report.json` and `.md` through `out.ts`, and deletes the folder at exit unless `--keep` is given.

**Test first:**

- `totp.test.ts`: the RFC 6238 appendix B SHA-1 vectors (59, 1111111109, 1234567890 and 2000000000 seconds). A second code for the same identity inside the same step waits for the next step (fake clock).
- `inbox.test.ts` uses fixture MIME messages written for this test, with synthetic addresses on `example.invalid` (plain text, quoted-printable, base64), with the header layout of an SES-received message. It covers:
  - newest-first selection, and both kinds;
  - deletion after reading;
  - each of these is ignored: the wrong subject, the wrong From, `dkim=fail`, a DKIM domain outside the sending domain, `dmarc=fail`, a spam or virus verdict of `FAIL`;
  - a timeout error names no address.
- `secrets.test.ts`: `JSON.stringify`, `String()` and `util.inspect` of the store give nothing secret.
- `capture.test.ts`: parses the TOTP start and confirm response shapes from `apps/admin/src/second-factor.tsx`, and refuses an unexpected shape.

**Security settings pinned:**

| Spec setting    | Test            | Must-fail changes (run once each, never committed)                                                                                    |
| --------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 6. Inbox reader | `inbox.test.ts` | drop the From check; drop the DKIM check; drop the DKIM domain check; drop the DMARC check; drop the spam check; drop the virus check |

- `limits.test.ts`: the fifth start in an hour throws; a start 61 minutes after the first passes.
- `screens.test.ts`, browser-free:
  - the axe wrapper's rule tags and allow-list logic run on `jsdom` fixtures with `axe-core`, as the admin's own axe tests do (one page missing a form label, one clean page);
  - the navigation helper refuses a path argument.
- `evidence.test.ts`: the folder is created 0700, and deleted at exit without `--keep`.
- `pnpm proof selftest` (outside the gate) runs `screens.ts` in a real Chromium against the same fixtures, served locally, plus an overflowing page. Task 7 runs it before the first real run.

**Must not break:** rule 8. No helper writes a secret, and every write goes through `out.ts`.

## Task 4: Journey runner and sign-in journeys

**Files:** `src/runner.ts`, `src/journey.ts` (the journey type), `journeys/index.ts`, `journeys/auth-owner.ts`, `journeys/auth-invite-passkey.ts`, `journeys/auth-backup.ts`, `journeys/lib/sign-in.ts`, `journeys/lib/invite.ts`.

A journey is data plus a function. The data is its name, its order, the identity it uses and that identity's role, its console and request allow-lists, and its time limit. The function is `run(page, ctx)`.

1. **Owner sign-in.** The owner signs in with email and code, and types the set-up code from the secret store (the hidden prompt at `run` start). Then the owner:
   - sets up TOTP with the secret captured by `capture.ts`, and confirms with a generated code;
   - saves the backup codes in the store;
   - invites one staff user for each later journey, `proof-<journey>-<run>@inbox.<zone>`, with the role each journey declares: `community_admin` for journey 5, `staff` otherwise. Each invite link is taken from its inbox message and kept in memory, never printed.
2. **Invite and passkey.** The journey 2 invitee:
   - accepts, signs in with email and code, and sets up TOTP;
   - adds a passkey in Settings → Security through the virtual authenticator, after "Confirm it's you" with a TOTP code from the next step;
   - signs out, then signs in with email, code and passkey only.
3. **Backup code.** The journey 3 invitee sets up TOTP, then signs out and signs in with email, code and one backup code. The "backup codes left" count drops by one.

**Runner rules:**

- Each journey signs in once, checks its screens with `screens.ts`, and stays under 14 minutes. The runner stops a journey at its limit and moves on.
- Each journey declares its email-code budget: journey 1 uses 1, journey 2 uses 3 (accept, sign in, sign in with the passkey), and the others use 1 or 2. A retry with a fresh invitee was dropped (see the amendment above): no address ever goes past 4 starts in an hour because each journey uses its own address and a re-run needs a fresh owner. The owner's own budget is 1.
- Every `run`, including `--only <name>`, starts fresh: a new run ID, a new owner from `provision-owner`, and a new set-up code typed at the prompt. `--only` runs journey 1 (to set up the owner and the invites it needs) and the named journey. Nothing is persisted between runs, and `limits.ts` counts within one process only, which is enough because every address is new.

**Test first** (browser-free):

- `journeys.test.ts`:
  - the registered journeys are in the spec's order, with unique names;
  - no two journeys share an identity, every budget is at most 4, the owner's is 1;
  - journey 5's identity has role `community_admin`;
  - every allow-list entry is a fixed path pattern, never a hostname.
- `runner.test.ts`, with a fake page:
  - a journey that throws is recorded as failed, a masked screenshot is requested, and the next journey runs;
  - the process exit code is non-zero if any journey failed;
  - the time limit stops a hanging journey;
  - `--only` selects one journey plus the owner's invites.

## Task 5: People, Mass Times and billing journeys

Journeys 4 to 7 from the spec, each with its own invitee, all data synthetic:

- **All Contacts:** add an adult, delete, see it under Deleted, restore.
- **Family Records** (the `community_admin` invitee):
  - a family with one adult guardian and one minor with a date of birth under 18;
  - two emergency contacts;
  - the minor's restricted field View asks for a fresh TOTP, then shows the value;
  - hide and restore the family.
- **Mass Times:** edit, save, go away and back through the nav, and see the saved text.
- **Billing:** General Settings shows the billing state. The read-only half runs only with `--only billing-readonly`, after the owner has made the community self-serve with no live subscription (the runbook's Stripe test-mode steps). It checks "Read-only until billing is settled" on Users & Roles and Module Toggles, and that their write controls are hidden. Without it, that half is reported as `skipped`.

**Test first** (browser-free): `journeys.test.ts` gains each journey's registration. `billing.test.ts` checks that the read-only half is `skipped` unless selected.

## Task 6: Runbook section

`docs/runbooks/apply-staging-au.md` gains **Milestone proof (harness)**, at most about 150 lines:

1. Pre-checks (read-only):
   - the latest `main` image and the admin build;
   - no other active receipt rule set in the account and Region;
   - after the first apply: the inbox DKIM is `SUCCESS`, and SES's set-up test object reached the bucket under `mail/`.
2. Unpark apply.
3. `pnpm proof preflight`.
4. Owner one-offs: `provision-owner` for `proof-owner-<run>@inbox.<zone>`, and the set-up code in the ops console. These are repeated before every `run` and every `--only` re-run.
5. `pnpm proof selftest`, then `pnpm proof run`, then `pnpm proof report`. If a journey fails, re-run with `--keep` to hold the masked screenshots for diagnosis, and delete the folder afterwards.
6. Pre-check, first run only: open one received sign-in message from the inbox bucket and confirm it carries the `Authentication-Results`, `X-SES-Spam-Verdict` and `X-SES-Virus-Verdict` headers the reader expects.
7. Paste the report table into the PR body.
8. Park apply, and a plan showing no changes.
9. What never goes into evidence: the spec's output rules.

The runbook records only the applies and their dates. Run evidence goes in the PR body (AGENTS.md §6).

## Task 7: Unpark for the first run

- One commit: `infra/regions/au/env/staging.tfvars` sets `enable_database = true` and `desired_count = 1`. `service_image` stays only in the owner's gitignored local file.
- The owner applies. The owner's assistant may run it in the owner's terminal, with each command approved (AGENTS.md §6).
- Runbook steps 3 to 7 run. The evidence goes in the PR body when the PR opens.

**Cost clock:** from this apply completing to the start of the park apply in task 8. Target 4 hours, hard stop 24.

## Task 8: Fixes from the first run, then re-park

- A journey that fails because of harness code is fixed in its own commit, with a browser-free test first where the cause allows one, and re-run with `--only`, after a fresh `provision-owner` and set-up code (runbook step 4).
- A failure caused by product code is a finding. The owner decides whether it blocks, and it is fixed on a `fix/` branch, not here.
- The last commit of this task re-parks: `enable_database = false`, `desired_count = 0`. The owner applies, and a plan with no changes is recorded in the runbook's apply list.

This task may hold zero or more fix commits before the re-park commit. That is a stated deviation from one commit per task, because the number of fixes cannot be known before the run.

## Task 9: Architecture note, roadmap and work split

- `architecture.md` §23.3: "Milestone proofs run with `tooling/proof` against the staging hostname (AGENTS.md §6). Synthetic identities receive mail on a staging-only SES inbox."
- `docs/roadmap.md`:
  - a new row for `staging-proof-harness`, marked **done**;
  - the snapshot at the top updated: last shipped, and the proof it ran.
- `docs/work-split.md`: A1 done.
- `AGENTS.md:9`: the Repository state row.

## Terraform probe (AGENTS.md §4)

Run on 2026-12-06 in a scratch worktree of `origin/main` (8545afb7), outside the repo. Nothing was committed or applied, and no real var file was read.

- `infra/regions/au`: `terraform validate` is clean (one existing deprecation warning in `aws-ingress`). `terraform test`: 16 passed with `proof-inbox.tf` and the new asserts.
- Each of 7 weakening edits made a run fail:
  - bucket `count = 1` failed `prod_tfvars`;
  - each of these failed `staging_happy`: `restrict_public_buckets = false`, `aws:SourceAccount` removed, `SecureTransport = "true"`, `scan_enabled = false`, recipients set to the whole zone, `days = 30`.
- After the check, the `prod_tfvars` assert was extended to every inbox resource type and re-run: 16 passed. Setting the bucket policy's `count = 1` then failed `prod_tfvars`, and the file was restored.
- The independent check repeated two weakenings (dropping `aws:SourceAccount`, and rule set `count = 1` in prod), and both failed. The terraform-invariants checker returned ok on the probe tree.
- One assert was rewritten during the probe. The bucket policy embeds the bucket ARN, which is unknown under the root mock provider, so `staging_happy` pins it with an `override_resource` during plan.
