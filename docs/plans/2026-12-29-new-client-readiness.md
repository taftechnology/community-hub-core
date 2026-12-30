# Plan: A new client's first day

Spec: docs/specs/2026-12-29-new-client-readiness.md
Status: approved (2026-12-30, Abdus Salam)
Branch: feat/2026-12-29-new-client-readiness

Sensitive (billing), so the pull request gets a separate second review. Each task is one commit, test first.

**Migration wave:** expand only (0079: two more allowed values in three checks). It runs before the deploy, and the deployed service never writes the new values. **Rollback:** revert the code and leave the migration. A mode an operator has set stays, and the AWS command can change it.

## Tasks

### 1. Change how a client pays: the service

- `modules/core/billing/infrastructure/accounts.ts`: `changeMode(sql, organisationId, mode)`. In one transaction it makes sure the row exists, locks it, and refuses a live subscription (to `invoiced`, with the existing `hasLiveSubscription`), a held Checkout slot, an open special price or price move, and no change. Before that transaction the route closes a held Checkout session with `port.expireCheckoutSession`, as `billing-routes.ts` does, and clears the slot only if it still holds that session. A session that can't be closed, or a `pending:` claim that hasn't lapsed, answers `checkout_open`. `setMode` stays for the command, and the command's guard and this one share one function for "live".
- Migration 0079 and `modules/core/identity`: the kinds `billing_to_card` and `billing_to_invoice`, each check taken from its newest text (0050 for the kinds and the tickets, 0046 or later for the organisation), the schema file and its snapshot, the union and the three sets in `operator.ts` (`PLATFORM_ACTIONS`, `ORGANISATION_TARGET_ACTIONS`, `PLATFORM_TICKET_ACTIONS`), the console's labels and the tests that list every kind.
- `billing-webhook.ts`: a completed Checkout for a client who pays by invoice logs `BILLING_INVOICED_SUBSCRIPTION`.
- `checkout-slot.ts`: `claimCheckoutSlot` takes the slot only while the mode is `self_serve`, so a change to invoice between reading the account and claiming can't be followed by a payment page.
- `special-pricing.ts`: `planKey` for a client with no plan, used for the list price, the row and the notice. The organisation answer gives the plans that can be chosen with their prices, and works out a waiting special price's totals from its own plan. No entitlement is written.
- `apps/api/src/ops-billing-routes.ts` and `packages/contracts`: `mode/set`, through the same writer as `setup-fee-paid` (passkey, ticket, role read again, operator event before the write). `organisations/get` answers for a client with no record.
- Tests: to card and back, for a client with and without a record; each refusal; two changes at once leave one winner; a subscription linked between the read and the lock refuses; an open payment page is closed and the change goes through; a page that was just paid refuses, and the paid subscription links as before; the mode changes between the account read and the claim, and no session is made; a special price for a client with no plan waits, applies when they buy that plan and fails when they buy the other, and leaves their entitlements empty until then; `planKey` is refused for a client who has a plan; a role without the permission; the event is written before the change; the database accepts each new kind only with a ticket and an organisation, and still accepts every older kind.

### 2. A new client's mode at creation

- `opsCommunityCreateBody` and `ops-community-routes.ts`: `billingMode`. A billing function, `setInitialMode`, inserts with `on conflict do nothing`. The route calls it as its own step after the platform rows, as it calls `allocateNewCommunity`, so core/tenancy never writes billing's table.
- Tests: card and invoice; a retry finishes the job, and a mode changed between two attempts stays; an existing client with the field is refused; `state` is `none` for card and `invoiced` for invoice.

### 3. The console's screens

- `apps/ops`: the question on Create, the panel for a client with no record, the Change dialog, and the plan question in the special pricing dialog. The module that lists operator events in words gains the new kind.
- Tests: the dialog's words for both directions, each refusal's words, no button without the permission, axe, focus back to the button.

### 4. The Dashboard and the menu without a plan

- `core/entitlements`: `hasPlan(sql, organisationId, now)`, from the plan and add-on rows and the exceptions that haven't expired (the filter `overview.ts` uses), not from the evaluated keys. `capabilities` answers it, for a support session too.
- `apps/admin/src/people-access.tsx`, `nav.tsx`, `dashboard.tsx`: only an explicit `hasPlan: false` counts. A failed load, or an answer without the field, keeps today's menu. The panel's three texts, and the parish's name in the greeting.
- Tests: no plan hides every module and keeps the rest; a plan with only keys the admin never asks about, a plan with every module switched off, an add-on alone, and a failed load each keep today's menu; the three texts; the greeting with and without a name; a support session.

### 5. One rule for write buttons: the shared part

- `useWritesOff()` in its own file, taken out of `records-writes.ts`, which then uses it. `refusalText(status)` gives the two sentences for 402 and 423. A 402 reads billing again, as today.
- Applied to Bulletins, Notice Board, Events, Mass Times, Broadcast Messages, Forms and Enquiries.
- `write-buttons.test.tsx`: a table of screens, the ones that already follow the rule included, each rendered suspended, read-only and normal. The first two show none of the screen's named write buttons, the third shows them all. A screen missing from the table fails a check that lists the files calling a write.
- Tests per screen: a 423 and a 402 while a form is open keep what was typed and show the right sentence.

### 6. The rest of the screens

- The same for contacts, families, children, status, emergency contacts, life events, certifications, groups, Giving, Users & Roles, invitations, General Settings, the website and app pages and Module Toggles. Where a screen has its own `isReadOnly`, it now comes from the hook.
- The table in `write-buttons.test.tsx` is complete, and its list of exceptions holds only the ones the spec names.

### 7. Documents (assistant)

- ADR 0014's dated line, `docs/runbooks/onboard-client.md` (the question at creation, the Change button, no AWS command), the roadmap's four faults and its snapshot.
- Browser check of the changed screens at desktop and phone width, light and dark, with a suspended community, a read-only one and one without a plan.

## Settings that a test must pin

Each change is made once, seen to fail, and put back.

| Setting                                            | Change that must make a test fail  |
| -------------------------------------------------- | ---------------------------------- |
| A live subscription refuses the change to invoice  | Skip the check under the lock      |
| Creating a client never changes an existing record | Use `on conflict do update`        |
| The change needs billing's edit permission         | Use the view rule                  |
| The event is recorded before the change            | Write the mode first               |
| A failed load keeps today's menu                   | Treat a missing `hasPlan` as false |
| An open payment page stops the change to invoice   | Skip the slot check                |
| A payment can't start after a change to invoice    | Drop the mode from the claim       |
| A special price gives no feature before payment    | Write the plan as well             |
| A suspended community shows no write button        | Leave `suspended` out of the hook  |
| A new screen that writes must follow the rule      | Take one screen out of the table   |

No Terraform change.
