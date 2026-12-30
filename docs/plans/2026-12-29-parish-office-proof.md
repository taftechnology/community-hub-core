# Plan: Parish office staging proof

Spec: docs/specs/2026-12-29-parish-office-proof.md
Status: approved (2026-12-29, Abdus Salam)
Branch: feat/2026-12-29-parish-office-proof

Tasks 1 to 6 are code, one commit each, by an implementer who sees the test fail first. Tasks 7 and 8 are the owner's assistant's, with the owner's approvals.

**Migration wave:** none. **Rollback:** revert the merge; the harness and the local stack aren't in the image. The applies are undone by the park.

**Branch rule:** merge `origin/main` before the first apply. After it there is no rebase, amend or force-push.

## Rules for every journey

The rules in `docs/plans/2026-12-24-day-one-proof.md`, "Rules for every journey", hold unchanged: its own invited staff user, waits on what the page shows, a fake-page test for the pass and one for each refusal, made-up data from the run id, and files cleaned up also on failure. Pictures are drawn in memory and show no person.

Shared staff users (added 30 December): the product allows 20 invitations per community in an hour, and a full run with one user per journey passes that. `office`, `membership`, `shop` and `payments` share one Community Admin, and `pictures`, `engagement-mass-times` and `engagement-public` share another. The first of them to run accepts the invitation, and the others sign in with an email code and the saved authenticator. A full run and its resume check together stay under 20 invitations, and `rehearse` checks it.

Order (changed 29 December, after task 3's rehearsal sent 80 emails): `auth-reset` after `auth-backup`; then `office` right after `billing-checkout`, because its reminders go to everyone who can manage the screen and each later journey adds a Community Admin; then `list-email`, `membership`, `shop`, `giving` and `payments`, so that their emails go before core's daily hold at 100; then `settings`, the People journeys, `pictures`, the Engagement journeys, `forms-public` and `app-member`.

## Tasks

### 1. The local stack gets the four modules

- `tooling/local-stack/src/seed.ts` and the runbook's `plan starter` command gain `module.records`, `module.volunteers`, `module.membership` and `module.commerce`. The test that compares the two lists stays green.
- `server.ts`: the six switches turn on. `apps/api/src/index.ts` gains three optional overrides, for the emails that have none: record reminder, volunteer reminder, and the membership emails. (Shop emails and both receipts already follow `givingReceiptMail`.) With no override the service is built exactly as today. Emails go to the mail sink, which counts each kind.
- `giving-fake.ts` refuses the `kind` core now sends. It accepts `membership` one-time and repeating, `order` one-time only, and refuses anything else, as GivingJar does.
- `rehearse` prints the count for the full run and for the resume apart, and fails above the limits in the spec.
- **Tests first:** the reminder, membership and shop emails reach the sink and not SES; with no override, the same adapters are built as today; the stand-in refuses an unknown `kind`, and a repeating order.

### 2. `auth-reset`, and the refusal in `auth-invite-passkey`

- An authenticator app and a software passkey first, so that one can be removed. New backup codes. Then the reset by an Organisation Admin (ADR 0023: a Community Admin can't), the code read from its window, and set-up again with it. Every code is registered with the output filter when it is read.
- **Must see refused:** set-up without the code; a backup code from before the new ones; removing the last factor; an invitation without its code, and with a wrong one. Where the screen only withholds a step, the journey also asks the service and sees its refusal.

### 3. `pictures`, and the additions to `forms-public` and `people-contacts`

- Uploads go through the product's own form, so the browser's content policy and the bucket's upload rule apply. A picture counts as shown only when the browser has decoded it. The check for an unpublished copy waits up to the time the product promises, and records how long it took, as `engagement-public` does.
- **Must see refused:** as in the spec's table.

### 4. `office`, and the new order

- The new order of the journeys. `rehearse` counts the emails sent by the end of `payments` (or of `giving`, until `payments` exists) and fails above 80, and fails a full run above 140, in place of the one limit of 90.
- `office` leaves nothing that would send another reminder later in the run.
- Sets the community's time zone, waits for both reminder emails, and checks that the volunteer email holds no name.
- **Must see refused:** as in the spec's table.

### 5. `membership` and `shop`

- Without payments. The public product list is read from the saved parish website, through `lib/website.ts`.
- **Must see refused:** as in the spec's table.

### 6. `payments`

- Turns on "Tell me about new orders" for its staff user, which is off at first.
- Prints the 24-hour email count before it starts, read from AWS on staging and from the sink locally.
- Uses `giving`'s staff set-up and `payOnCheckout`, with its guard that accepts only Stripe's own test checkout on staging. The receipts and the alert are read from the proof inbox.
- `go --without giving` also leaves out `payments`. The owner's pause doesn't change.
- **Must see refused:** as in the spec's table.

### 6b. A new client's first day (added 30 December)

`billing-readonly` and `billing-checkout` follow what `new-client-readiness` changed, as the spec's additions say. **Must fail the journey when flipped:** a module in the menu without a plan; the product's name in place of the parish's; no way to choose a plan; the menu not back after paying.

### 7. Runbook, rehearsal and GivingJar (assistant, with the owner)

1. "Milestone proof (harness)": 21 journeys, the steps of the sitting, the email count, and GivingJar's set-up. The section stays under about 180 lines.
2. `pnpm proof rehearse` green twice in a row, then the full gate.
3. The independent check and the separate second review, before anything is applied.
4. GivingJar with the owner: a pull request there with the database id and the web address, then its runbook. The smoke script passes in test mode. The assistant checks that `ch-staging-giving` holds a value without reading it.
5. If GivingJar isn't ready, the owner decides on `--without giving` here.

### 8. Unpark, prove, park, record (assistant, with the owner)

1. The image and admin build of `main` pass the runbook's pre-checks.
2. Commit `enable_database = true`, `desired_count = 1` and, if GivingJar is ready, the two payment switches. The descriptions of those two in `infra/regions/au/variables.tf` say where they are set, and are corrected with them. Expected: `Plan: 18 to add, 1 to change, 0 to destroy`, and the change is the admin's content policy. Stop at any other line until it is explained and the owner approves it. A second plan shows no changes. The cost clock starts.
3. `db-bootstrap`, `db-migrate`, billing settings, the plan with its four new features, the test catalogue. The owner runs the operator one-off.
4. `pnpm proof go`, and the sitting beside it.
5. At 6 hours, decide with the owner whether to park. At 24 hours, park.
6. Before the park: cancel the test subscriptions, wait for their webhooks, delete leftover files. Commit the parked values, apply, and check that a second plan shows no changes and that no database or service is left.
7. The applies go in the runbook, the dated lines in ADRs 0049 to 0051, and the results in `docs/roadmap.md` and `docs/work-split.md`. The phone proof's row loses what passed here. The report table goes in the pull request. Delete the evidence folder.

## Settings that a test must pin

Each change is made once, seen to fail, and put back.

| Setting                                                       | Change that must make a test fail                  |
| ------------------------------------------------------------- | -------------------------------------------------- |
| The service without overrides is unchanged                    | Build one of the emails from the override's branch |
| A set-up code and a backup code never reach the output        | Skip registering one                               |
| `payments` left out or not set up is never reported as passed | Report `finished`                                  |
| Staging accepts only Stripe's test checkout                   | Accept a live-mode address                         |
| Too many emails in a full run fail the rehearsal              | Count only sign-in codes                           |
| An order alert needs its setting                              | Skip turning it on                                 |
| The volunteer reminder names nobody                           | Skip the check for the volunteer's name            |

No Terraform file changes except the values in `staging.tfvars` and two descriptions, so there are no new asserts to probe.
