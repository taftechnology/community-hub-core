# Turnstile set-up for the public writes and the app's guest RSVP

Turnstile is the bot check on the public website's form and RSVP writes and on the app's guest RSVP. The service reads two values: the secret (`turnstile_secret_arn`, a Secrets Manager secret) and, for the app's check page, the public site key (`turnstile_site_key`, a plain setting; a site key is public by design and is never a secret).

## What the app's guest RSVP needs

The app opens `GET /api/mobile-app/guest-check` on the community's own host (`{slug}.<zone>`) in a web view. The page loads Cloudflare's widget with the site key and passes the token to the app, which sends it with `POST /api/mobile-app/events/{id}/guest-rsvp`. Without the site key both answer 503 and nothing is written, so the feature is off until the key is set. Unsetting it is also the first step of the rollback in the plan (`docs/plans/2026-12-22-mobile-guest-rsvp.md`).

## What giving from the app needs

The app's donation call answers a link to `GET /api/mobile-app/give` on the same community host. That page runs the same widget before Stripe's page opens. Without the site key the donation call answers "Giving isn't available right now" and no gift is started. The hostname step below covers both pages.

GivingJar must also accept the page the donor comes back to. Add the API hostname's origin to the allowed return addresses of core's GivingJar client, in test before the staging proof and in live before production. Until then GivingJar refuses the checkout and no gift is taken (architecture §14.5).

## Steps, per environment

1. In the Cloudflare dashboard, open the Turnstile widget for the environment (or create one: managed mode, no pre-clearance).
2. Add the community-host zone to the widget's hostnames. The web view's page is served from `{slug}.<zone>`, so the zone (`COMMUNITY_HOST_ZONE`) must be listed, with its subdomains. The widget stops working on a host that is not listed.
3. Put the widget's site key in the environment's Terraform variable file as `turnstile_site_key`, and the secret in the secret named by `turnstile_secret_arn`. Never put the secret in a variable file, a commit or a chat.
4. The project owner (or their assistant under AGENTS.md section 6) applies the change. The task takes the key as the `TURNSTILE_SITE_KEY` setting. A key with a character other than a letter, digit, `_` or `-`, or longer than 64, stops the service from starting.
5. Open the check page in an iOS and an Android web view and confirm the widget solves.

## Staging only: Cloudflare's published test keys

On staging, and only on staging, use Cloudflare's published Turnstile test keys instead of a real widget: a test site key and its matching test secret that always pass (or always fail, for the refusal check). They accept any token and show nothing a person can solve, so they must never be set in production. Read the current values on Cloudflare's Turnstile "testing" page; they are public, and they are not secrets of ours.
