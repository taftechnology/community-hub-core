# Plan: Admin guest redirect

Spec: docs/specs/2026-12-14-admin-guest-redirect.md
Status: approved (2026-12-14, Abdus Salam)
Branch: feat/2026-12-14-admin-guest-redirect

Six tasks, one commit each, each with its test first. Implementers run `pnpm gate` before reporting. Reports go to `.superpowers/sdd/task-N-report.md`, never `docs/plans/`.

**Migration wave.** None.

**Rollback.** Revert the merge. Browsers may keep a stale `community-hub.return-path` until the tab closes; the old code never reads it.

**Must-fail runs.** Each security-relevant setting the spec names has a test, and a source change that must make that test fail. The implementer makes the change once, sees the test fail, restores the source, and reports the result. A weakened tree is never committed.

## Task 1: Return path store and check

Files:

- `apps/admin/src/return-path.ts`:
  - `rememberReturnPath(pathname)` stores a pathname only.
  - `takeReturnPath()` reads it, removes it, and returns it only if `isSafeReturnPath` passes.
  - `clearReturnPath()`.
  - `isSafeReturnPath(path, routes)` checks against the router's paths. Parameter segments must be UUIDs.
- `apps/admin/src/routes.ts`: the list of shell route paths. `shell.tsx` builds the router from it and `return-path.ts` checks against it, so there is one list and no import cycle.

Tests, in `return-path.test.ts`:

- These are accepted:
  - `/contacts`
  - `/groups/<uuid>`
  - `/settings/security`
- These are refused:
  - `//evil.example`
  - `/\evil`
  - `https://evil.example/x`
  - `/contacts?q=x`
  - `/contacts#x`
  - `/groups/not-a-uuid`
  - `/unknown`
  - `/sign-in`
  - 201 characters
  - an empty string
- `takeReturnPath` removes the value even when it is refused.
- `rememberReturnPath` drops a query or fragment passed in by mistake.

Must-fail:

- Make `isSafeReturnPath` return true: the refusal tests fail.

## Task 2: Guard the shell's routes

Files:

- `apps/admin/src/shell-layout.tsx`: when the community status is `signed-out`, store `location.pathname` and return `<Navigate replace />` to `/sign-in`, or to `/sign-in?signout=ended` when the status reason is `ended`. This is an early return after every hook in `ShellLayoutInner`. The page outlet is not rendered.
- `apps/admin/src/community.tsx`: the `signed-out` status gains an optional `reason: "ended"`.
- `apps/admin/src/shell.tsx`: the index route's invitation case is unchanged.

Tests:

- **In `shell.test.tsx`:**
  - Signed out on `/contacts`: the sign-in page shows, the stored path is `/contacts`, and no admin API call was made.
  - With a token and the list still loading: no redirect.
  - With a network error: no redirect, and the error state shows.
  - `/sign-in` itself never redirects.
  - Signed in with no community: the empty state shows, with no redirect.
- **Existing tests.** Pages keep their own "Sign in required" states as a fallback, so tests that render a page directly stay. Tests that go through the router and pinned the old behaviour are changed to the redirect assertion. Check each of these and record the decision in the report:
  - `shell.test.tsx:531`, the Sign in link with no handle;
  - `security.test.tsx:494,506,801,1236`;
  - `groups.test.tsx:1333`;
  - `users-roles.test.tsx:169,885,895,3325,3843`;
  - `family-records.test.tsx:412,6650`;
  - `all-contacts.test.tsx:257`;
  - `module-toggles.test.tsx:48`;
  - `profile-settings.test.tsx:372-392`.
- **The invitation tests in `accept-invitation.test.tsx` pass unchanged.**

Must-fail:

- Skip the `Navigate` for `signed-out`: the redirect test fails.

## Task 3: Land on the remembered page after sign-in

Files:

- `apps/admin/src/sign-in.tsx`, in `finish`, picks the landing page in this order:
  1. the invitation token, then `/`;
  2. otherwise the result of `takeReturnPath()`, which is always called first so the stored path is cleared on every path;
  3. otherwise `/settings/users`.

Tests, in `sign-in.test.tsx`:

- A stored `/contacts` lands on `/contacts` after the email-code sign-in and after a passkey sign-in.
- A stored `//evil.example` lands on `/settings/users`.
- With an invitation token held and a stored path, the landing page is `/`, and the stored path is gone.
- With nothing stored, the landing page is `/settings/users` (the existing tests).
- The stored value is gone after sign-in.

Must-fail:

- Use the raw stored value without `takeReturnPath`'s check: the `//evil.example` test fails.

## Task 4: Session ending mid-use, and sign-out clearing the path

Files:

- `apps/admin/src/api.ts`: `send` (used by `post` and `postNoStore`) clears the token on a 401, as today, and calls a session-ended listener. The listener is a small subscribe function in `api.ts`, not a global event bus. `authCall` does not call it.
- `apps/admin/src/community.tsx`:
  - It subscribes. On notice it clears the tab's sign-out handle and token (no server call) and sets `{ status: "signed-out", reason: "ended" }`.
  - The list call's own 401 path stops calling `signOut()` and uses the same notice.
  - The generation check still drops a stale answer.
- `apps/admin/src/sign-in.tsx`: the `signout=ended` notice text from the spec.
- Pages that navigate to sign-in on a 401 from a `send` call stop doing so. Pages that do it on an `authCall` 401 are unchanged. Check each and record it in the report:
  - `accept-invitation.tsx:114`
  - `profile-settings.tsx:249,320,384,584,652`
  - `module-toggles.tsx:44`
  - `users-roles.tsx:519`
- `apps/admin/src/sign-out.ts`: `signOut` and `signOutEverywhere` call `clearReturnPath()`.
- `apps/admin/src/security.tsx:331` clears the token itself on a factor-list 401 and shows its own signed-out phase. That call is an `authCall`, so it is left as it is; the guard takes over on the next navigation.

Tests:

- A screen's `post` answered 401 on `/groups/<uuid>`: the visitor lands on `/sign-in?signout=ended`, the notice shows, and the stored path is `/groups/<uuid>`.
- A `postNoStore` 401 does the same.
- An `authCall` answered 401 (a wrong fresh-check code) leaves the person on the page and signed in.
- `community.test.tsx:792` changes: a list 401 ends the session through the notice instead of calling `signOut`.
- B2 pin 29d (`community.test.tsx:380`) still passes: a stale answer does not end the session.
- After **Sign out**, the stored path is gone.

Must-fail:

- Remove `clearReturnPath()` from `signOut`: the sign-out test fails.
- Make `authCall` call the listener: the wrong-code test fails.

## Task 5: A signed-in person on the sign-in page

Files:

- `apps/admin/src/sign-in.tsx`: when the page opens with an access token and no `signout` query, `<Navigate replace />` to `/` if an invitation token is held, otherwise to `/settings/users`. This is checked once at mount, so the steps that store the token mid-flow are not interrupted. The check is a `useState` initialiser placed above the page's early return for missing origins, so the hook order never changes.

Tests:

- With a token, `/sign-in` goes to `/settings/users`.
- With a token and an invitation, it goes to `/`.
- With `?signout=ended` and no token, the sign-in form shows.
- The email-code and passkey flows still reach `finish`, using the existing tests.

Must-fail:

- Read the token on every render instead of once at mount: the existing email-code sign-in test fails, because the page navigates before `finish`.

## Task 6: Roadmap and work split

Files:

- `docs/roadmap.md`: Admin guest redirect **done**, and the snapshot's "Last shipped".
- `docs/work-split.md`: A14 **Done.**

Test: Prettier.

Visual check by the reviewer: a signed-out visit to `/contacts`, the sign-in page and the landing after sign-in, at 1280 and 375 widths against the local stack.
