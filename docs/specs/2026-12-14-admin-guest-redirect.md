# Spec: Admin guest redirect

Slug: admin-guest-redirect
Status: approved (2026-12-14, Abdus Salam)
Architecture refs: §11 (identity and access), §12.3 (no personal data in URLs). Work split row A14. Owner decision 2026-12-07, from the admin deep-links review.

## Problem

A signed-out visitor who opens a protected admin page, for example a bookmarked `/contacts`, sees the admin shell. Some pages say "Sign in required" and some show nothing useful. In Laravel the same visitor is sent to the sign-in page, and after signing in lands on the page they asked for.

A staff member whose session ends while they work also stays on a broken page. Only the community list's own call sends them to sign in.

## Scope

In:

- **Guard.** Every route under the admin shell sends a signed-out visitor to `/sign-in`, replacing the history entry.
- **Return after sign-in.** The path the visitor asked for is remembered and used after sign-in.
- **Session ending mid-use.** An admin data call answered 401 ends the session in the shell, and the visitor is sent to sign in with the current path remembered.
- **A signed-in person on `/sign-in`** is sent into the admin, as Laravel's `guest` middleware does.
- **Admin only.** All of this is in `apps/admin`. No API change.

Out:

- **The ops console.** It already sends a signed-out operator to sign in, and lands them on the directory.
- **Session length and refresh.** Unchanged.

## Behaviour

**Who is signed out.** The guard reads the community status, never storage directly. The status is `signed-out` when there is no admin access token in the tab, or when the session ended (below).

- While the token is being checked (`loading`), nothing redirects.
- On a network error (`error`), nothing redirects; the existing error state shows.

**The guard.**

- A signed-out visitor on any route under the shell (every route except `/sign-in`) is sent to `/sign-in` with `replace`. A signed-in person with no community keeps today's empty state and is not redirected.
- The page is not rendered first, and no protected API call is made.
- `/` with an invitation token keeps today's behaviour: it goes to `/sign-in` and the invitation flow continues.

**Remembering the page.**

- Before redirecting, the shell stores the current **pathname only** in `sessionStorage` (`community-hub.return-path`).
- The query string and fragment are never stored. A query can carry a search term, and personal data never goes in a URL (§1 rule 5).
- The path is not added to the `/sign-in` URL either.

**After sign-in.** `finish` in `sign-in.tsx` always reads and removes the stored path, then chooses the landing page in this order:

1. With an invitation token held, `/`, as today.
2. Otherwise the stored return path, if it passes the check below.
3. Otherwise `/settings/users`, as today.

**The return-path check.** A stored path is used only if all of these hold:

- It starts with one `/` and not `//` or `/\`.
- It has no scheme, no `?` and no `#`.
- It is at most 200 characters.
- It matches a route in the admin router: a fixed path, or a pattern such as `/groups/:id` whose parameter is a UUID.
- It is not `/sign-in`.

Anything else is discarded, and the default is used. This prevents an open redirect.

**Session ending mid-use.**

- **Which calls end the session.** Every data call that goes through `send` in `api.ts` (`post` and `postNoStore`). When one is answered 401, the token is cleared (as today) and the shell is told the session ended. This includes the community list, whose 401 today calls `signOut()` and loads `/sign-in` in full; it now uses the same notice, so the remembered path survives.
- **Which calls don't.** `authCall` (second-factor and fresh-check calls) does not end the session. There a 401 can mean a mistyped code or an ended check window, and its screens already sort that out (`fresh-check.tsx`, `security.tsx`). The sign-in screen's own calls don't either.
- **What the shell does.**
  1. It clears the tab's sign-out handle and access token, with no server call (the session already ended).
  2. It sets the status to `signed-out` with the reason `ended`.
  3. The guard stores the current path and sends the visitor to `/sign-in?signout=ended`.
- **The notice.** `/sign-in?signout=ended` shows a new notice: "Your session ended. Sign in again to carry on." The existing `expired` notice, which is about signing out of all devices, is unchanged.
- **Stale answers.** An answer from an earlier community list (the generation check, pin 29d) does not end the session.
- **Pages that navigate on 401 themselves.** A page that today sends itself to sign-in on a 401 from a `send` call stops doing so; the guard does it once. Pages that navigate on an `authCall` 401 are unchanged.

**A signed-in person on `/sign-in`.** When `/sign-in` opens with an access token in the tab and no `signout` query, it sends the person into the admin with `replace`: to `/` when an invitation token is held, otherwise to `/settings/users`. This is checked once, when the page opens, so the sign-in steps that store the token are not interrupted.

**Signing out on purpose.** Choosing **Sign out** or **Sign out everywhere** removes any stored return path. The next person to sign in on that tab lands on the default page.

**Empty and error states.**

- A signed-in person with no community keeps today's empty state.
- A failed community list keeps today's error and Try again.

## Data

- One `sessionStorage` key in the browser: `community-hub.return-path`.
  - It holds a pathname only, classification `internal`. Paths hold opaque ids at most, never names or search terms.
  - It is cleared at every sign-in, on sign-out, and when the tab closes.
- No server data. No migration.

## Rules touched

- **Authentication:**
  - The guard decides on the presence of the token only. The API still checks every call, so the guard is a usability change, not an access control. No permission changes.
- **No personal data in URLs (§1 rule 5):**
  - Only the pathname is kept, never the query.
  - Nothing is added to the `/sign-in` URL.
- **Open redirect:** the return-path check above, with must-fail tests.

## Contracts

None. No API route, event or website change.

## Risks

- **An open redirect through a stored path.** Mitigation:
  - The check above.
  - Tests for `//evil.example`, `https://…`, `/\evil`, a path with `?` or `#`, an unknown path, `/sign-in`, and an over-long path.
  - A must-fail that removes the check.
- **A redirect loop**, from `/sign-in` sending to itself or from a guard firing during `loading`. Mitigation: `/sign-in` is outside the guard, and the guard waits for a known state. A test covers both.
- **Signing people out during a second-factor check.** Mitigation: `authCall` never ends the session, with a test that a wrong-code 401 keeps the person on the page.
- **Breaking the invitation flow.** Mitigation: the existing invitation tests stay, and the invitation path takes priority over a stored return path.
- **Data in a remembered URL.** Mitigation: pathname only; tests show a query and fragment are not stored.
- **Cost:** none. Staging stays parked.

## Laravel parity

| Laravel behaviour                                                                   | Core                                                                                                                                          |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| A guest on an admin route is redirected to `/login` (`auth` middleware)             | Kept: sent to `/sign-in`.                                                                                                                     |
| The intended URL is stored and used after login (`redirect()->intended`)            | Kept, changed: only the pathname is stored, so a search term in a query string is never kept. The path is checked against the admin's routes. |
| With no intended URL, login lands on the dashboard                                  | Kept as core already does: `/settings/users`. Core has no dashboard yet.                                                                      |
| An expired session sends the next page load to `/login`                             | Kept: any admin call answered 401 sends the visitor to sign in, and they return to the same page.                                             |
| A signed-in person who opens `/login` is sent to the dashboard (`guest` middleware) | Kept: sent to `/settings/users`, or to `/` with an invitation.                                                                                |

Nothing is dropped.

## Out-of-band

- **Legal:** none.
- **New subprocessor:** none.
- **Architecture change:** none.
- **Sensitive:** yes (authentication), so the second fresh-context review applies when the pull request opens.
