# Plan: Day-one staging proof

Spec: docs/specs/2026-12-24-day-one-proof.md
Status: approved (2026-12-25, Abdus Salam)
Branch: feat/2026-12-24-day-one-proof
Sensitive: yes. The owner's assistant runs the second review in a fresh session when the pull request opens.

Ten tasks, in order. Tasks 1 to 8 are code, one commit each, by an implementer who sees the test fail first. Tasks 9 and 10 are the owner's assistant's, with the owner's approvals. This plan assumes the spec's recommended answers to D1 to D5.

**Migration wave:** none.

**Rollback:** revert the merge. The harness and the local stack aren't in the image. The applies are undone by the park apply; the four secrets stay, as their own specs decided.

**Branch rule:** merge `origin/main` before the first apply. After it there is no rebase, amend or force-push.

## Shape

| #   | Task                                            | Main files                                                                                                         |
| --- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1   | Local stack: parish addresses and plan          | `tooling/local-stack/src/{server,proxy,certs,seed}.ts`, `docs/runbooks/apply-staging-au.md` (the plan command)     |
| 2   | Local stack: list email and GivingJar stand-ins | `apps/api/src/index.ts` (three overrides), `tooling/local-stack/src/{giving-fake,mail-sink,server,stripe-fake}.ts` |
| 3   | Harness helpers                                 | `tooling/proof/journeys/lib/{member,website,second-factor}.ts`, `tooling/proof/src/{state,filter}.ts`              |
| 4   | `settings` and `engagement-public`              | `tooling/proof/journeys/*.ts`                                                                                      |
| 5   | `forms-public`                                  | `tooling/proof/journeys/forms-public.ts`                                                                           |
| 6   | `people-children`                               | `tooling/proof/journeys/people-children.ts`                                                                        |
| 7   | `app-member` and `list-email`                   | `tooling/proof/journeys/*.ts`                                                                                      |
| 8   | `giving` and `go --without giving`              | `tooling/proof/journeys/giving.ts`, `tooling/proof/src/{cli,go}.ts`                                                |
| 9   | Runbook, full rehearsal, parked apply           | `docs/runbooks/apply-staging-au.md`                                                                                |
| 10  | Unpark, prove, park, record                     | `infra/regions/au/env/staging.tfvars`, runbook, ADR dated lines, `docs/roadmap.md`, `docs/work-split.md`           |

## Rules for every journey (tasks 4 to 8)

- It follows `engagement-mass-times.ts`: its own invited staff user, `ctx.checkScreens` on each screen it opens, waits on what the page shows and never on a fixed time.
- It uses the names and roles a person sees, and adds the ones that could match the wrong thing to `selectors.test.ts`. That test uses the fake page, so each label is copied from the admin's source, and only the rehearsal proves it.
- **Test first:** the journey is written against the fake page in `journeys/lib/fake-page.ts` before it exists. One test shows it passing. One test for each refusal in its row flips the answer (the product lets the thing through) and shows the journey failing. Then it is run in the rehearsal.
- It has at least one refusal it must see. A refusal it expects goes in `allow` with a fixed path pattern.
- It makes up its data in `lib/synthetic.ts` from the run id. A child's name is never written to the output or a diagnostic.
- It cleans up any file it uploaded, also when it fails.
- Sign-in emails: one code per journey, four for `settings` (its own user accepts the invitation, signs in again to land back on a page, and proves a changed address; the owner signs in once to manage that user) and two for `app-member` (register, then sign in). `journeys.test.ts` pins these budgets. The local mail sink counts every email of a full rehearsal, and `rehearse` prints the total and fails above 90. A code request past the server's limit of 5 an hour for one address is answered as sent but sends nothing, so the harness's own limiter stays in front of it.
- Order: `list-email` runs right after `billing-checkout`, then `settings`, `people-contacts`, `people-family`, `people-children`, `engagement-mass-times`, `engagement-public` and `forms-public`. Then the one pause, then `app-member` and `giving`. All need `billing-checkout`. `app-member` makes its own event and notice.

## Tasks

### Task 1: local stack gains parish addresses and the plan's features

- `buildLocalEnv` sets `COMMUNITY_HOST_ZONE` to the local zone. The certificate gains the wildcard for that zone. The proxy, which today matches exact names only, sends any one-label name under the zone to the API as a parish address, overwrites the host header as API Gateway does, and applies the gateway's browser access rule and rate caps.
- `STARTER_PLAN`, and the runbook's `plan starter` command, gain `mobile.listing` and `communications.push`. A test compares the two lists, so they can't drift.
- The stack can add a second community to the run's organisation in-process, for `app-member`.
- **Tests first:** a parish address answers the app home; an unknown parish answers as production does; a two-label name is refused; a client's own host header is overwritten.
- **Must not break:** `assertLocalHostnames`, `pnpm dev:local`, and the nine journeys in `pnpm proof rehearse`.

### Task 2: list email and GivingJar stand-ins

- `apps/api/src/index.ts`: `ServiceOverrides` gains `bulkMail`, `newsletterMail` and `sendBrake`. Each replaces only its own adapter. The sender's timer condition and `newsletterEnabled` (which also opens the sign-up route) then no longer need SES's address and configuration set. With no override, both conditions stay exactly as they are.
- The local stack passes those three and the overrides that exist but aren't passed today: `memberAccountMail`, `givingReceiptMail`, `supportReceiptMail`. All go to the mail sink, which counts them. `BROADCAST_MAIL_ENABLED` and `FORM_MAIL_ENABLED` are on.
- The GivingJar stand-in implements what core calls on GivingJar's API: create an account, onboarding link and status, one-time and monthly checkouts, refund, cancel. It gives local checkout addresses, and sends Connect events signed with a secret made for the run to the local webhook route.
- **Tests first:** a broadcast reaches the sink and not SES; with no override, the same adapters are built as today, and a missing address or configuration set still leaves the sender off and newsletter sign-ups refused. The stand-in's answers parse with core's own GivingJar client; a wrongly signed event is refused; its address must end in `.localhost`; it holds no donor name or email (ADR 0033).
- **Must not break:** the platform billing fake and its webhook.

### Task 3: helpers for a member, a parish website and a second factor

- `member.ts`: calls the app's own routes on a parish address, reads the emailed code from the inbox, and holds the session in the secret store.
- `website.ts`: opens a page the harness itself serves to the browser at `https://parish-website.<zone>` through Playwright's routing, and posts from there, so the browser's own access rules apply. A request to that name that isn't answered by the harness fails the run.
- `second-factor.ts`: answers the admin's "confirm it's you" step with the journey's own authenticator secret.
- `state.json` keeps the member's session. Every token is registered with the output filter when it is read.
- **Tests first:** a token in output is masked; a loaded state registers it again; the website page can't be used with a zone that isn't the run's; a call to an address outside the zone is refused before it is sent.

### Task 4: `settings` and `engagement-public`

- As the spec's table says. This task also adds the setup-fee check to `billing-checkout`. It folds `billing` into `billing-readonly` with every check kept, because the owner may start only four email codes an hour and `settings` needs one of them. The PDF is generated in memory. The public copy is fetched from the files address without a session, and must be refused after unpublishing. The files address is cached, so the check waits up to the time the product promises and records how long it took.
- The local stack has no public files address, so locally the journey checks the stand-in bucket, and the report says so.
- **Must see refused:** the deactivated user's next request; an unpublished PDF.

### Task 5: `forms-public`

- The parish website address is saved first, through the screen staff use for it. The submission carries Cloudflare's test token on staging and any token locally.
- **Must see refused:** the same submission, and the same upload request, from a website that isn't saved; a submission without a bot-check token; a child's submission without a fresh second factor, and for a staff user who isn't a Community Admin.

### Task 6: `people-children`

- **Must see refused:** View without a fresh second factor, and for a staff user without the role. It checks that the child's name isn't on the page before View.
- Failure screenshots for this journey mask the whole page.

### Task 7: `app-member` and `list-email`

- `app-member` calls the routes in the app's own order. The certificate PDF is uploaded by the staff user in the same journey and opened by the member through its short-lived link. The second parish is the one the owner adds in the sitting (locally, the stack adds it). The journey first checks that the second parish's own home answers, so that a refusal there is about the session and not about a missing plan.
- **Must see refused:** the first parish's member session on the second parish's address; a deleted account's session; My children, with the answer for "not available"; a guest RSVP without a token.
- `list-email` sends only to addresses on the proof inbox domain. It reads the unsubscribe link from the message, opens it, and confirms. It then sends once more and waits for the send to be reported as finished before it says that nothing arrived.
- **Must see refused:** an unsubscribed address; an unconfirmed newsletter address.

### Task 8: `giving`, and leaving it out

- One-time gift from the parish website, monthly gift from the app's give page. Payment uses the target's existing guard, extended to Connect checkouts: staging accepts only Stripe's own test checkout address, and local only the stand-in's.
- The one pause: before `app-member`, `go` prints `waiting for the owner` with the parts still missing (`second parish`, `giving set-up`, `Stripe emails off`), checks every 15 seconds, and continues when all are there. It looks for the second parish at the run's community slug with `-two` after it, and prints that slug. It signs in the giving staff user, starts Stripe's set-up and opens it in a visible window that accepts only `https://connect.stripe.com`; the owner fills it in, because the owner's four email codes are already used. An unfinished set-up opens again. After 30 minutes it goes on and reports the missing part as `needs set-up`. `rehearse` never waits.
- The return address is core's API origin on both targets. The one-time gift's result is read from the public status route.
- The refund made in Stripe itself is step 10 of the sitting on staging, and a refund event from the stand-in locally. The check for Stripe's own receipt reads the proof inbox after the gifts are in the ledger.
- `go --without giving` reports it as `left out`. The process then still exits non-zero if anything else failed.
- **Must see refused:** a gift from a website that isn't saved (sent with that website's `Origin`, since a request without one isn't checked); a refund without a fresh second factor; a live checkout address (unit test).

### Task 9: runbook, full rehearsal and the parked apply (assistant, with the owner)

1. Rewrite "Milestone proof (harness)": the 15 journeys, the order below, the sitting's steps, the email count, `--without giving`. Fold the four "once only" sections into one checklist, and correct the push section: without keys the switch is stored off, so the switch, the question and the inbox are proved with the phones. The section stays under about 170 lines.
2. `pnpm proof rehearse` green twice in a row, then `pnpm gate`.
3. The independent check of the code, before anything is applied.
4. The image for `main` is published and scanned (Pre-checks). The product code proved is `main`'s; this branch changes only tooling, docs and, if task 1 needed it, an unused override.
5. The owner signs in to AWS. Parked plan, read address by address, then apply. Expected to be created: the four secrets, one secret version, the two mail alarms and the admin's page-routing function. Expected to change: the gateway's browser access and rate caps, the files bucket's CORS rule, the admin distribution, key policies, and the service's role. Anything else is explained before applying. The giving secret may stay empty: the service reads it only when a gift starts. The Turnstile secret may be empty only while staging is parked. A second plan shows no changes.
6. The Turnstile test secret goes in, and its presence is checked without reading it.
7. GivingJar's test service, following its own `docs/runbooks/deploy.md` steps 1 to 8 in test mode, with core's staging API address on the client's allowed list, and a Connect endpoint that listens to exactly `STRIPE_CONNECT_EVENTS`. The owner types each key. If it isn't finished, `--without giving` is decided here, before the unpark.

### Task 10: unpark, prove, park, record (assistant, with the owner)

1. Commit `enable_database = true` and `desired_count = 1`. Plan: the 18 resources of the earlier unparks plus only what has been added since and is explained. Apply. Note the time: the cost clock starts.
2. One-offs: `db-bootstrap`, `db-migrate`, billing settings, the plan with its two new features, the test catalogue. Check the service's log for `send_brake_on`.
3. `pnpm proof go`. While it runs, prepare the sitting. The owner finishes Stripe's test set-up page in the window that `go` opens.
4. The ops console sitting, ten steps, each written down as passed or failed. Step 1 can start as soon as staging is up, and step 2 once `billing-checkout` has passed, so that the second parish is ready when `go` waits for it.
5. At 8 hours, decide with the owner whether to park. At 24 hours, park.
6. Before the park: cancel the test subscriptions, wait for their webhooks, delete leftover test files. Commit the parked values, apply, and check that a second plan shows no changes and that no database and no service is left.
7. Record both applies in the runbook. Add a dated line to each ADR whose check passed. Mark the chunk done in `docs/roadmap.md` and `docs/work-split.md`, with a row for the phone proof that lists what it takes over (push, passkeys, Turnstile in the app, and giving if it was left out), and the per-parish return address in lane C's row C5. Product failures are listed with their pull requests.
8. The report table goes in the pull request body. Delete the evidence folder.

## Settings that a test must pin

Each change is made once by the implementer, seen to fail, and put back. The broken version is never committed.

| Setting                                                                 | Test                                       | Change that must make it fail                    |
| ----------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------ |
| The local stack answers only on `.localhost`                            | `server.test.ts`, `giving-fake.test.ts`    | Accept any name in the stand-in's address check  |
| A parish address's host header is overwritten                           | `proxy.test.ts`                            | Pass the client's header through                 |
| The service without overrides is unchanged                              | the existing `bindServices` test, extended | Start the sender without SES's configuration set |
| A member's token never reaches the output                               | `filter.test.ts`                           | Skip registering it                              |
| `state.json` rules hold for the member's session                        | `state.test.ts`                            | Load a 0644 file                                 |
| Staging accepts only Stripe's test checkout for a gift                  | `stripe.test.ts`                           | Accept a live-mode checkout address              |
| The website page stays inside the run's zone                            | `website.test.ts`                          | Drop the zone check                              |
| `giving` left out, or a part still missing, is never reported as passed | `go.test.ts`                               | Report `finished` for either                     |
| A child's journey blanks the whole page before a failure screenshot     | `people-children.test.ts`                  | Leave the page as it is                          |

No Terraform file changes except the parked and unparked values, so there are no new Terraform asserts to probe.

The product's own refusals (a child's View, another parish, another website, unsubscribe) are already pinned by the product's tests. Here each is pinned from the outside by the flipped-answer test its journey must have.
