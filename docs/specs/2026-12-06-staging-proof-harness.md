# Spec: Staging proof harness

Slug: staging-proof-harness
Status: approved (2026-12-06, Abdus Salam)
Amended 2026-12-07 after review: the inbox bucket is a generated `ch-staging-proof-inbox-<suffix>` name, given to the harness as `PROOF_INBOX_BUCKET`; the server's email-code limit is 5 starts per address and purpose in any 60 minutes (`modules/core/identity/infrastructure/email-otp.ts`, `CODES_PER_HOUR`), and the harness stops itself at 4, one start short; the promise to retry a failed journey once with a fresh invitee was consciously dropped (a re-run needs a fresh owner, and `--resume` is planned in lane A row A13).
Architecture refs: §23.3 (testing), §23.1 (no production data outside production); D16; AGENTS.md §6 (milestone proofs), §8
Work split: lane A, row A1 (day one). Sensitive: authentication (it signs in as synthetic staff), and it adds a staging resource billed by the month.

## Problem

Every staging proof so far has been a manual run:

- The runbook is 5,199 lines (`docs/runbooks/apply-staging-au.md`).
- A run needs the owner, the developer, a phone authenticator, two mailboxes and a dedicated browser profile.
- It takes 8 to 12 hours of a 24-hour unpark window.

AGENTS.md §6 now says proofs run once per milestone, every 8 to 10 chunks, so each one has to be cheap to repeat. A person should only need to do what only a person may do: applies, owner one-offs, and the operator's passkey.

## Owner decisions

**Decided by the project owner (2026-12-06): D1 to D4 as recommended.**

These are my recommendations. Each needs the project owner's answer before approval.

| #   | Question                                      | Recommendation                                                                                                                                                                                                                                                                                       | Alternative                                                                                                                                                              |
| --- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | How does the harness get email sign-in codes? | **SES receiving in Sydney**, staging only. A subdomain `inbox.<staging zone>` receives mail into a private S3 bucket. The harness reads the newest message for its address. Addresses on that subdomain are verified as one identity, so the SES sandbox can send to any of them.                    | The harness pauses and a person types each code. Simpler, but every run needs a person present.                                                                          |
| D2  | Where does it run?                            | **Locally, in the owner's terminal**, using the owner's AWS profile to read the inbox bucket.                                                                                                                                                                                                        | A GitHub Actions job. This needs a new OIDC role that can read sign-in codes. Later, if wanted.                                                                          |
| D3  | The first owner each run                      | The owner still runs `provision-owner` and issues the set-up code in the ops console with his passkey. **The harness asks for the code at a hidden prompt** and does the rest.                                                                                                                       | The owner signs in as the first owner by hand, then hands over to the harness.                                                                                           |
| D4  | Proving the harness                           | **This chunk unparks staging once** for the harness's first real run, which is also the first milestone proof (everything merged since `people-and-2fa-proof`). Target 4 hours, hard stop 24, about US$0.05 an hour, so under US$1.20. The chunk re-parks before merge. The owner runs both applies. | Merge the harness tested only by unit tests, and run it first at the next milestone. Cheaper now, but the first proof would also be the harness's own debugging session. |

## Scope

In:

- A new workspace package, `tooling/proof`. It runs Playwright on Chromium against the staging admin and API hostnames, given at run time and never stored. It includes:
  - **Identities:** synthetic staff `proof-<journey>-<run>@inbox.<staging zone>`. The first owner signs in once, then invites **one staff user per journey**, so no address comes near the server's limit of 5 email codes per hour (`CODES_PER_HOUR` in `modules/core/identity/infrastructure/email-otp.ts`). The harness counts starts per address and stops itself before a fifth in an hour, so one start is always spare. Each identity's TOTP secret, backup codes and passkey live only in memory for that run.
  - **Email codes and invitations:** read from the inbox bucket. A message is used only if it is for that recipient, comes from the product's sending address, its `Authentication-Results` header shows `dkim=pass` for the sending domain and `dmarc=pass`, and its `X-SES-Spam-Verdict` and `X-SES-Virus-Verdict` headers are `PASS`. A sign-in message (subject "Your sign-in code") gives the 8-digit code. An invitation message gives the invite link. A spoofed message is ignored. Each message is deleted once read.
  - **TOTP:** RFC 6238 with `node:crypto` (about 30 lines; no new library). The secret is read from the API's set-up response during the run (the same value the screen shows under "can't scan?"). The product refuses a code from a 30-second step it has already accepted, so the harness remembers the last step used per identity and waits for the next one.
  - **Passkeys:** Chromium's virtual WebAuthn authenticator (CDP `WebAuthn.addVirtualAuthenticator`, user verification on).
  - **Screen checks, from the last proof's B10:**
    - each journey's screens at 1280 px light and 375 px dark. The admin is opened at its root only, and screens are reached in-app, because deep links answer 403 on reload and the second-factor step lives in page memory. The colour scheme is set before the first load, because a stored theme overrides it afterwards;
    - axe at WCAG 2.2 AA, with contrast;
    - no sideways scroll;
    - zero console errors and zero failed requests, except the ones a journey expects.
  - **Report:** `proof-report.md` and `proof-report.json` in a local folder outside the repo, created with mode 0700. They hold journey names, pass or fail, counts and durations only.
  - **Failure evidence:** a screenshot of the failing screen, with the set-up key, backup codes and any code field masked. No Playwright trace or video is recorded. Every error message and log line passes through the same filter as the report before it is printed, so a URL or hostname in a Playwright error never reaches the terminal. The folder is deleted at the end of the run unless the owner passes `--keep`.
- **First journeys**, covering what shipped up to the run, starting with:
  1. Sign-in with email code and TOTP set-up, using the first owner's set-up code (D3).
  2. Invite a second staff user, accept, sign in, and add a passkey. Then sign in with the passkey only.
  3. Backup code recovery.
  4. All Contacts: add an adult, then delete and restore.
  5. Family Records: add a family with a minor and emergency contacts, then the minor's field View with a fresh second factor. This journey's user is invited as Community Admin, because only a guardian or the Community Admin may view a minor's details (ADR 0017).
  6. Mass Times: edit and save.
  7. Billing: General Settings shows the community's billing state. The read-only half checks "Read-only until billing is settled" on Users & Roles and Module Toggles. It needs a self-serve community with no live subscription, which the owner sets up with the runbook's Stripe test-mode steps. A third journey starts a Stripe test-mode trial from General Settings and waits for the subscription to show as Active.

  Changed during task 8 by the chunk owner (2026-12-07): the billing journeys run by default, before the People and Mass Times journeys, because only a Stripe test-mode subscription assigns the plan those screens need.

  Found while building that change (task 8): invitations and their acceptance are writes, which a self-serve organisation with no subscription refuses (402). So the organisation stays on invoice for the first three journeys, and the runner stops once before the billing journeys for the owner to run `mode <organisation slug> self_serve`. The People and Mass Times journeys need `billing-checkout` and are reported as skipped if it did not pass. The run order is the sign-in journeys, the three billing journeys, then journeys 4, 5 and 6.

  Groups has no admin screen yet, so it stays covered by the M14 check until it does. Bulletins (A2) is not on `main`. Whichever of A1 and A2 merges second adds a bulletins journey.

- **Staging-only infrastructure** in `infra/regions/au`, created only when `environment == "staging"`:
  - an SES receipt rule set and rule for `inbox.<staging zone>`;
  - an MX record;
  - an SES domain identity for the subdomain;
  - a private S3 bucket with a generated `ch-staging-proof-inbox-<suffix>` name (S3 names are global; the harness is given it as `PROOF_INBOX_BUCKET`): SSE-S3, all public access blocked, a TLS-only policy, writes allowed only to SES for this account's receipt rule, objects expiring after 1 day.
- A runbook section **Milestone proof (harness)** of at most about 150 lines: the owner's steps, the commands, and what to paste into the PR.
- A pull-request evidence block: the report's Markdown table, nothing else. Evidence goes in the PR body (AGENTS.md §6). The runbook records only the applies.

Out:

- Running in CI (D2 alternative).
- Production, in every form. The harness refuses to start unless AWS itself shows it is pointed at staging (see Behaviour).
- Any change to the API or the admin. The harness drives the product as a user does.
- Replacing the existing runbook sections. They stay as the record of past runs. New proofs use the harness section.
- Ops console automation. Operator steps need the owner's own passkeys and stay manual.
- Unpark and re-park as a feature. They stay owner applies, as AGENTS.md §6 requires. This chunk does use one unpark and re-park for its own first run (D4).

## Behaviour

**Run order (owner):**

1. Unpark apply.
2. Wait for the running-task check, which the harness's `preflight` command does read-only.
3. Run `provision-owner` for `proof-owner-<run>@inbox.…`.
4. Issue the first owner's set-up code in the ops console.
5. Run `pnpm proof run`.
6. Type the set-up code at the hidden prompt.
7. Wait. A full run should take under 30 minutes.
8. Paste the report table into the PR.
9. Re-park apply.

**Safety checks before any browser starts. The run stops on any failure:**

- With the owner's AWS profile, read-only: the ECS cluster `ch-staging` exists and is running a task. The receipt rule set for `inbox.<staging zone>` is active.
- The AWS profile's account matches the staging account the owner names at the prompt. Only its length is printed.
- Every hostname is `https` and inside the staging zone the owner names. The zone must also equal the staging zone written in `infra/regions/au/main.tf`, and the harness refuses the production zone from the same file outright. Both are committed literals, not secrets.
- `pnpm proof run` runs these checks itself, so skipping `preflight` cannot skip them.
- The inbox bucket exists and is empty of messages older than the run start.

**During the run:**

- Every `run`, including `--only`, starts fresh: the owner runs `provision-owner` for a new run address and issues a new set-up code. Nothing from an earlier run is kept, so nothing can be reused.

- Each journey runs in its own browser context.
- A failed step stops that journey, saves a screenshot to the local evidence folder, and moves on to the next journey. The process exits non-zero if any journey failed.
- Access tokens last 15 minutes. Each journey signs in fresh and finishes inside 14 minutes, or splits.
- Email code limits (5 starts per address and purpose in any 60 minutes) are respected. Each journey uses its own synthetic address.

**Output rules:**

- No step prints an email code, a TOTP secret or code, a backup code, a set-up code, a token, an invitation link, a hostname, a slug or an account ID.
- Synthetic names, addresses and phone numbers may appear in screenshots on staging (AGENTS.md §6 synthetic data clause). They never appear in the report or the PR.

## Data

None in the product database beyond synthetic rows the journeys create through the admin. Staging's database is destroyed at park.

The inbox bucket holds raw MIME messages for synthetic addresses only. They're classified `internal`, because they contain staging sign-in codes. Messages are deleted when read, and expire after 1 day.

## Rules touched

- **Rule 7:** synthetic data only. The harness creates every person it uses. It refuses to run against any environment but staging.
- **Rule 8:** no secret enters the repo or a log. TOTP secrets, codes and the set-up code exist only in process memory. The evidence folder is outside the repo.
- **Rule 5:** the report holds names of journeys, counts and booleans only.
- **Authentication:** the harness uses the product's own sign-in. No test-only bypass, flag or route is added to the API or the admin.
- **Security-relevant settings** (the plan pins each with a must-fail test):
  1. The inbox infrastructure exists only in staging. The prod plan has none of it.
  2. The inbox bucket blocks public access, denies non-TLS requests, allows `s3:PutObject` only to `ses.amazonaws.com` with `aws:SourceAccount` and the receipt rule's ARN, and expires objects after 1 day.
  3. The receipt rule accepts only `inbox.<staging zone>` recipients and has spam and virus scanning on.
  4. The harness refuses to start unless the account, the staging zone is hosted as a public zone in the caller's account (Route 53 `ListHostedZonesByName`; amended 2026-12-07), the `ch-staging` cluster, the active receipt rule and the staging zone all match, and it refuses the production zone outright. Each check is tested with a stubbed AWS client answering for prod, and each has its own must-fail change.
  5. The inbox reader accepts only a message for the expected recipient, from the product's sending address, with `dkim=pass` and `dmarc=pass` in `Authentication-Results`, and with spam and virus verdicts of `PASS`. Each check has its own must-fail change.
  6. The output filter refuses to write a value that matches an 8-digit email code, a 6-digit TOTP code, a backup code, a base32 secret, a JWT, an `@`, the staging zone or a UUID. It guards the report, every log line and every printed error. It is tested with each kind, each with its own must-fail change.

## Contracts

- `pnpm proof preflight | run [--only <journey>] | report`, from the repo root.
- Environment at run time, typed at hidden prompts or taken from the shell. Never read from a committed file:
  - the API and admin base URLs;
  - the staging zone;
  - the staging account ID;
  - the AWS profile.
- New dev dependencies, all in `tooling/proof` only and never in any image:
  - `@playwright/test` (Apache-2.0, Microsoft): drives Chromium.
  - `@axe-core/playwright` (MPL-2.0, Deque): runs axe in the real browser. The gate's own tests use the repo's existing `axe-core` and `jsdom`, so `pnpm test` needs no browser.
  - `@aws-sdk/client-sts`, `client-ecs`, `client-ses`, `client-s3` and `client-route-53` (amended 2026-12-07) (Apache-2.0, AWS), at the repo's SDK line: the safety checks and the inbox.
  - The entry point runs with the root's existing `tsx`, as `pnpm gate` does.
- **AWS permissions the owner's profile needs:** `sts:GetCallerIdentity`, `ecs:DescribeClusters`, `ses:DescribeActiveReceiptRuleSet`, `route53:ListHostedZonesByName`, and on the inbox bucket only `s3:ListBucket`, `s3:GetObject` and `s3:DeleteObject`. The owner's existing administrator profile has them. Nothing else is written.

## Cost

**This chunk's own run (D4):** one unpark, target 4 hours, hard stop 24 hours, at about US$0.0468 an hour (the rate in the last proof). That is under US$1.20. It is recorded in `docs/runbooks/apply-staging-au.md`, and re-parked before merge.

**Standing cost:**

| Resource           | Monthly cost                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------- |
| SES receiving      | US$0.10 per 1,000 emails, plus US$0.09 per 1,000 incoming 256 KB chunks. A run sends about 40 |
| S3 inbox bucket    | Cents (1-day expiry)                                                                          |
| Route 53 MX record | US$0 (the zone already exists)                                                                |

Expected total: **under US$0.10 a month.** No NAT gateway, load balancer or interface endpoint. Unpark cost per proof is unchanged, and shorter runs cut it: under an hour of work instead of 8 to 12.

## Risks

| Risk                                                                   | Mitigation                                                                                                                                                                       |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Someone reads the inbox bucket and signs in as synthetic staging staff | Staging only, synthetic data only. Codes are single-use and short-lived. Messages are deleted on read and expire in a day. Read access needs the owner's AWS profile.            |
| The harness is pointed at production                                   | The account, cluster and zone checks all fail closed. Production has no inbox subdomain, so no code could arrive anyway.                                                         |
| Flaky browser steps waste an unpark window                             | Each journey is independent and is not retried: a failure is reported and the run moves on. `--only` re-runs one journey, after a fresh owner (lane A row A13 plans `--resume`). |
| A new screen ships without a journey                                   | Each chunk's PR names the milestone proof that covers it (AGENTS.md §8). The proof PR lists journeys added since the last one.                                                   |

## Laravel parity

None. This chunk replaces no Laravel feature.

## Out-of-band

- No legal sign-off. No new subprocessor: SES and S3 are already in use.
- No architecture decision. A note in architecture §23.3 records that milestone proofs run through `tooling/proof`.
