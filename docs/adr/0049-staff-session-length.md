# ADR 0049: How long a staff sign-in lasts

Status: accepted (2026-12-25, Abdus Salam)
Date: 2026-12-25
Spec: `docs/specs/2026-12-25-staff-session-length.md`
Changes: architecture §11.1 (sessions)

## Context

A staff sign-in lasted 15 minutes and the admin never renewed it, so people lost unsaved work several times an hour. The server had a renewal token, but the admin threw it away. The ops console renews through cookies on its own hostname. The admin and the API are on different hostnames and the admin sends a bearer token.

## Decision

1. **A staff session ends 2 hours after its last request, and 12 hours after sign-in at the latest.**
2. **The server extends it on the request itself.** There is one token, and it doesn't change while the session lives.
3. **A session is extended only while it is live,** and written at most once in 5 minutes.
4. **The renewal route keeps to the same limits.** It can't lengthen a sign-in past 12 hours.
5. **The fresh second factor stays 5 minutes.** A child's details need it each time.
6. **A sign-in with a backup code keeps 15 minutes.** It is never extended or renewed.

## Consequences

- Staff sign in about once a day.
- A computer left open can be used for up to 2 hours, not 15 minutes. A stolen token works for up to 12 hours if it is kept in use.
- The admin keeps one token for the whole sign-in, so theft isn't noticed through a token used twice. In practice it never was, because the admin never renewed. The renewal route still works and still changes the token, within the same limits. The admin doesn't call it.
- Every request with a live token counts as use, including one that is then refused. Permissions are checked on each request, so a removed person sees nothing, and the 12 hours still end it.
- **Verified on the staging hostname on 2027-01-01,** in the milestone proof `parish-office-proof`: a staff sign-in used every minute for 18 minutes stayed signed in, also after a reload.

## Alternatives rejected

- **Keep the renewal token in the browser.** A second secret there, and copying a tab makes two tabs with one token, which reads as theft and signs both out.
- **Cookies, as in the ops console.** Every staff route would need a check against forged requests, and admin sessions for support would need a second way in.
- **Renew from a timer while somebody types.** The page can't tell a person from an open tab without watching the keyboard.
- **Keep 15 minutes and save drafts in the browser.** Personal data would stay on shared computers.
