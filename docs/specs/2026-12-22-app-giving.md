# Spec: Giving from the app

Slug: app-giving
Status: approved (2026-12-22, Abdus Salam)
Architecture refs: §1 rules 1, 2, 3, 5 and 8, §12.2.1, §13.6, §14, D7; ADR 0033 (GivingJar holds no personal data), ADR 0039 (member sessions), ADR 0041 (community hostnames)
Roadmap row: A10d4 "Giving from the app" (lane A)

## Problem

The installed Parish Hub app lets a parishioner pick a campaign, give, and see their past gifts. It calls three Laravel paths on the parish's own hostname. Core answers none of them, so on core the Give screen is empty, Donate fails, and My giving shows nothing. The cutover from Laravel waits for this.

## Scope

In:

- The three calls the installed app makes, on community hosts, in Laravel's shapes: `GET mobile-app/campaigns`, `POST mobile-app/donation` and `GET mobile-app/donation-history`.
- A small "give" page on community hosts. It runs the Turnstile check, starts the checkout and sends the donor to Stripe's page.
- Two small return pages on the API hostname that send the donor back to the app.

Out:

- Any change to the app. Version 1.2.1 must work as it is. Improvements for the next release are listed under "For the next app release".
- Cancelling a recurring gift from the app. Laravel has none, and staff can cancel one today.
- Receipts and the yearly statement in the app. Receipts are already emailed.
- The website's donate island (row C5).
- Linking a gift to a contact record.

## Behaviour

Every path below that starts `/mobile-app/` is served at `/api/mobile-app/...` and `/api/v1/mobile-app/...`. The community comes from the host only. Every one of these calls needs `mobile.listing` and `module.giving`: a community with the app listing but without giving is refused as well. An unknown, suspended or unentitled community answers the router's one 404.

### Campaign list

`GET /mobile-app/campaigns`, signed out or in. It answers `200 {"success": true, "data": [...]}`, built from the existing public projection (`readPublicCampaigns`), so only campaigns that take gifts appear: switched on, started and not ended. A campaign that has reached its goal still takes gifts and still appears, as in Laravel.

| Key                | Value                                                                                                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | the campaign's id, a string (Laravel's was a number; the app only turns it into a string)                                                                                                      |
| `title`            | text                                                                                                                                                                                           |
| `description`      | text, never null                                                                                                                                                                               |
| `is_recurring`     | `true` or `false`, from "allow recurring"                                                                                                                                                      |
| `splits`           | a list, `[]` when none. Each is `{name, icon, description}`. `icon` is always null, because core holds a file id and the app shows no icon. `description` is text, or null when there is none. |
| `donation_amounts` | numbers in dollars, from the campaign's preset cents. `[5, 10, 15, 20]` when the campaign sets none, as Laravel's app list does.                                                               |

- The list is empty while the parish can't take gifts (payments not ready, or Stripe's own donor emails not confirmed off). A donor must not fill in a form that can only fail.
- The order is by title, as the projection orders it. The app selects the first one.
- The goal, the amount raised and the dates are not sent. Laravel does not send them either.
- The app's public read limit applies (`mobile_home.read`, 120 a minute per address and community).

### Donate

`POST /mobile-app/donation`, signed out or in. The app sends the donor's typed name, email and phone, the amount in cents, the campaign id in `cause`, `redirect_url`, and `other_data` with the frequency and split amounts.

The call **checks the gift and answers a link. It writes nothing and calls no provider.**

- It reads only `amount`, `cause`, `other_data.is_recurring`, `other_data.frequency`, `other_data.split_details[].name` and `.amount`, and whether `name` is exactly `Anonymous`. The donor's name, email and phone are never stored, logged or passed on. Stripe's page collects the name and email, as it does for the website (ADR 0033).
- **Frequency.** `is_recurring` false, or a missing or null `frequency` with it, is a one-time gift. `is_recurring` true with `weekly`, `monthly` or `yearly` becomes `week`, `month` or `year`. `is_recurring` true with anything else is refused.
- **Splits.** `split_details` may be null, which means no splits.
- **Anonymous.** The app sends the name `Anonymous` when the donor ticks the box, and nothing else marks it. A donor who types that name is treated the same.
- **Limit.** The app's public read limit, as for the list. The call writes nothing, so it needs no tighter one.
- `redirect_url` is ignored. Following an address the caller supplies would be an open redirect.
- A bearer token, if sent, is not read.
- The gift is checked by the website checkout's own rules (`checkCheckout`): the campaign takes gifts, payments are ready, A$1 to A$100,000, recurring only when allowed, and splits that name the campaign's splits and add up.

A gift that passes answers `200 {"status": "success", "url": "<give page>"}`. The answer has **no `donation` key**, as Laravel's has none. The installed app holds code that would send a `donation` object's name, email and amount to a Supabase function before it opens the browser. Laravel never triggers it, and core must not start to.

A gift that fails answers `200 {"status": "failed", "reason": "<message>"}`. The app shows `reason` only for a 200. For any other status it shows "Request failed with status code N". So a refusal the donor can act on is a 200:

| Cause                                                                    | `reason`                                                                     |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| The campaign is unknown, closed or in another community                  | This cause is no longer taking gifts. Please choose another.                 |
| Payments are not ready, or a setting the give page needs is missing      | Giving isn't available right now. Please try again later.                    |
| The amount is out of range                                               | Please enter an amount from $1 to $100,000.                                  |
| Recurring is not allowed for the campaign                                | This cause takes one-time gifts only.                                        |
| `fortnightly`                                                            | Fortnightly gifts aren't available. Please choose weekly, monthly or yearly. |
| Splits are wrong, or the body can't be read, or the frequency is unknown | Please check your gift and try again.                                        |

Too many requests answers the router's 429 and an outage its 503.

### The give page

`GET /api/mobile-app/give?c=<campaign id>&a=<cents>&f=<once|week|month|year>&s=<split index>:<cents>&n=1`, on community hosts. The app opens it in the phone's in-app browser. `s` repeats for each split and is left out when there are none. `n=1` means anonymous.

- The link is built from the community's slug and the configured zone, never from a request header.
- The query holds the campaign, the amount and the frequency. It holds nothing about the donor. The gateway's access log does not record queries, and the service logs only the route pattern.
- The page shows the parish's name, the campaign, the amount with its frequency and any splits, and the words "Taking you to our secure payment page". The names come from the database, never from the query, and are HTML-escaped.
- It shows Turnstile in managed mode. When the check passes, the page posts the gift and the token to the checkout call below and goes to the address it answers. The donor taps nothing unless Cloudflare asks them to.
- On an error the page shows a message. A refused gift gets no "Try again", because trying again can't help. Every other error has a "Try again" button that repeats the check. The words are the ones in the table above for a refused gift, "Repeating gifts aren't available for this parish yet. Please give once." when the provider can't take a recurring gift, and "Please check your gift and try again." for a link that can't be read. For a failed Turnstile check they are "Please complete the check and try again.", for too many requests "Too many requests. Please try again shortly.", and for a provider failure, an outage or no connection "We couldn't open the payment page. You haven't been charged. Please try again." It also has a "Return to the app" link (`parishhub://give?status=failed`).
- The app's public read limit applies, and the gift is checked again before the page is served. A gift that no longer passes shows its message from the table above and the return link, with no Turnstile.
- Headers are those of the guest check page (`no-store`, `nosniff`, `no-referrer`), with this Content Security Policy and a fresh nonce on every request:

  `default-src 'none'; script-src 'nonce-<n>' 'strict-dynamic' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; style-src 'nonce-<n>'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`

  The only difference from the guest check page is `connect-src 'self'`, for the checkout call.

- When the page itself can't load, the donor sees a page and not JSON: status 429 at the read limit and 503 in an outage, with the words above, "Try again" and "Return to the app". "Try again" is built from the parsed gift, never from the query as it was sent.
- A donor who goes back from Stripe's page may see the page restored from the browser's cache. It then says "We couldn't confirm this gift. If you paid, your receipt will arrive by email." with "Try again" only, and starts nothing by itself.
- It meets WCAG 2.2 AA, and so do the return pages: a page language, a title, a heading, a status region that announces changes, visible focus, 44-pixel targets, and a layout that works at 320 pixels.

### Starting the checkout

`POST /mobile-app/give/checkout`, on community hosts. JSON only, with exactly `campaign`, `amount_cents`, `frequency`, `splits` (name and cents, as the website sends them), `anonymous` and `turnstile_token`. There is no community field, because the host names it. The names are the ones the page showed. Only the page turns the link's indexes into names, once, so a parish that reorders its splits in the meantime can't move a gift to another one, and a renamed or removed split is refused.

It runs the website checkout's steps in the same order through one shared function: Turnstile, community and entitlement, the limit of 10 a minute per address and community (one count shared with the website), the pending rows, then GivingJar. It answers `201 {"url": "<Stripe's page>"}`, or `{"message": "..."}` with the website's status codes and the words the page shows. The website's own route keeps its `{"error": "<code>"}` answers.

The gift is an ordinary donation linked to its campaign, so it counts in the campaign's total. Laravel's app gifts never did.

### Coming back

GivingJar accepts only return addresses on an exact list of origins, with no wildcard. A page on each parish's hostname can't be listed, so both return pages are on the API hostname only, and any other hostname answers 404:

- `GET /v1/public/giving/app-done/{community}?session_id=...`
- `GET /v1/public/giving/app-cancelled/{community}`

Each is a small HTML page with the guest check page's headers and this policy:

`default-src 'none'; script-src 'nonce-<n>'; style-src 'nonce-<n>'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`

Names are HTML-escaped, as on the give page. Neither page has its own limit. The website's thank-you read has none either, a session id can't be guessed, and an unknown one costs one indexed read.

- **Done** looks the gift up by its session id in that community, as the website's thank-you does. When its status there is `pending` or `paid`, it shows "Thank you for your gift", the amount and the campaign (left out when there is no title), then opens `parishhub://give?status=success`. The app shows its own thank-you. When it is not found, or its status is `failed` (which covers an expired one), it shows "We couldn't confirm this gift. If you paid, your receipt will arrive by email." and "Close this page to go back to the app." It does not report success, and it has no link to the app: the app would answer `failed` with "Your gift didn't go through" and "Try again", and a donor who had paid could pay twice. The app ignores a link with any other status and leaves the browser open.
- **Cancelled** shows "Your gift was not made" and opens `parishhub://give?status=failed`.
- The thank-you and the cancelled page have a "Return to the app" button, because some phones block an automatic move to an app.
- A community that is unknown or has no giving gets the "couldn't confirm" or the cancelled page with status 404, so a donor never sees a blank page.
- The app address is a fixed constant. Nothing in the request changes it.

A donor who closes the browser without using a link returns to the app's donate form, with the gift still filled in and no message. That is what happens today, and an installed app can't be made to do more. The receipt email is what confirms a gift.

The page never decides that a gift is paid. Only Stripe's signed webhook does, as today.

### Donation history

`GET /mobile-app/donation-history`, with a member session for this community. The query's `email` is ignored, as it is for My RSVPs.

- The gifts are those whose donor email matches the address the member signs in with, by the ledger's existing blind index, in this community only. That address was proved by an email code. The contact record's email is not used, because staff can edit it.
- An anonymous gift is shown to the person who made it.
- Pending, failed and expired gifts have no donor email, so they never appear. Deleted gifts are left out.
- Newest first, at most 500.

It answers `200 {"status": "success", "data": {"history": [...], "stats": {"currentYear": n, "lastYear": n}}}`.

| Key                                                           | Value                                                                                                                      |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                          | the donation's id, a string                                                                                                |
| `cause`                                                       | the campaign's title, or "Deleted campaign"                                                                                |
| `amount`                                                      | cents, a whole number, after any part refund. A fully refunded gift shows its original amount.                             |
| `currency`                                                    | `aud`                                                                                                                      |
| `payment_type`                                                | `one_time` or `recurring`                                                                                                  |
| `status`                                                      | `completed` for paid and partly refunded, `refunded` for refunded and a lost dispute, `processing` for review and disputed |
| `donated_at`                                                  | when it was paid, ISO 8601 in UTC with six decimal places, as Laravel writes it                                            |
| `name`, `email`, `phone`, `donation_categories`, `other_data` | null. The app reads none of them, and Laravel's `other_data` carried the payment provider's raw payload.                   |

`stats` are in dollars, as numbers, and are never null. They add up `completed` gifts after refunds, by calendar year in the parish's time zone, over every gift and not only the 500 listed.

A missing, expired or other-community session answers `401 {"message": "Unauthenticated."}`, and a deactivated member 403, as the other member calls do. The limit is 30 reads a minute per account and community.

App versions 1.1.0 and earlier send no session, so they show "No giving history found". Laravel already refuses them today, so nothing changes for them.

## Data

No new table, column, index or migration.

- `donor_email_bidx` (confidential, blind) is used for an equality match, which is what it is for (§12.2.1). `donations_email_idx` covers it.
- No donor name or email is decrypted by any call in this chunk. The member's own sign-in address is opened in `core/identity` to compute the index, and is not logged or returned.
- The Turnstile check sends Cloudflare the token and the secret only, as on the website.

## Rules touched

- **Entitlements:** `mobile.listing` and `module.giving`, both existing. `giving.one_off` and `giving.recurring` are not enforced on the website checkout and are not enforced here.
- **Permissions:** none. No staff route changes.
- **Residency (rule 1):** nothing new leaves Australia. GivingJar receives references, amounts, ids and URLs only. The answer to the donation call does not set off the app's unused Supabase code.
- **Rule 5:** no personal data in a URL that core builds or in a log. The installed app still puts the member's email in the history query; core never reads or logs it.
- **Security-relevant settings the plan pins with a test:**
  1. The history identity is the session's account, never the query's email.
  2. The history is one community's, from the host.
  3. The donation answer has no `donation` key.
  4. The donor's name, email and phone reach no row, log line or provider call.
  5. `redirect_url` changes nothing.
  6. The checkout call takes no gift without a passed Turnstile check.
  7. The app and website checkouts share one limit count.
  8. Names on the give page are escaped, and both policies are exact.
  9. The done page reports success only for a gift found in that community that has not failed.
  10. The app list uses the public projection's allow-list, so an inactive campaign never appears, even one that has reached its goal.
  11. Every call needs `module.giving` as well as `mobile.listing`.

## Contracts

Zod schemas in `packages/contracts/src/giving.ts` for the checkout body. New routes: five compat paths, each in two versions (10 routes), and two pages on the API hostname. The gate gains the two return patterns by name, each with one UUID as its last segment. No event, port, manifest key, island or collection changes. The `giving.campaigns` collection keeps its shape.

The website's `POST /v1/public/giving/checkouts` keeps its behaviour. Its steps move into the shared function.

## Risks

- **Card testing and junk rows.** The donation call writes nothing, so it can't be used to fill the ledger. Only the checkout call writes, behind Turnstile and the shared limit. Pending rows expire after 24 hours.
- **A crafted give link.** Anyone can write a link with any amount. It can name only a real, open campaign of that parish, and the donor still sees the amount here and again on Stripe's page before paying.
- **Seeing another person's gifts.** A family that shares one email address sees the gifts made with it. The same address already receives the receipts.
- **A gift that doesn't show.** If a donor types a different email on Stripe's page, the gift isn't in their app history. The receipt still arrives. The alternative is to hold the donor's typed details before payment or send them to the provider, which ADR 0033 rejects.
- **The donor types their name and email twice**, once in the app and once on Stripe's page. The next app release removes the app's fields.
- **Paying twice.** A donor who closes the browser after paying sees the form again and may repeat the gift. The "Thank you" page and the receipt email reduce this, and staff can refund.
- **The webhook is late.** The done page says thank you when the gift is still pending, because Stripe returns the donor there only after its page completes. The history shows it once the webhook arrives.
- **A phone blocks the move back to the app.** Both pages have a button.
- **In-app browser.** Whether Turnstile passes and the app link opens inside the iOS and Android in-app browser is proved on real phones in the milestone proof.

## Laravel parity

| Laravel                                                                                  | Decision                                                                                                                                                    |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Campaign list: fields, public access, preset fallback 5, 10, 15, 20                      | **Kept.** Ids are strings.                                                                                                                                  |
| Campaigns that reached their goal still listed                                           | **Kept.**                                                                                                                                                   |
| Campaign list order, newest first                                                        | **Changed**: by title, as the public projection orders it.                                                                                                  |
| Ended and not-yet-started campaigns listed                                               | **Changed**: left out, as decided for the website (Giving spec, 2026-12-14).                                                                                |
| Donation: signed out or in, one-time and recurring, splits, anonymous                    | **Kept.**                                                                                                                                                   |
| Smallest gift $0.01, no largest                                                          | **Changed**: A$1 to A$100,000 (Giving spec).                                                                                                                |
| Currency US dollars                                                                      | **Changed**: Australian dollars (Giving spec). The app shows `$` for both.                                                                                  |
| Six donation calls a minute per address                                                  | **Changed**: the call that writes, starting the checkout, allows 10 a minute per address and community, shared with the website.                            |
| Recurring choices charged once                                                           | **Changed**: weekly, monthly and yearly really recur.                                                                                                       |
| Fortnightly offered by the app                                                           | **Changed**: refused with a clear message. Fortnightly was dropped on 2026-12-14. The next app release removes the choice.                                  |
| App gifts not counted in the campaign's total                                            | **Changed**: counted.                                                                                                                                       |
| Donor name, email and phone taken from the app                                           | **Changed**: Stripe's page collects name and email. Phone is not kept (Giving spec).                                                                        |
| Donor email in GivingJar's payment description                                           | **Dropped** (rule 5, ADR 0033).                                                                                                                             |
| 500 with GivingJar's raw error text                                                      | **Changed**: a plain message, with no provider text.                                                                                                        |
| Straight to the payment page                                                             | **Changed**: the give page comes first, for the Turnstile check.                                                                                            |
| Return pages that have no route in Laravel                                               | **Changed**: real pages that lead back to the app.                                                                                                          |
| History: by the account's email, `currentYear` and `lastYear` in dollars, session needed | **Kept**, except that years follow the parish's time zone. Laravel's follow UTC, which puts a gift made on New Year's morning in Australia in the old year. |
| History: pending and failed gifts listed                                                 | **Changed**: only gifts that were paid at some point.                                                                                                       |
| `GET mobile-app/donations`, a second name for the history                                | **Dropped**: no released app version calls it.                                                                                                              |
| `POST mobile-app/donate`, which records a gift with no payment                           | **Dropped** (decided 2026-12-14).                                                                                                                           |
| `POST mobile-app/donation/webhook`                                                       | **Dropped**: replaced by Stripe's signed webhook.                                                                                                           |

## For the next app release

Added to row A10d3f:

- Remove Fortnightly, and the name, email and phone fields.
- Remove the Supabase call.
- Show a loading state and an error state on the campaign list.

## Cost

No new AWS resource and no new monthly cost.

## Out-of-band

- **Architecture:** §13.6 and §14 are updated in the same pull request. No ADR: ADR 0033 and ADR 0041 already hold the decisions.
- **Subprocessor:** none new.
- **GivingJar setting:** the API hostname's origin must be on GivingJar's allowed list for core's client, on test and on live. Without it GivingJar refuses the checkout and the donor sees "Giving isn't available right now". This is a setting, not a code change.
- **Turnstile setting:** the widget must list the community-host zone, as guest RSVP already needs.
- **Staging proof:** the next milestone proof, on one iPhone and one Android phone, with a Stripe test card: a one-time gift, a monthly gift, a cancelled gift, and the history.
