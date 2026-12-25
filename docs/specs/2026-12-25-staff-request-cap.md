# Spec: Room for staff at the gateway

Slug: staff-request-cap
Status: approved (2026-12-25, Abdus Salam)
Architecture refs: §13 (Rate limits row), ADR 0009 (accepted risks), §1 rules 5 and 8
Roadmap row: A20 (lane A, new)

## Problem

API Gateway allows 10 staff write requests a second, in bursts of up to 20, for **all parishes together**. The admin reads its lists with `POST`, so that no personal data is in an address. Opening a screen therefore counts as writing.

Measured on 25 December 2026 in a local rehearsal, `POST` requests sent within 50 milliseconds as each screen opens:

| Dashboard | All Contacts | One contact | Family Records | Events | Forms | Enquiries |
| --------- | ------------ | ----------- | -------------- | ------ | ----- | --------- |
| 10        | 6            | 5           | 5              | 5      | 6     | 7         |

Two people opening the Dashboard in the same moment use the whole burst. A third, in any parish, gets errors in some panels. This shows up as soon as a few parishes work at once. `docs/specs/2026-10-03-personal-data-on-aws.md` said the numbers would be measured again.

The same cap has a second job. `POST /v1/auth/email-otp/start` sends a code to any address typed in. The service limits codes for each address, not for each caller. The gateway cap is what limits how fast someone could make us email many strangers.

## Scope

In:

- Staff routes: 50 requests a second, bursts of 100. That is what reads already have.
- The sign-in routes that anyone can call get caps of their own, at today's 10 and 20: `POST /v1/auth/email-otp/{proxy+}` and `POST /v1/auth/passkey/authenticate/{proxy+}`. The other routes under `/v1/auth/` need a session or a one-use token, so they stay with the staff's. (Narrowed from all of `/v1/auth/` after the independent check: signing out and the fresh second factor would have shared the sign-in cap.)
- `DELETE /api/{proxy+}`, the app's deletes, gets the same low cap. (Added after the security review: they are app calls and would have gone up with the staff's.)
- The service answers 404 to an address that isn't written plainly (added while building, see Behaviour).
- `architecture.md` and ADR 0009, to match. The rehearsal's gateway stand-in has caps only on the `day-one-proof` branch, so it is changed there.

Out:

- The three public and app prefixes (`/v1/public/`, `/v1/member/`, `/api/`): unchanged at 10 and 20 each.
- The ops console's gateway: unchanged at 10 and 20.
- A limit for each caller on staff sign-in, and fewer requests on the Dashboard. Both are worth doing later and neither is needed for this.
- The size of the service and its database.
- Any apply. It goes in with the staging proof's parked apply. Production is the project owner's.

## Behaviour

- About ten Dashboards can open in the same moment, and about five a second after that, across all parishes. Today it is two, and one a second.
- A flood of sign-in requests can't use up the cap of staff who are already signed in. Today it can.
- The gateway picks the cap from the address as it was sent. The service tidies the address before it picks the route, so `/v1/x/../auth/email-otp/start` reaches sign-in. If the gateway doesn't tidy it too, that request would count against the staff's larger cap. The service now refuses, with the usual 404, any request whose path changes when it is tidied. The admin, the app and the websites never send one.
- Past a cap the gateway still answers 429 and the screen shows its usual error with a retry.
- Payment webhooks stay under the staff cap, so they get more room too.

## Data

None.

## Rules touched

- **Sign-in:** its number doesn't change. It moves from a shared cap to its own.
- **Cost (§6):** no new resource and nothing billed by the hour or month. API Gateway bills by request. A flood held at the new cap all month would add very roughly USD 100 to 150, plus logs. Reads already allow the same.
- Entitlements, permissions, consent, retention, residency, safeguarding: none.

## Contracts

Three gateway route keys are added, to the same service. No address, answer or event changes.

## Risks

- **The service gets more than it can do.** It is one small task. Past its limit requests wait instead of being refused. Its real capacity isn't measured here. The staging proof will show single-user times only, so production's task size needs its own measurement before many parishes move.
- **More room for a flood of staff routes.** They refuse a caller without a valid session, and webhooks refuse a bad signature. The ones that send email have limits of their own: an email change, for example, is 3 an hour for each person after a fresh second factor.
- **The sign-in cap is lost by accident.** A Terraform test pins both numbers and the route list.
- **The plain-address rule refuses a real caller.** Every route is plain letters, digits and dashes, and an id in an address is matched as sent. Tests send real paths, with and without a query, through the server.

## Laravel parity

None.

## Out-of-band

- **O1 (project owner): change ADR 0009's accepted caps**, as above. Approved by Abdus Salam on 2026-12-25, with the spec and plan.
- Legal, new vendor, new AWS service: none.
