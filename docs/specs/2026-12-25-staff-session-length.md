# Spec: Keep working staff signed in

Slug: staff-session-length
Status: approved (2026-12-25, Abdus Salam)
Architecture refs: §11.1 (sessions), §12.1; ADR 0022, 0026, 0034, 0039; new ADR 0049
Work split: lane A
Sensitive: yes (authentication), so it has the full plan and a second review

## Problem

A parish staff member is signed out of the admin 15 minutes after signing in, whatever they are doing. The next save fails, the page goes to sign-in, and what they typed is lost. Getting back in takes an email code and the second factor. Somebody who works in the admin for a morning does that about four times an hour.

It was built this way knowingly for the first version (`docs/specs/2026-11-09-admin-screens-proof.md`, A12). The server can renew a sign-in, but the admin never asks it to. The day-one proof showed how it feels to a real person: a made-up owner was signed out in the middle of a check.

## Owner decisions

| #   | Question                                                         | Recommendation                                                                                                                                                  | Alternative                                                                                                                                                                                      |
| --- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | How long can somebody do nothing and stay signed in?             | **2 hours**, the same default as the old Laravel site. Typing doesn't reach the server until it's saved, so this also has to cover a long newsletter or notice. | 30 minutes or 1 hour. Safer on a shared office computer, but somebody writing for that long without saving loses the text.                                                                       |
| D2  | How long can one sign-in last, even for somebody who keeps busy? | **12 hours**, so a full working day needs one sign-in and yesterday's sign-in never works today.                                                                | 8 hours, as in the ops console. It would sign some people out near the end of a working day.                                                                                                     |
| D3  | How is the sign-in renewed?                                      | **By the server, on the request itself.** The browser keeps the one token it has now. Nothing changes in the admin app.                                         | Give the admin the renewal token too. That token would be a second secret in the browser. Copying a tab copies the token, and the second use looks like theft, so both tabs would be signed out. |

## Scope

In:

- A staff (`tenant`) session ends 2 hours after its last request, and 12 hours after sign-in at the latest.
- Using the admin extends it.
- The renewal route keeps to the same two limits, so it can't be used to get round them.

Out:

- Member (app), operator, admin-session (`support`), enrolment and second-factor sessions. They keep their own lengths.
- **A sign-in with a backup code.** It keeps 15 minutes, is never extended, and can no longer be renewed: it means the person has lost their second factor, or somebody else has the code (ADR 0022).
- Saving unfinished text in the browser. It would leave personal data on a shared computer.
- A warning before the sign-in ends, and "remember me".
- Any change to the second factor, or to the fresh check for a child's details.

## Behaviour

- A staff member who uses the admin at least once every 2 hours stays signed in for up to 12 hours.
- After 2 hours without a request, or 12 hours after sign-in, the next request answers `401`. The admin shows the sign-in page with "Your session ended. Sign in again to carry on.", as it does now.
- Closing the tab still ends it in that browser: the token is in `sessionStorage`.
- Signing out, "sign out of all devices", a second-factor reset and a closed account still end sessions at once. A changed sign-in email still ends the person's other sessions. A person whose role is removed still loses access on the next request, because rights are read each time.
- An ended or expired session is never brought back by a request.
- Second-factor steps on Settings, Security, and the check for a fresh second factor, read the session in their own way and don't count as use. Every page that opens them does.
- The Broadcasts page asks for progress while a message is being sent, if the tab is in view. Those requests count as use. The 12-hour limit still applies.
- A person signed in when this is deployed keeps the 15 minutes they had, then signs in again.
- A person who signed in with a backup code sets up a new factor and signs in with it, as now.

## Data

Migration: one wave, expand only. No new column.

| Column                                  | Class    | Change                                                                                                                                                                                                                                                                                       |
| --------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity.sessions.absolute_expires_at` | internal | Now also set on a new `tenant` session, 12 hours after sign-in. Null for a sign-in with a backup code. Today the check `sessions_absolute_expiry` refuses it for every kind but `operator` and `support`. It will allow null or a value for `tenant`, and stay as it is for the other kinds. |
| `identity.sessions.access_expires_at`   | internal | Moves forward for a `tenant` session with an absolute expiry.                                                                                                                                                                                                                                |
| `identity.sessions.refresh_expires_at`  | internal | Moves with it, so the renewal token lasts exactly as long.                                                                                                                                                                                                                                   |

A `tenant` row with no absolute expiry was made by the old code or with a backup code. It is never extended.

## Rules touched

- **The two limits** (`STAFF_IDLE_MS`, `STAFF_MAX_MS`). Extension is `least(now + 2 hours, absolute expiry)` and never shortens a session.
- **The daily limit is read, not only written.** Reading or renewing a session refuses it once its absolute expiry has passed, whatever the other times say.
- **Only a live session is extended**: the update repeats the not-revoked and not-expired conditions, so it can't race a sign-out.
- **Only `tenant`** sessions with an absolute expiry are extended. The update names that condition itself, because `least()` ignores a null.
- **At most one write in 5 minutes** for each session, so reading a page doesn't write on every request. A session may therefore end up to 5 minutes earlier than 2 hours after its last request.
- **Renewal** of a `tenant` session keeps its absolute expiry. Its refresh token lasts no longer than its access token. The renewed token's `expiresIn` is its true remaining time.
- **A fresh second factor stays 5 minutes.** A child's details still need it each time.

## Contracts

No route, body or event changes. `expiresIn` at sign-in and renewal goes from 900 to 7,200 or less. The admin doesn't read it.

## Cost

None.

## Risks

- **A shared parish computer left open** can be used for up to 2 hours, not 15 minutes. Children's details stay behind a fresh second factor. Other people's contact details do not. That is the real trade in D1. The old site has the same limit today.
- **A stolen token** lives longer: up to 12 hours if it's used, where today it's 15 minutes. The token never leaves the browser except to our own API. The content policy allows no outside script, and signing out ends it.
- **A session extended after it was revoked.** Prevented in the update's own conditions, and tested with both orders.
- **More writes.** At most 12 an hour for each person signed in.

## Laravel parity

| Laravel                                            | Here                                                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Signed out after 120 minutes without use (default) | Kept: 2 hours.                                                                                               |
| No limit on the total length while in use          | Changed: 12 hours. The old site has no second factor for staff, and this one holds the same children's data. |

## Out-of-band

No legal sign-off, vendor or subprocessor. ADR 0049 records the lengths and changes architecture §11.1.
