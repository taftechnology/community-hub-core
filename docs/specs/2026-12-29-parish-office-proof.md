# Spec: Parish office staging proof

Slug: parish-office-proof
Status: approved (2026-12-29, Abdus Salam)
Architecture refs: §1 rules 1, 4, 5, 7 and 8, §12.3, §14.5, §23.1; ADR 0025, 0033, 0049, 0050, 0051
Work split: lane A, "Milestone staging proofs"
Sensitive: yes (authentication, payments, restricted files, children's photos), so it has the full plan and a second review

## Problem

The last staging proof ran on 26 December 2026. Eleven chunks have merged since. Each says "covered by the next milestone proof":

| Pull request | What it brought                                          |
| ------------ | -------------------------------------------------------- |
| 184, 185     | Passkey names; staff stay signed in while they work      |
| 186, 188     | Event pictures; photos on life events                    |
| 187          | A set-up code for every two-factor reset and invitation  |
| 192          | A contact's family, forms and newsletter sign-up         |
| 193, 194     | Records; Volunteers                                      |
| 195, 196     | Membership and the parish shop, both with online payment |
| 180 to 182   | Fixes from the last proof, not seen on staging since     |
| 198          | A new client's first day (merged on 30 December)         |

None has met real S3, real email, real Stripe or the hosted admin's content policy. Giving was left out last time, because GivingJar's test service didn't exist. It still doesn't, so no payment of any kind has ever run on staging.

## Owner decisions

| #   | Question                                    | Recommendation                                                                                                                                                                                                                                                         | Alternative                                                    |
| --- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| D1  | Are payments part of this proof?            | **Yes, if GivingJar's test service is ready before the unpark.** Gifts, memberships and the shop all wait on it. The assistant prepares each step and the owner does it (below). If it isn't ready, the proof runs without payments, and they move to the phone proof. | Leave payments to the phone proof from the start.              |
| D2  | How are the new screens checked?            | **By six new automated journeys, rehearsed locally first,** as last time. Later proofs run them again.                                                                                                                                                                 | By hand: no code to write, but all of it again at every proof. |
| D3  | What is checked by hand in the ops console? | **Only what changed: ten steps.** The other steps passed last time, or failed on faults that are still open and listed under Out.                                                                                                                                      | All ten steps again, and the support reset.                    |
| D4  | How long is staging up?                     | **Target 6 hours, hard stop 24.** At USD 0.0468 an hour that is about USD 0.28, and USD 1.12 at the hard stop.                                                                                                                                                         | A shorter hard stop, with more left open.                      |

## Scope

In:

1. Six new journeys, and additions to three that exist.
2. The local rehearsal gets the four new modules in its plan, their switches on, and real reminder and receipt emails into its mail sink.
3. GivingJar's test service: the assistant prepares, the owner does each step.
4. One unpark, the one-offs, `go`, the ops console sitting, and the park.
5. The runbook's milestone section and the evidence in the pull request.

Out:

- Anything on a phone: push, passkeys and Turnstile in the app. The phone proof keeps them.
- The shop, membership and donation pages of a parish website. Lane C builds them (C3, C5). Here a made-up website calls the same public routes from a real browser.
- Any production apply, switch or value. Fixing the product: see "When a check fails".
- The refund that waits a day (`old-refund-retry`). Its tests move the clock, and staging can't.
- Emails that need days to pass: a membership that has expired and a volunteer check that has run out. Tests cover them.

## Behaviour

### New journeys

Each signs in as its own made-up staff user, checks accessibility and sideways scroll at 1280 and 375 pixels, and must see at least one refusal.

| Journey      | What it proves on staging                                                                                                                                                                                                                                                                                                                  | Must be refused                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth-reset` | A colleague has an authenticator app and a passkey, named by their own email address. They remove one in Settings, Security and make new backup codes. An Organisation Admin then resets their two-factor, and they set it up again with the code shown once.                                                                              | Set-up without the code; a backup code from before the new ones; removing the last factor                                                                 |
| `pictures`   | An event takes a banner and two pictures, through real uploads. The hosted admin shows them from the private bucket, and the banner's public copy opens from the files address. (No public address serves an event's other pictures yet, so those are checked in the admin.) A life event takes a photo with the "no children" box ticked. | Saving without the box; the public copy after unpublishing, within the time the product promises; a life event photo without a sign-in                    |
| `office`     | A record with a document that is due today, its status and its reminder email. A volunteer with a check that ends in 20 days, its document, approval, and the reminder email, which names nobody.                                                                                                                                          | A document without the "no child's details" tick; approval without a current check; a child as a volunteer; both screens for staff who can manage neither |
| `membership` | A plan, a member with a number, the welcome email with the community's own text, the log and Renew.                                                                                                                                                                                                                                        | A child as a member; the same plan twice for one person, when staff add it                                                                                |
| `shop`       | A category and a product with a picture. The parish website's product list shows it, and the picture opens from the files address.                                                                                                                                                                                                         | The product once it is hidden; an order while the shop can't take payments                                                                                |
| `payments`   | From the parish website: join and pay by card, and buy two products. Each is paid on Stripe's test page. The membership becomes active and the order becomes New. Both receipts arrive. A staff user turns on "Tell me about new orders" first, and gets the alert. Staff refund part of the order, then the rest, after a second factor.  | An order from a website that isn't saved; a refund without a fresh second factor                                                                          |

`payments` runs right after `giving` and needs the same set-up. Both run before the People and Engagement journeys, while few emails have gone out.

### Additions to journeys that exist

- `forms-public` runs again, since printing is fixed. It also checks printing an enquiry, an event banner's preview, and a file upload on the public form.
- `people-contacts` checks a contact's family line, the forms they sent and their newsletter sign-up.
- `billing-readonly` shows a new client's first day (added on 30 December, when `new-client-readiness` merged): the Dashboard names the parish and says to choose a plan, and the menu lists no module. `billing-checkout` then sees the menu come back.
- `auth-invite-passkey` already accepts an invitation with its code. It gains the refusal without the code, and with a wrong one.

### The ops console sitting (D3)

In the owner's Chrome, about an hour. The assistant fills in and clicks; the owner approves each passkey prompt.

1. The owner runs the operator one-off and enrols. The passkey is named by the operator, never by an email address.
2. Add a second parish with the slug `go` asks for. **The number of parishes billed in Stripe goes from 1 to 2.**
3. List it in the App Registry. Its link uses staging's address.
4. Confirm that Stripe's own emails are off for the run's parish.
5. Send a second operator a new enrolment link. The Audit page names the right person.
6. Reset a made-up staff user's two-factor from the support screen. The code is shown once, and they can't set up again without it.
7. Refund a gift in Stripe's own test dashboard, and see it in the ledger.
8. Keep one staff tab in use for more than 15 minutes. It stays signed in.
9. Create a made-up client that pays by invoice, change it to card, and give it a special price before it has a plan. The email arrives in the proof inbox. (Added on 30 December.)
10. Suspend that client's parish. Its owner still sees everything, and no button that saves. (Added on 30 December.)

### Before the unpark

Nothing here costs money by the hour.

| Step                                                                                                                                                                                                                                                                              | Who                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `pnpm proof rehearse` passes twice in a row with all 21 journeys                                                                                                                                                                                                                  | Assistant                                  |
| GivingJar's first deployment, from its `main` with its pull requests 4 and 5 in it, by its own runbook, steps 2 to 8 in test mode: a database, a web address in Allen's Cloudflare account, the sign-in rule for its dashboard, a restricted Stripe **test** key, then the deploy | Owner, with each command and page prepared |
| One test client in GivingJar for core, with staging's API address on its list                                                                                                                                                                                                     | Owner                                      |
| A Connect webhook in GivingJar's Stripe sandbox, with exactly the events in `STRIPE_CONNECT_EVENTS`                                                                                                                                                                               | Owner                                      |
| The `ch-staging-giving` secret, which is empty today                                                                                                                                                                                                                              | Owner types the values at hidden prompts   |

GivingJar's runbook also says to replace the old leaked live keys (its step 1). That isn't needed for a test, and stays the owner's before any live payment.

After the unpark, the owner completes Stripe's test set-up page for the made-up parish in the window that `go` opens.

### When a check fails

As in the last proof. A harness fault is fixed on this branch and resumed. A product fault is recorded and gets its own pull request. If tenancy, a child's data, a secret or money is wrong, the run stops, staging is parked, and the owner is told the same day. At the hard stop, whatever is unfinished is parked and becomes an open item.

The proof passes when every journey and every step has a result, and each failure has a pull request or a named open item.

## Data

No table, column or migration. All data is made up and goes when the database is removed. Files the run uploads are deleted by the journeys, or by the park steps.

## Rules touched

- **Rule 1:** every service is in `ap-southeast-2`. Stripe and GivingJar get only what ADR 0033 allows, in test mode.
- **Rule 4:** the pictures are drawn by the harness and show no person. The made-up child is used only to see refusals.
- **Rules 5 and 8:** the report holds names of journeys, results and counts. Set-up codes, backup codes and tokens are registered with the output filter. The owner types every key.
- **Rule 7:** `go` still refuses a production zone.

## Contracts

No API route, event, permission or entitlement key changes. `go --without giving` also leaves out `payments`, and reports both as `left out`.

Terraform variables: `membership_payments_enabled` and `shop_payments_enabled` become true in `staging.tfvars`, only if GivingJar is ready. They stay on afterwards, so the next proof has them. Production stays off.

## Cost

| Item                                   | Cost                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------- |
| Staging while it is up                 | USD 0.0468 an hour: about USD 0.28 for 6 hours, USD 1.12 at the hard stop |
| GivingJar's test service on Cloudflare | None expected at this volume; no plan is bought for it                    |
| Email and Stripe test mode             | Under USD 0.05                                                            |

Nothing new is billed by the month. The same chunk parks staging before its pull request merges.

## Risks

| Risk                                                                                                                    | What we do                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Membership emails, the shop's staff alert and news wait once 100 emails have gone out in 24 hours, and AWS stops at 200 | The journeys that need those emails run early: `office`, `list-email`, `membership`, `shop`, `giving`, `payments`, then the rest. The rehearsal fails above 80 emails at the end of `payments`, or 140 for a full run. `go` prints AWS's 24-hour count before `payments`, also after a resume. |
| Reminders go only from 8:00 in the community's time zone, to everyone with the permission                               | The journey sets a time zone in which it is already past 8:00. The rehearsal counts every recipient.                                                                                                                                                                                           |
| An invitation or reset during a deploy meets an older task (ADR 0050)                                                   | The database starts empty and only one version runs. If a fix is deployed mid-run, no reset or invitation is made until every task runs it.                                                                                                                                                    |
| GivingJar's first deployment takes longer than planned                                                                  | It is done while staging is off. The unpark doesn't wait for it (D1).                                                                                                                                                                                                                          |
| A journey passes because it checks too little                                                                           | Every refusal in the table has a test in which the answer is flipped and the journey must fail.                                                                                                                                                                                                |

## Laravel parity

None. This replaces nothing in Laravel.

## Out-of-band

- No new vendor, AWS service or architecture change. GivingJar on Cloudflare was decided in ADR 0033.
- ADRs 0049, 0050 and 0051 get a dated line when their check has passed.
- Still open before production, and not settled by this proof: a lawyer and an accountant on memberships, the shop and the volunteer check records.
