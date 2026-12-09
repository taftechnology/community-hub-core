# Spec: Local dev stack and missing lookup keys

Slug: local-dev-stack
Status: approved (2026-12-09, Abdus Salam)
Architecture refs: §10.2 and §14.5 (plan prices, ADR 0030), §23 (testing, local rehearsal at line 1383); D16; AGENTS.md §1 rules 4, 5, 7 and 8, §6 (Staging holds synthetic data only)
Form: full. The chunk touches payments (the ops price operations) and the staging-only set-up code path (used locally), so the short form does not apply. Sensitive (payments, authentication): the second review in AGENTS.md §2 applies.
Branch: `feat/2026-12-09-local-dev-stack`
Lane: A, new row A15 in `docs/work-split.md`

## Problem

1. **A plan without a Stripe lookup key breaks the price actions.** `lookupKeyFor` (`modules/core/billing/infrastructure/price-operations.ts:85`) throws a plain `Error` when `platform.plans` has no row for the key, or the row's `stripe_lookup_key` is null. The routes catch it and answer 503 "Community Hub could not do this just now". The log reads `ops_billing_failed:<action>:operation` for writes and `ops_billing_failed:prices_sync` for the sync preview.
   - **Tag current Prices** runs the keys in order (starter, growth, setup_fee), each in its own committed transaction. With Growth keyless, Starter is tagged and committed, Growth throws, the setup fee is never reached, and the operator sees only the 503.
   - **Sync from Stripe** shows nothing.
   - **Create a price** for that plan, and **Change price** once it has history, give the same generic error with no hint of the cause.

   Production gets a plan's key from the owner's `billing-admin plan <key> --lookup-key …` one-off. Migration 0010 only fills rows that already exist. If Growth has not been set up when the owner first tags Prices (runbook "Plan prices in the ops console"), the screen fails with no clue. Found on 2026-12-09 when running the ops console locally.

2. **The local seed gives only Starter a lookup key** (`tooling/local-stack/src/seed.ts`). So `pnpm proof rehearse`, and any local run, hits problem 1 at once, and the admin plan chooser shows Starter only, unlike staging.

3. **Nobody can click through the ops console and the community admin on their own machine.** The local stack exists for the proof rehearsal only. It does not serve the ops console, has no ops operator, prints no codes, and tears itself down when the rehearsal ends. Checking a change by hand means a staging unpark.

## Scope

In:

- A missing lookup key becomes a per-plan answer, not a 503, in Tag, Create price, Change price, the Sync preview and Sync record. The console hides Create and Change for such a plan.
- The local seed sets up Growth as `billing-admin plan growth --lookup-key growth_monthly` would: plan row, entitlements, lookup key, not trial-eligible.
- `pnpm dev:local`: one command that starts the local stack with the ops console, a community owner and an ops operator, and opens a Chrome window ready to use. It stays up until Ctrl-C or the window closes.
- A short doc on running it.
- Roadmap: A15 done, and the three UX findings from the 2026-12-09 local walk recorded as open items (not fixed here).

Out:

- The three UX findings: 8-character IDs that clash on Operators and Audit, raw keys on Module Toggles, no prices on the admin plan chooser. Recorded only.
- A local stand-in for S3. Bulletins and media still answer `files_unavailable` locally.
- Any change to staging, production, Terraform, the image, or the staging proof (`pnpm proof go`).
- Touch ID or real passkeys locally. The window uses virtual devices.

## Behaviour

### Missing lookup key (ops console)

A plan "has no lookup key" when `platform.plans` has no row for it, or the row's `stripe_lookup_key` is null. `setup_fee` always has one (`setup_fee`).

- **Plans and prices list:** a plan whose list row has `lookupKey: null` shows "No Stripe lookup key. Set it with `billing-admin plan`." in its Actions cell. The console offers no Create or Change for it, so no passkey prompt can only be refused. The list contract already carries a nullable `lookupKey`.
- **Tag current Prices:** that plan's line reads "Growth: it has no Stripe lookup key. Set it with billing-admin plan." The other plans are tagged as today. The answer is 200. Stripe is not called for that plan.
- **Create a price / Change price** on that plan, reached directly through the API: 409 `no_lookup_key`. The console's message for it is "This plan has no Stripe lookup key yet. Set it with billing-admin plan, then try again." Stripe is not called and no price history row is written. As for every write, the passkey assertion is checked first and the operator event is recorded before the operation runs.
  - **Change price checks run in this order:** `invalid_amount`, `not_tagged`, `same_amount`, `price_busy`, then `no_lookup_key`. A keyless plan with no history answers `not_tagged`, as today.
  - **Create price checks run in this order:** `invalid_amount`, `price_busy`, then `no_lookup_key`, then the existing checks.
- **Sync from Stripe (preview):** that plan's row has `lookupKey: null`, `stripe: null` and `differs: false`. It shows "No lookup key" and is not offered for recording. The other rows are unchanged.
- **Sync record** for that plan: 409 `no_lookup_key`.
- When every plan has a key, every answer is the same as today.

### `pnpm dev:local`

Needs Docker, `openssl`, Google Chrome and the repository's dependencies. No AWS, no Stripe account, no staging.

1. Builds the API packages (turbo, cached), then the admin and the ops console into temporary folders.
2. Starts the local stack as the rehearsal does: TLS Postgres in Docker on loopback, the real API, in-memory KMS, mail sink, fake Stripe Checkout, and the loopback proxy on port 8443. The ops console is served on `ops.localhost`. The API's per-request log lines are muted, as `rehearse` mutes them.
3. Seeds billing. Provisions one community owner through the staging-only set-up code path; the stack's environment is `staging`, as in the rehearsal. Sets that organisation to self-serve billing. Grants one ops operator `platform_admin`, `platform_security` and `platform_support`.
4. Prints, once, a ready block:
   - the operator's address and enrolment code;
   - the owner's address, community and set-up code;
   - the ops and admin addresses;
   - the known limits (below).

   All values are made up for this run on `.localhost` names.

5. Opens a separate, headed Chrome window with its own temporary profile. It uses the proof harness's local browser target (`createLocalTarget`): each `.localhost` name maps to the proxy, and the stack's own certificate is accepted in that browser context only. It opens the ops console and the admin in two tabs.
6. **Virtual passkey devices:** every tab has two, a built-in device and a security key.
   - At the start only the built-in device answers. The security key stays silent: no simulated presence.
   - When the built-in device saves an ops passkey, it is held back and the security key answers, so the operator's second ops passkey goes on the key.
   - When the key saves an ops passkey, both answer again, and either passkey signs in.
   - Admin passkeys do not change which device answers.
   - Why this is needed: Chrome asks every device at once, and a device that already holds one of the operator's passkeys refuses a second, which would fail the enrolment.

   Virtual devices belong to one tab. So each passkey saved in any tab is added to the same kind of device in every other open tab and in each new tab. After each sign-in or passkey check, the updated copy, with its new sign counter, replaces the copy in every other tab. Without that, the server would refuse the stale copy's counter. Copies are matched by credential ID, so a copy added this way is never mirrored again. Which device answers is shared by all tabs. The private keys stay in the command's memory and are never written to disk.

7. Prints each email the API "sends" as it happens: sign-in codes and invitation links.
8. Ctrl-C, the browser disconnecting, or the last tab of the window closing stops everything: the browser, the proxy, the API, the fake Stripe and Postgres. It removes the temporary folders and the container's volume. Each clean-up runs once, and a second signal does nothing more. If any step fails, it tears down what had started and prints one word for the step, as `rehearse` does.

**Output:** the ready block and the mail lines hold addresses, URLs and codes, which the proof harness's output filter (`tooling/proof/src/filter.ts`) withholds by design. So `dev` writes them through its own raw writer. Only the `dev` branch of `cli.ts` builds it, and passes it to `dev-local.ts`. `go`, `run`, `rehearse`, `preflight` and `report` never receive it and keep the filtered output.

**Error states,** each one word and exit 1:

- `docker`: Docker is not running.
- `port-busy`: 8443 or the Postgres port is taken.
- `openssl`: `openssl` is missing.
- `chrome`: Chrome is not installed.
- `build`: a build failed.
- `hostname`: a name is not `.localhost`, refused as today.

**Known limits,** printed in the ready block:

- No Touch ID.
- A second admin passkey is refused in this window.
- Bulletins and media need S3 and answer "could not be loaded".

## Data

No new table or column. No migration. The local seed writes the Growth plan row and lookup key to the throwaway local database only.

## Rules touched

- **Set-up code path:** used only inside the local stack, as `pnpm proof rehearse` does. Unchanged in the product: still refused outside staging, in prod config and for any address not on the proof inbox domain.
- **Ops operator grant:** done in-process through the same `runOpsOperator` the one-off runs, with the secret read replaced by a local value. The rehearsal does the same for `provision-owner`. No new route.
- **Billing:** no change to what Stripe is asked, when it is asked, or to idempotency keys. A plan with no key now never reaches Stripe. The passkey check and the operator event stay before every write.
- **Synthetic data only** (§6): every value the command makes is made up, on `.localhost` names. It prints codes to the developer's own terminal and never writes them to the repo or to a file.
- **Proof output filter:** unchanged for every proof command. `dev` alone gets an unfiltered writer, and a test pins that no other command receives it.

## Contracts

- `OPS_TAG_STATUSES` gains `no_lookup_key`.
- The ops billing error codes gain `no_lookup_key` (409) for create, change and sync record.
- The sync preview row's `lookupKey` becomes nullable. A keyless row has `stripe: null` and `differs: false`.
- `@community-hub/api/local-seams` also exports `loadOpsStatic` and `runOpsOperator`. The image does not use local-seams.
- `startLocalStack` takes an optional `opsStaticDir`. Left out, nothing changes for the rehearsal.
- The proof CLI gains a `dev` command. The root script `dev:local` runs `node --import tsx tooling/proof/src/cli.ts dev`, one process: the `tsx` command's parent SIGKILLs a child that does not confirm a relayed signal within 30 ms, which would kill the clean-up.

## Risks

- **A dev command that could reach a real environment.** Mitigation: it has no target option. Every name is checked by the existing `.localhost`-only guard; the API binds 127.0.0.1; the KMS, mail and Stripe are the in-memory fakes; it reads no AWS profile and no Stripe key. A must-fail test refuses a non-`.localhost` name.
- **Unfiltered output leaking into proof evidence.** Mitigation: the raw writer exists only in the `dev` branch, with a test that `go`, `run` and `rehearse` never get it.
- **Ignoring certificate errors.** Only in the browser context of the separate, temporary-profile window the command launches, with resolver rules for the `.localhost` names only. The developer's own Chrome profile is not touched.
- **Codes and passkey private keys.** Synthetic and local. Printed to the terminal, or held in memory only, never written to disk.
- **Billing behaviour change.** A plan with no key answered 503 and now gets a per-plan line or a 409. When every plan has a key, the answers are the same as today; the existing tag, create, change and sync tests pin that.
- **Rehearsal drift.** Growth now appears in the admin plan chooser in the rehearsal and sorts first. The billing-checkout journey clicks the first "Start subscription", which is now Growth. It checks for an active subscription, not the plan, so it still passes. The plan runs `pnpm proof rehearse` to confirm.

## Laravel parity

None. Laravel has no ops console, no Stripe plan prices and no local stack.

## Out-of-band

No legal sign-off, no new subprocessor, no new paid service, no AWS change, no staging step. No ADR: this changes no architecture decision. architecture.md's local rehearsal paragraph (line 1383) gains one sentence on `pnpm dev:local`.

## Staging proof

Covered by the next milestone proof (A4, A5, B2b, A6a and this chunk). There, Tag current Prices with every plan keyed answers as today. The keyless case cannot be made on staging without SQL, because `billing-admin plan` requires `--lookup-key`. It is covered by the integration tests and by `pnpm dev:local`.
