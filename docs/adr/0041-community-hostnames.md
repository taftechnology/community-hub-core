# ADR 0041: Community hostnames and the mobile compatibility router

- Status: accepted (2026-12-18, Abdus Salam)
- Date: 2026-12-17
- Spec: docs/specs/2026-12-17-mobile-compat-router.md
- Amended by: [ADR 0045](0045-a-parents-second-step.md) (2026-12-22): point 3, the directory host also serves two public files under `/.well-known/`

## Context

The installed Parish Hub app calls each parish at `https://{slug}.communityhub.one/api/...` with Laravel's paths and shapes. The community is never in the request: each Laravel install serves one parish, picked by hostname. The app reads that address from the directory's `site_url`, which core already returns (A10b, ADR 0038). The app cannot be changed for parishes that already have it installed.

Core serves four regional hostnames (`au.api`, `auth.au`, `webhooks.au`, `ops.au`) on one regional API Gateway in `ap-southeast-2`. Its routes take a community id in the body or the query (ADR 0009, ADR 0039). Cloudflare is not in front of any personal data (ADR 0009). The `api-au-hostname` design that put a Cloudflare Worker in front was superseded.

## Decision

1. Every community gets a **community host** `{slug}.<zone>` through one wildcard custom domain `*.<zone>` on the existing regional API Gateway. The apex `<zone>` is a **directory host**. Both are Route 53 alias records to the regional domain, and both names are on the regional ACM certificate. TLS ends in `ap-southeast-2`. No CDN and no Cloudflare proxy sits in front of them.
2. A community host is exactly one DNS label that is a valid, unreserved community slug. Explicit records win over the wildcard, so `admin`, `www`, `mail`, the four regional names and each Laravel parish's own record keep their targets. A parish moves to core when its explicit record is removed. That is an owner production step with a runbook.
3. The gate gains a third hostname class beside the regional hostnames and the operator hostname. A community host serves only routes marked `compat`, the legacy paths. A directory host serves only `GET /api/v1/communities`. That amends [ADR 0038](0038-app-registry.md) point 9, which allowed that path only on the API hostname. The regional hostnames refuse `compat` routes. No core `/v1` route is reachable on a community host.
4. The **compatibility router** resolves the slug to the community through the tenancy reader. It then calls core's existing handlers and readers with that community's id: A10d1's member routes, A10c's home reads, Forms, and the engagement projections. Those handlers run their own target checks. It translates the answers to Laravel's shapes. It adds no rule of its own: eligibility, limits, sessions, refusals and projections are the mapped routes' rules.
5. A form submitted through the router has no Turnstile token, because a native app cannot solve one. Instead it has a per-address and per-community app limit, as A10d1's register has.
   - It goes through the same submit function as the web form.
   - `under_18` is passed as false, as an unticked box.
   - A date of birth under 18 still makes it a child submission ([ADR 0035](0035-child-form-submissions.md)).
6. The **App Store review account** is one row per mobile app in `identity.review_accounts`. The row holds the demo community, the address index and an HMAC of a fixed code, never the clear values. It is set and disabled by an owner one-off and audited. The one-off refuses unless the community's id and slug agree. A sign-in start for that address on that community's host stores the fixed code's hash and sends no email. It also recreates the demo contact if a reviewer deleted it. Verify is unchanged.

## Consequences

- One certificate and one wildcard domain serve every community, so moving a parish needs no infrastructure change.
- A missing explicit record would send a Laravel parish's whole site to core, which answers 404 off the legacy paths. Production DNS stays unattached until the cutover runbook has listed every Laravel record.
- The gate trusts API Gateway's overwritten host header, `$context.domainName`, for wildcard domains as it does for named ones. The milestone proof checks the value on staging. It did on 2026-12-26, in the milestone proof `day-one-proof`: a parish's own address answered for that parish, and a member of one parish was refused on another's.
- The router is a thin translation layer. When a later app build calls core's `/v1` routes directly, the router can be retired path by path.
- The public reads reuse the website projections (§15.5), so the app shows exactly what a parish publishes, and children never appear.

## Alternatives

- **A Cloudflare proxy or Worker per parish host.** It ends TLS, and carries codes, tokens and form answers, outside Australia. That breaks §1 rule 1 (ADR 0009).
- **One explicit record and custom domain per parish.** That is an apply per cutover and a certificate change per parish. The wildcard does the same with one domain.
- **Changing the app to send the community id.** Installed builds keep calling the old shape for years.
- **Keeping Laravel as a proxy for migrated parishes.** That keeps a server alive, and moves personal data through it, only to forward requests.
