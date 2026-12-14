# ADR 0033: GivingJar holds no personal data

- Status: accepted (2026-12-14, Abdus Salam, project owner)
- Date: 2026-12-14
- Spec: docs/specs/2026-12-14-giving.md
- Plan: docs/plans/2026-12-14-giving.md
- Related: [ADR 0009](0009-personal-data-on-aws.md) (personal data on AWS), [ADR 0014](0014-platform-billing-state.md) (Stripe as a subprocessor for platform billing), [ADR 0017](0017-childrens-data-access.md) (children's data)
- Amends: `architecture.md` §7.3, §9 (Giving row), §14.1 to §14.5

## Context

Architecture §14.5 said "GivingJar is hosted in Australia; a data processing agreement covers donor data". GivingJar now runs on Cloudflare Workers, which are global, and it is not in Australia. The Giving chunk has to take donations from a parish's website, so the question is what, if anything, about a donor GivingJar may hold.

AGENTS.md §1 rule 1 keeps personal data in Australia, with three exceptions: a tenant's own signed-in user, a support operator under a grant, and a named subprocessor that receives only the fields its function needs. Rule 5 keeps personal data out of URLs, logs and traces.

A donor's name and email are personal data. The donor types them, with their card, on Stripe's hosted Checkout page. Core needs the name and email for receipts and the admin's donor list.

## Decision

1. **GivingJar holds no donor personal data.** Core sends GivingJar references, amounts, currency, ids and URLs only. It sends no name, email, phone or customer. A checkout line description is the campaign title, which core limits so it cannot carry personal data (no `@`, no URL, no run of seven or more digits). Metadata on a Stripe object is GivingJar's `{reference, client_ref}` only, where `client_ref` is the community's opaque id.

2. **Stripe is the named subprocessor for the donor's payment details.** The donor enters their name, email and card directly on Stripe's hosted Checkout page. Stripe holds that data outside Australia as a subprocessor, as it already does for platform billing ([ADR 0014](0014-platform-billing-state.md)). Core never sees card data (PCI SAQ-A). GivingJar never receives the payload.

3. **Core stores the donor's name and email in Sydney.** The regional service reads them from the Stripe Connect webhook (`customer_details`) on the Sydney webhooks hostname and stores them as encrypted columns under the community key, with a community-scoped blind index on the email for exact search and distinct-donor counts. The webhook payload is never stored or logged.

4. **The tenant is resolved from the connected account.** The webhook finds the community through `platform.giving_accounts` (connected account id to community), written only by `core/tenancy`. The table is in the `platform` schema, has no `org_id`, and the `app` role has no privilege on it. Tenancy resolves the community's organisation, and core then opens an `app` transaction scoped to that organisation and community. Metadata is not trusted to name the tenant. A reference from another community sent on this account is simply not found under row-level security.

5. **Turnstile.** The public checkout is protected by Cloudflare Turnstile. The browser widget sends the visitor's IP address and browser signals to Cloudflare, as on every Turnstile-protected form the website rows plan. Core's server-side check sends only the token and the secret. Cloudflare is already a named subprocessor for the website (architecture §7.3), so this adds no new subprocessor. Core's rate limit counts requests under a keyed hash of the IP with a 2-minute lifetime, held in the database and never logged.

6. **Residency.** Rule 1 is unchanged. The donor's name and email are stored and processed in `ap-southeast-2`. They leave Australia only to Stripe, which the donor sent them to directly, and to the donor's own signed-in or emailed view. GivingJar's host receives none.

## Consequences

- The data processing agreement line in §14.5 is removed. GivingJar needs no agreement for donor data because it receives none. If GivingJar ever needs a donor field, this ADR is superseded first.
- Core cannot ask GivingJar who a donor is. A refund, a cancel and a payment read go by ids, and a recurring payment's reference comes from GivingJar's payment read, not from donor details.
- Recurring payments arrive before the donor's details can, in either order. The receipt waits in the outbox for up to 24 hours.
- Stripe's own donor emails cannot be turned off by API or by an Express parish. An operator turns them off per parish at go-live and records it in `platform.giving_accounts`, and checkout stays closed until then, so no donor gets two receipts.
- The Turnstile widget discloses the visitor's IP to Cloudflare before the donor reaches Stripe. The privacy notice for a parish's giving page says so.
- If GivingJar's host or a log held a donor's name or email, rule 5 would be broken. Tests send a sentinel name and email through every route and check that no GivingJar request body and no log line carries them.

## Alternatives

- **GivingJar holds donor details in Australia under a data processing agreement.** Rejected: it runs on a global platform, and core needs none of the details from it.
- **Send the donor's name and email to Stripe from core.** Rejected: Checkout collects them itself, and core would then handle details it does not need to.
- **Take the tenant from Stripe metadata.** Rejected: metadata is writable by anything that can create the object, and a wrong community's money is the worst failure here. The connected account is set by Stripe.
