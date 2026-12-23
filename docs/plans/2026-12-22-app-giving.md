# Plan: Giving from the app

Spec: docs/specs/2026-12-22-app-giving.md
Status: approved (2026-12-22, Abdus Salam)

Seven tasks, one commit each, each with its test first. There is no migration, no Terraform change and no new dependency. Database tests share one local database, so they run one at a time.

## Task 1: the giving module's two reads

- **Files:** `modules/features/giving/infrastructure/donor-history.ts` (new), `modules/features/giving/infrastructure/payments.ts`, `modules/features/giving/domain/donor-history.ts` (new), `modules/features/giving/public/index.ts`, and their tests.
- **Donor history.** `readDonorHistoryIn(tx, scope, { emailBidx, timeZone, now, limit })` returns the gifts and the two year totals. It filters on organisation, community, `donor_email_bidx` and `deleted_at is null`, and on payment status `paid`, `review`, `disputed` or `dispute_lost`. The date is `coalesce(settled_at, created_at)`. It never selects `donor_name` or `donor_email`. The totals are summed in SQL over every match, by calendar year in `timeZone`.
- **Mapping** to the app's `completed`, `refunded` and `processing`, and to the amount shown, is a pure function in `domain/`, built on `donationStatus`.
- **Check without writing.** `checkGift(scope, input)` runs the same campaign, settings and `checkCheckout` steps as `openCheckout` and returns the campaign title and split names, or throws `CheckoutRefusal`. `openCheckout` uses the same internal function, so the rules can't drift. `paymentsReady(scope, stripeEmailsOff)` answers the campaign list's question. `readPublicCampaigns`, `checkGift` and `paymentsReady` each get an `...In(tx, scope, ...)` form, because `servePublicRead` runs its work inside its own transaction. The existing `readPublicCampaigns` calls the new form.
- **Tests:** each status and a part refund; anonymous gift included; deleted, pending, failed and expired left out; another donor, another community and another organisation left out; a gift either side of midnight on 1 January in the parish's zone; totals beyond the list limit; `checkGift` gives each refusal and writes no row.
- **Must not break:** rule 2 (scope set per transaction) and rule 3 (equality on the blind index only).

## Task 2: one checkout for the website and the app

- **Files:** `apps/api/src/giving-checkout.ts` (new), `apps/api/src/giving-checkout-routes.ts`, and their tests.
- `startGivingCheckout(deps, input)` holds today's steps in today's order: Turnstile, community and entitlement, the limit, `openCheckout`, the provider call, `attachSession`, and `markFailed` on an error. It takes the full success and cancel addresses and returns a result kind, never a `Response`. The website route parses, calls it and maps the result.
- **Tests:** the website route's existing tests pass unchanged. That is the proof that its behaviour did not move. New unit tests cover each result kind.
- **Must not break:** ADR 0033 (no donor field in a provider call).

## Task 3: the campaign list and the donation call

- **Files:** `apps/api/src/compat/giving-routes.ts` (new), `apps/api/src/index.ts`, `apps/api/src/index.test.ts` (route count and billing map), `apps/api/src/__snapshots__/production-routes.txt`, and an integration test.
- The list and the donation call as the spec writes them, over `servePublicRead`. That helper checks `mobile.listing` only, so the work also calls `entitledIn` for `module.giving` and returns null without it, which gives the uniform 404. One helper in this file does that for the list, the donation call and the give page. Then `readPublicCampaignsIn`, `paymentsReadyIn` and `checkGiftIn`. Whether Stripe's donor emails are off is in the platform schema, which the app role can't read, so it is read first in its own platform checkout (`findGivingAccountByCommunity`), as the website route does. The helper fixes one instant and passes it as `now` to `servePublicRead` and to `entitledIn`. `servePublicRead` turns any error thrown in its work into a 503, so the work catches `CheckoutRefusal` and returns it as a value, which the route maps to the spec's words. The give link is built from the community's slug and the configured zone.
- **Tests:** the exact JSON for a campaign with and without splits, presets and recurring; `[]` when payments are not ready; every refusal's status and words; the exact body the app sends (copied from its `submitDonation`) for one-time (`frequency: null`, `split_details: null`), weekly, monthly, yearly, fortnightly, split and anonymous gifts, with the link's `f` checked for each; a community with `mobile.listing` but not `module.giving` gets the uniform 404 from both; an inactive campaign that has reached its goal is left out, and an active one that has is listed; no row is written; both path versions; the uniform 404.

## Task 4: the give page and its checkout call

- **Files:** `apps/api/src/compat/give-page.ts` (new), `apps/api/src/compat/giving-routes.ts`, `packages/contracts/src/giving.ts`, the route count and snapshot, and tests.
- The page maps the link's split indexes to names through the campaign, once; an index out of range or repeated is a refused gift. The page builder takes the names, amounts, site key and nonce, and escapes every name with one shared `escapeHtml`. The gift reaches the script as a JSON block with `<` escaped, never by joining strings.
- `POST /api/mobile-app/give/checkout` (and its `/api/v1` form) parses the strict body, which carries the split names the page showed, and calls `startGivingCheckout` with the return pages' addresses.
- **Tests:** the exact policy and headers; a title holding `<script>`, quotes and `</script>` stays text; a bad query shows the message page; a refused gift is a message and not a 503; `recurring_not_available` has its words; Turnstile failed, unavailable and passed; the shared limit; splits reordered after the page loaded keep their names, and a renamed one is refused; the provider called with the two exact return addresses.
- **By eye:** screenshots at 320, 375 and 1280 pixels of the waiting, error and refused states, from the local stack.

## Task 5: the return pages

- **Files:** `apps/api/src/giving-return-routes.ts` (new), `apps/api/src/gate.ts` and its tests, `apps/api/src/index.ts`, the route count and snapshot, and tests.
- Two GET routes on the API hostname only. Each handler checks the presented hostname first and answers a bare 404 on any other, as the website's checkout routes do, because the gate also serves tenant routes on the auth and webhook hostnames. The app address is a constant.
- **Gate.** Outside the compat routes, the gate matches one pattern with a path value, `PUBLIC_CHECKOUT_READ`. The two return patterns join it in a fixed list of three, used in both places that name it today: the route assertion that refuses `{` in a non-compat pattern, and `patternMatches`. Each matches exactly one last segment, and for the two new ones `patternMatches` also requires that segment to be a UUID. No general path values are added. GivingJar allows no query but `session_id`, so the community has to be in the path.
- **Tests:** a title holding `<script>` stays text; a gift with no title; an expired gift does not report success; the gate refuses a missing, extra or non-UUID segment and still matches the checkout read as before; a paid and a pending gift report success; a failed gift, an unknown session and another community's session do not; other hostnames answer 404; the exact policy; a query parameter that tries to change the address changes nothing.
- **By eye:** screenshots at 320 and 375 pixels of all three states.

## Task 6: the donation history

- **Files:** `apps/api/src/member-routes.ts`, `apps/api/src/compat/giving-routes.ts`, the route count and snapshot, and tests.
- `givingHistory` on the member handlers: session, then community and entitlements, then a new limit rule beside the other member rules, `member.giving_history` (30 a minute per account), then `memberAccess` (which already answers a minor or an unlinked account as signed out), then the account's address from `readUserEmails` in the identity role, its index with purpose `giving.donor_email` and the ledger's own normalising, then task 1's read.
- The index is computed with the community's existing key. A community with no key yet answers an empty history and no key is created.
- **Tests:** the exact JSON and types; no gifts gives `[]` and zeros; another address in `?email=` changes nothing; the contact's edited email changes nothing; a session from another community answers 401; a deactivated member 403; a member who is a minor 401; the limit; an address with capitals and spaces matches the ledger's index.

## Task 7: documents and the catalogue

- **Files:** `architecture.md` (§13.6 paths served and not yet served, §14 return pages), `docs/roadmap.md`, `docs/work-split.md` (A10d4 done; the A10d3f additions).
- `docs/roadmap.md`: the row "Giving from the app" done, the snapshot current.

## Security pins

The implementer makes each change once, sees the named test fail, restores the source and reports it. The changed tree is never committed.

| #   | Setting                                             | Change that must fail a test                                                                                                              | Task |
| --- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | History identity is the session's account           | Use the query's email when present                                                                                                        | 6    |
| 2   | History is one community's                          | Skip the check that the session belongs to the host's community                                                                           | 6    |
| 3   | No `donation` key in the donation answer            | Add `donation: { id }`                                                                                                                    | 3    |
| 4   | Donor details reach no row, log or provider call    | Log the body's `email` once (a sentinel name, email and phone are used)                                                                   | 3    |
| 5   | `redirect_url` is ignored                           | Put it in the link                                                                                                                        | 3    |
| 6   | No checkout without Turnstile                       | Treat `failed` as passed                                                                                                                  | 4    |
| 7   | One limit count for the website and the app         | Give the app its own key                                                                                                                  | 4    |
| 8   | Names are escaped                                   | Return the title unescaped                                                                                                                | 4    |
| 9   | The done page reports success only for a found gift | Report success when the gift is null                                                                                                      | 5    |
| 10  | An inactive campaign never appears                  | Remove the status check from `takesGifts` (fixture: inactive, goal reached, in the projection's own test, because the query also filters) | 3    |
| 11  | Every call needs `module.giving`                    | Remove the `entitledIn` check                                                                                                             | 3    |

## Rollback

Revert the pull request. There is no migration and no stored state of its own. Gifts already taken are ordinary donations and stay in the ledger.

## Staging

No unpark in this chunk. The milestone proof that covers A10d3a to A10d4 checks it on one iPhone and one Android phone, after the API hostname is added to GivingJar's allowed list for the test client.

## Reviews

Sensitive (payments, tenancy, personal data). The independent check at each gate and the second fresh-context review run on a model different from the author's and the implementers'.
