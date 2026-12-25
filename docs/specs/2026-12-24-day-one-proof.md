# Spec: Day-one staging proof

Slug: day-one-proof
Status: approved (2026-12-25, Abdus Salam)
Architecture refs: §1 rules 1, 4, 5, 7 and 8, §12.3, §13.5, §13.6, §14.5, §23.1, §23.3; ADR 0009, 0017, 0027, 0032, 0033, 0034, 0041, 0043, 0047, 0048
Work split: lane A, "Milestone staging proofs"
Sensitive: yes (authentication, children's data, payments, tenancy proven live), so it has the full plan and a second review

## Problem

The last staging proof ran on 7 December 2026. AGENTS.md §6 asks for one about every 8 to 10 chunks. More than 30 chunks have merged since, in lanes A and B, and each one says "covered by the next milestone proof". Together they are most of what the first parish needs on day one.

Four things have never met real AWS, email or Stripe:

- the parish app addresses (`{slug}.<zone>`), which depend on a wildcard certificate and on the host name API Gateway passes on;
- public writes from a parish website: the browser access rules, the gateway's rate caps, uploads into the private bucket;
- list email: broadcasts, announcements, the newsletter;
- giving through GivingJar and Stripe Connect.

The automated proof covers nine journeys from before those chunks. The local rehearsal has no parish app addresses and no giving, so both would run for the first time on staging. The test plan on staging also lacks `mobile.listing` and `communications.push`. Without the first, every app route refuses every parish.

## Owner decisions

| #   | Question                                | Recommendation                                                                                                                                                                                                                                                                                                                                  | Alternative                                                                                                              |
| --- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| D1  | Are the real phones part of this proof? | **No. A second, shorter proof does the phones.** It needs the Firebase project, the Play signing fingerprint and two phones, which aren't ready. This proof tests the same server routes without a phone, so the phone proof should find only phone problems.                                                                                   | Wait for the phones and do both in one run. One unpark instead of two, but every server problem stays hidden until then. |
| D2  | How are the new screens checked?        | **By new automated journeys, rehearsed locally first.** The last run without a rehearsal took 11 tries. Later proofs can run the journeys again.                                                                                                                                                                                                | By hand, in the browser. No code to write, but hours of staging time, and all of it again at the next proof.             |
| D3  | How is the ops console checked?         | **By hand, in one sitting of 60 to 90 minutes.** The owner's assistant drives the owner's Chrome, and the owner approves each passkey prompt. An automated operator would need a software passkey with support rights on staging, which is a new authentication path.                                                                           | Automate it with a software passkey. Leave it out: A4 to A7a, A16 and A18 stay unproven.                                 |
| D4  | Is real giving part of this proof?      | **Yes, in Stripe test mode, if GivingJar's test service is ready before the unpark.** On 24 December it isn't deployed yet, and it needs the owner's Stripe test keys. If it isn't ready, the unpark goes ahead without it, and giving moves to the phone proof, which needs it anyway. Staging never waits for GivingJar while it costs money. | Leave giving to the phone proof from the start.                                                                          |
| D5  | How long is staging up?                 | **Target 8 hours, hard stop 24 hours.** At USD 0.0468 an hour that is about USD 0.37, and USD 1.12 at the hard stop. Unfinished checks don't extend it: they become open items.                                                                                                                                                                 | A 48-hour hard stop, as in earlier proofs (USD 2.25).                                                                    |

## Scope

In:

1. **The local rehearsal gains what staging has**: parish app addresses, the member's sign-in email, list email into the local mail sink, a parish website address, and a stand-in for GivingJar and its Connect webhook.
2. **Seven new journeys**, listed under Behaviour, and one more check in `billing-checkout`: a sign-up that carries the setup fee (A6a). They run in `pnpm proof rehearse` and `pnpm proof go`. The old `billing` journey is folded into `billing-readonly`, which opens the same screens as the same person, so 15 journeys run in all.
3. **The test plan** gains `mobile.listing` and `communications.push`, in the local seed and in the runbook's command.
4. **One unpark**: the parked apply, the values the owner puts in, the unpark, the one-offs, `go`, the ops console sitting, and the park.
5. **The runbook's milestone section** for all of this, and the evidence in the pull request.

Out:

- **Anything on a phone**: the staging build of the app, passkeys for parents, Turnstile in an app web view, and everything about push that needs its keys: the switch turned on, the question before publishing, a notification in the app inbox, delivery to a phone (D1). Without keys the service stores the push switch as off, so none of this can be seen here. The app passkey settings and `enable_push` stay off.
- **Showing that the bot check stops bots.** Staging uses Cloudflare's published test key, which passes every token. A19 set its site key for staging, which replaces the line in the guest RSVP spec (2026-12-22) that kept the key unset until the phones. This proof shows only that a write without a token is refused. A real widget comes with the phone proof and with production.
- **Any production apply, switch or value.** Passing this proof lets the owner decide on switches such as Help & Support in production, in their own pull requests.
- **Fixing the product.** See "When a check fails".
- The restore drill, which is quarterly and has its own steps.
- Rows not built yet: the website itself (lane C), paid RSVP, Membership and the rest of lane B.

## Behaviour

### The new journeys

Each one signs in as its own made-up staff user, checks accessibility and sideways scroll on the screens it opens at 1280 and 375 pixels, and writes only made-up data.

| Journey             | What it proves on staging                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Covers                               |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `settings`          | A signed-out visitor to a staff page signs in and lands back on it. Community Info saves an address and a time zone, and an event shows it. The organisation's owner edits this staff user's role, deactivates them (their next request is refused), reactivates and removes them, and sees their last sign-in. Profile: the account name, a changed sign-in email, sign out of all devices. The Dashboard opens with counts.                                                                                                                 | A10a, A14, B2, B2b, B3, B9b          |
| `engagement-public` | A notice is created, pinned and approved. A bulletin's PDF goes into the private bucket, its public copy opens from the files address, and is gone after unpublishing. An event takes a staff RSVP. The app home is saved.                                                                                                                                                                                                                                                                                                                    | A2, A10c, B7, B8                     |
| `forms-public`      | A form with a rule and a file field takes a submission from a saved parish website address, with a real upload into the private bucket. The same submission and the same upload request from another website are refused, and so is a submission without a bot-check token. Staff open the enquiry and its file. A child's submission opens only for a Community Admin after a fresh second factor, and staff then delete it. A public RSVP reaches the event.                                                                                | A19, B9, public RSVP                 |
| `people-children`   | A child is added to a family. Their details show only after View and a fresh second factor, and staff without the role are refused. A family life event is added, deleted and restored. An adult is moved to another family. Contact Details shows the contact's groups and activity.                                                                                                                                                                                                                                                         | B1, B5, B6                           |
| `app-member`        | On the parish's own address, through the routes the app uses: the home, notices, bulletins, events and Mass times; register and sign in with an emailed code; RSVP, My RSVPs and `my-status`; a family member; a certificate request that staff answer with a PDF, which the member opens; an inbox that answers with an empty list; a guest RSVP; delete my account. My children answers that it isn't available, because the passkey settings are off. The member's session is refused on a second parish's address that is itself working. | A10c, A10d1, A10d2, A10d3a to A10d3e |
| `list-email`        | A group is made and given contacts. An announcement to it when a notice is published, and a broadcast to everyone, arrive in the proof inbox with a working unsubscribe link. (A broadcast can't go to a group: A3a left that to announcements.) After unsubscribing, the next one doesn't arrive. A newsletter address gets nothing but the confirmation until it is confirmed. The push switch can't be left on.                                                                                                                            | A3a, A3b, A3c (keys missing), B1     |
| `giving`            | A campaign. A one-time gift from the parish website and a monthly gift from the app's give page, each paid on Stripe's test page. The ledger, core's own emailed receipt and the app's history. A partial refund from the admin, a cancelled monthly gift, and the CSV export. No receipt from Stripe itself.                                                                                                                                                                                                                                 | A11, A10d4                           |

The app routes are called as the app calls them, so no phone or app build is involved. The parish website is a page the harness serves to its own browser under an address in staging's zone. That page never goes on the internet, and the browser still applies the real access rules to it.

After paying, a donor is sent to one return address for each environment (`return_origin` in the giving secret), and GivingJar accepts only addresses on its list. On staging that is core's own API address. So the one-time gift is checked through the public status route and not on the parish's website. Sending a donor back to each parish's own website isn't built yet. It belongs to lane C's donate island (C5), and this chunk adds it to that row.

`list-email` runs early. Staging can send 200 emails a day, and list email waits once 100 have gone out in 24 hours. The rehearsal counts every email a full run sends, and the runbook records that number before the unpark. If it is above 90, the run is trimmed first. A second full run on the same day isn't started without reading the count; `--resume` is used instead.

`go` stops once, before the last two journeys, because they need the owner: a second parish for `app-member`, and for `giving` Stripe's test set-up page and the operator's confirmation that Stripe's own emails are off. The second parish is found by its address, which `go` prints: the run's own community slug with `-two` after it. For Stripe's page, `go` signs in the giving journey's staff user, starts the set-up and opens the page in a visible browser window, only at `connect.stripe.com`. If the set-up is left unfinished, the window opens again. If a part isn't there after 30 minutes, the run carries on and reports that part as `needs set-up`, never as passed.

### The ops console sitting (D3)

In the owner's Chrome. The assistant fills in and clicks, the owner approves each passkey prompt, and staging holds only made-up people:

1. **Operators (A4, A18).** The owner's operator is granted `platform_admin` and `platform_security` by the existing one-off, which the owner runs, and enrols two passkeys. A second, made-up operator is granted `platform_support` from the console, sent a new enrolment link, enrolled, changed to `platform_admin`, and revoked.
2. **A second parish (A5).** Add a second community to the run's own organisation, with the slug that `go` asks for, after `billing-checkout` has put that organisation on its plan. A new community gets the features its organisation's plan has, so the plan must already hold `mobile.listing`. This is the parish `app-member` waits for. List it in the App Registry (A10b). On the run's own parish, confirm that Stripe's own emails are off (A11): core refuses gifts until an operator has. Sign in as the run's owner and change between the two with the community switcher (B2).
3. **A new client (A5).** Create an organisation, its first community and its first owner. Issue the owner's set-up code, and sign in as that owner with it (ADR 0024 O5, ADR 0027).
4. **Modules (A5b).** Turn one off, see the admin hide it, turn it on.
5. **Prices (A6a, A6b), Stripe test mode.** Sync, Tag current Prices, and a special price for the new organisation.
6. **Support (A16).** A request from staff: find it, open it, answer it, see the answer on the staff side, remove text on both sides, close it. The email holds the reference only.
7. **Admin session (A7a).** Start it from the organisation's page, see the banner, and end it. Every people screen, and with it any child's record, stays closed.
8. **Suspend (A5).** Suspend the new community, see it read-only, unsuspend it.
9. **Records of all this (A4, A18).** The directory's billing filter, the organisation's recent operator actions and the audit view show the steps above, with no personal data.
10. **A refund made in Stripe (A11).** After `giving` has finished, refund its second gift in Stripe's test dashboard and see it in the ledger.

### Before the unpark

Nothing here costs money by the hour, and staging isn't up yet.

| Step                                                                                                                                                                                                                         | Who                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `pnpm proof rehearse` passes with all 15 journeys                                                                                                                                                                            | Assistant                                         |
| The parked apply (`docs/runbooks/apply-staging-au.md`, "Before the next unpark"): the new secrets, the browser access rules, the rate caps, the permissions                                                                  | Assistant in the owner's terminal; owner approves |
| Cloudflare's published Turnstile test secret                                                                                                                                                                                 | Assistant prepares the command; owner approves    |
| GivingJar's test service: deployed, one test client, core's API address on its allowed list, the Connect webhook in the Stripe sandbox with exactly the events in `STRIPE_CONNECT_EVENTS` (`apps/api/src/giving-webhook.ts`) | Assistant prepares; owner puts in every key       |
| The `ch-staging-giving` secret                                                                                                                                                                                               | Owner types the values at hidden prompts          |

After the unpark, the owner completes Stripe's test set-up page for the made-up parish, in the window that `go` opens. Stripe asks for identity and bank details there, and its published test values are used.

### When a check fails

- **The harness is wrong:** fix it on this branch, then `--resume`.
- **The product is wrong:** record it. It gets its own `fix/` branch and pull request, and is not fixed here. If it stops other journeys, the owner chooses: merge the fix, publish the new image and apply it in the same unpark, or park and come back.
- **Tenancy, a child's data, a secret, or money is wrong:** stop the run, park, and tell the owner the same day.
- **At the hard stop,** park whatever is unfinished.

The proof passes when every journey and every step of the sitting has a result, `needs set-up` and `left out` count as open items, and each failure has a pull request or a named open item. A chunk whose check failed isn't marked as proven.

## Data

No table, column or migration. All data is made up, is written on staging only, and goes when the database is removed at the park. Files the run puts in staging's buckets are deleted by the journeys, or by the park steps if a journey stopped early.

`state.json` gains the member's session, under the rules it already has: mode 0600, outside the repository, deleted after a clean run, every value registered with the output filter.

## Rules touched

- **Rule 1 (residency):** every service is in `ap-southeast-2`. Stripe and GivingJar get only what ADR 0033 allows, in test mode.
- **Rule 4 (children):** the made-up child checks the rule, and nothing relaxes it. The evidence never shows a child's record.
- **Rule 5:** the report holds journey names, results, counts and paths with ids replaced. It holds no address, link, code or page text. Failure screenshots stay masked.
- **Rule 7:** nothing comes from production. `go` still refuses a production zone.
- **Rule 8:** the owner types GivingJar's key and the webhook secret. The assistant handles only made-up set-up codes and one-time codes on staging (AGENTS.md §6).
- **Local only stays local:** the GivingJar stand-in and the parish addresses answer only on `.localhost` names, and each target refuses the other's payment page.

## Contracts

- No API route, event, permission or entitlement key changes.
- `pnpm proof go`, `rehearse`, `--only` and `--resume` keep their arguments. `go --without giving` is new, for D4: it reports `giving` as `left out`, never as passed.
- `tooling/local-stack` may use the ports that `bindServices` already lets it replace. Three are missing and are added as optional overrides: list email, newsletter email and the check on the daily email limit. A test keeps the service without overrides unchanged. This is the only product file the chunk touches.

## Cost

| Item                                                                        | Cost                                                                                                          |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Staging while it is up                                                      | USD 0.0468 an hour, measured in earlier proofs: about USD 0.37 for 8 hours, USD 1.12 at the 24-hour hard stop |
| Four secrets the parked apply creates (giving, rate limit, Turnstile, push) | USD 1.60 a month, also while parked. Approved in the giving, A19 and A3c specs; this is when they start       |
| One mail alarm resource with two alarms (A3a)                               | About USD 0.20 a month, also while parked                                                                     |
| Email, Stripe test mode, GivingJar's test service                           | Under USD 0.05                                                                                                |

If staging were left up it would cost about USD 34 a month. The same chunk parks it before the pull request merges. No NAT gateway, load balancer or interface endpoint is added.

## Risks

| Risk                                                                                    | What we do                                                                                                                                         |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| The task can't start because a secret is empty                                          | The Turnstile value goes in and is checked before the unpark. `enable_push` stays off.                                                             |
| The parked apply changes more than expected: 17 days of Terraform have not been applied | The plan is read address by address first. Stop if a mail identity, a DNS record, the proof inbox or a bucket is destroyed or replaced.            |
| The email limit is reached and list email waits                                         | `list-email` runs early; the 24-hour count is read before any second full run.                                                                     |
| A journey passes because it checks too little                                           | Each journey has at least one refusal it must see (another website, another parish, no second factor). The plan names the break that must fail it. |
| Many failures at once use up the window                                                 | The rehearsal must be green first. Product failures are recorded, not debugged on staging.                                                         |
| A GivingJar test key ends up in a chat or a log                                         | Hidden prompts only, and the length is checked afterwards. A live key is refused by GivingJar's own checks.                                        |

## Laravel parity

None. This replaces nothing in Laravel.

## Out-of-band

- **Legal:** none. **Architecture:** none. ADRs that say "not verified on the staging hostname" get one dated line each when their check has passed.
- **New subprocessor, vendor or AWS service:** none. GivingJar runs on Cloudflare as ADR 0033 decided.
- **After this proof:** the phone proof, as its own chunk. It needs the owner's Firebase project, the Play signing fingerprint, one iPhone and one Android phone.
