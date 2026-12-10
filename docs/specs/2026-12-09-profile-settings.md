# Spec: Profile Settings

Slug: profile-settings
Status: approved (2026-12-09, Adnan Bin Hossen)
Architecture refs: §6.3, §11.1 (Identity, Sessions), §12.1, §12.2.1, §17; ADR 0011, ADR 0022, ADR 0023, ADR 0024, ADR 0029; AGENTS.md §1 rules 1, 5 and 8; §2; §3; §6; §7; §8. Lane B row B3 of `docs/work-split.md` (Day one), roadmap row `Profile Settings`. Help & Support, the other half of B3, is split into its own chunk (chunk owner, 2026-12-09) until the project owner answers how it works. Laravel inventory at commit `d4ddcf41` of the Laravel Community Hub repository. Feature list: the owner's Laravel feature decisions page (updated 2026-11-04), groups F ("Account: Profile … keep all"), H (passwords become email codes and passkeys), I ("Sign out" replaces Logout) and J ("Profile Settings includes sign out of all devices"). Layout and rules: the admin UI handoff (keep every Laravel feature; WCAG 2.2 AA; Australian spelling; browser check at desktop and 375px in light and dark) and the design system (`Panel`, `Field`, `ConfirmDialog`, never `confirm()`; success as a status line). Depends on `Two-factor for staff`, `Staff 2FA recovery`, `Tenant session audit` and `Users & Roles parity`, all on `main`. Staging stays parked.

## Problem

A staff member cannot see or change their own name or sign-in email, and cannot end their sessions on other devices. The account menu has only Sign out. A first owner created from the ops console has no name anywhere: Users & Roles shows them by email only. If a phone or laptop is lost, the only way to end its session today is a second-factor reset by an owner or admin.

## Why this is the full form and why it is sensitive

It touches authentication (the sign-in email, session revocation, a fresh second factor), adds a personal-data column and a table, a migration, and an outbound email (the code to the new address and the notice to the old one). So it keeps the full spec and plan, and the second fresh-context review runs when the pull request opens.

## Scope

In:

- An **account name** on the sign-in account (`identity.users.name`), read and edited by its owner on Profile Settings. Needs the project owner's ADR approval (Owner decisions, O3).
- **Change sign-in email**: a fresh second factor, an 8-digit code sent to the new address, the old address notified, the person's other sessions ended.
- **Sign out of all devices**: ends every tenant session of the person, this one included.
- The account menu: a header with the person's name and email, a **Profile Settings** item, and Sign out.
- Users & Roles shows the account name for a member who has no linked adult contact record.
- ADR 0030 and architecture §11.1 amended in this pull request.

Out:

- Help & Support: its own chunk (O1 answered: support requests inside core). Task 9 records it in `docs/work-split.md` as a lane B row paired with a lane A ops-console row.
- Delete own account: the project owner decides where it lives (O2). If he keeps it in the admin, it becomes a follow-up chunk, not this one.
- Password change: there are no passwords (decision H). Profile links to the Security screen, which already manages the authenticator app, passkeys and backup codes.
- Phone and photo: Laravel's profile does not edit them either.
- Operator (ops console) sessions: untouched. A person who holds an operator grant that is not revoked (`revoked_at is null`, pending or active) cannot change their sign-in email here, because the ops console signs in with the same address (409 `operator_account`); that change goes through the ops lane.

## Behaviour

### Account menu

The user menu in the top bar opens with a header showing (from `/v1/account/profile/read`, loaded with the shell; while it loads the header shows a skeleton line, on failure only the items show; it refreshes after a name save or an email change) the person's account name, or "No name set" when it is empty, and their sign-in email below it. Items: **Profile Settings** (goes to `/profile`) and **Sign out**. On a narrow screen the Dark mode item stays as today. Help & Support is not rendered until its chunk ships (a control that does nothing does not ship).

### Profile Settings screen (`/profile`)

Title "Profile Settings". Three panels and a link:

1. **Your name.** One field "Name", required, 1 to 255 Unicode code points after trimming, no control characters (checked on the server too: 400 `name_invalid`). Save shows the status line "Saved." (Laravel's wording). Errors appear under the field: "Enter your name", "Name must be 255 characters or fewer". The name is the same in every organisation the person belongs to, and the screen says so in one line of help text.
2. **Sign-in email.** Shows the current email and a **Change email** button.
   - Step 1: field "New email". The format is checked first (400 `email_invalid`, "Enter a valid email address"), so a typo never spends the fresh factor. Submitting needs a fresh second factor. If the session has none, the existing fresh-check dialog opens (authenticator code or passkey), then the request is retried once; a second `fresh_required` shows "We couldn't confirm it's you. Try again." A recovery session or a backup-code sign-in gets 403 `recovery_session`: "Set up your authenticator app or passkey on the Security screen before changing your email." A person with a live operator grant gets 409 `operator_account`: "Your email is also your ops console sign-in, so it can't be changed here." On success the panel says "We've sent a code to the new address. It expires in 10 minutes." The response is the same whether or not the address is already used by another account.
   - Step 2: field "Code" (8 digits). On success: "Your sign-in email is now <new address>. We're telling your old address, and we've signed you out on your other devices." Errors: wrong or expired code: "That code didn't work. Check it, or send a new one." (after 5 wrong tries the code is spent and the person starts again); address used by another account: "That address can't be used for your account." (shown only after the code proves the person controls the address); too many codes this hour: the same "sent" message, and no new mail goes out.
   - Cancel returns the panel to its first state and spends the live code on the server (`/v1/account/email/cancel`).
   - The code email has its own wording (subject "Confirm your new Community Hub email", body "Your code to confirm this address is N. It expires in 10 minutes. If you didn't ask for this, ignore this email."), not the sign-in code email.
3. **Sign out of all devices.** One line of text: "Ends your sessions on every phone, tablet and computer, including this one." Button **Sign out of all devices** opens a `ConfirmDialog` ("Sign out of all devices?", "You'll need to sign in again here too.", buttons "Sign out everywhere" and "Cancel"). On confirm the server ends every session, the admin clears its tokens and goes to `/sign-in?signout=everywhere`, which shows the notice "You've been signed out on every device." A 401, or no token, does not count as done: an expired access token (15 minutes) also answers 401 before anything is ended, and the admin holds no refresh token. The admin clears its tokens (the session is dead) and goes to `/sign-in?signout=expired`, never `everywhere`; that screen shows "Your session had ended, so your other devices may still be signed in. Sign in again, then choose Sign out of all devices." (A2). A network error or 5xx keeps the dialog open with "We couldn't sign you out everywhere. Try again." and the session is kept.

Link: "Manage your second factors on the Security screen" (to `/settings/security`).

Loading shows the existing skeleton; a failed load shows the existing error panel with Retry. Focus goes to the screen title on arrival, to the success status line after a save, and back to the Change email button on Cancel.

### Users & Roles

A member with no linked adult contact record shows their account name in place of "No contact linked", and the role picker shows it in place of "User without details" (only as that fallback: a linked adult contact's name wins), with the same rules as their email: only users in the caller's community directory, never a user linked to a minor or to a person the community cannot read, and never a withheld row. Operator lists and operator audit views never show it.

## Data

### `identity.users.name` (migration `0035`)

`bytea`, nullable. Classification `confidential`. It is encrypted under the AU identity key with its own AAD label `identity.users.name` (row id = user id), using the same envelope as `identity.users.email`. Rule 4: a user linked to a minor never has their account name shown, exactly as their email is withheld. It is held under the AU identity key, like the email (O4). There is no blind index: nothing filters, sorts or aggregates on it (§12.2.1). Users & Roles sorts by the decrypted value in the regional service, as it does for contact names. It is decrypted only inside `core/identity`, for the person themselves and for the Users & Roles list under the email's rules (architecture §11.1). It is never logged, cached or written to audit.

### `identity.email_changes` (migration `0035`)

One live email change per user, guarded by the `2fa:` user lock and by a partial unique index on `(user_id) where consumed_at is null`.

| Column           | Type        | Class              | Note                                                                      |
| ---------------- | ----------- | ------------------ | ------------------------------------------------------------------------- |
| `id`             | uuid pk     | internal           |                                                                           |
| `user_id`        | uuid fk     | internal           | references `identity.users(id)`                                           |
| `new_email`      | bytea null  | confidential-blind | AAD label `identity.email_changes.new_email`; cleared on spend and expiry |
| `new_email_bidx` | bytea null  | confidential-blind | the same blind index as `users.email_bidx`; cleared with `new_email`      |
| `code_hash`      | bytea       | internal           | HMAC of the code, label `identity.email_change`                           |
| `attempts`       | int         | internal           | 5 tries                                                                   |
| `expires_at`     | timestamptz | internal           | 10 minutes                                                                |
| `consumed_at`    | timestamptz | internal           |                                                                           |
| `created_at`     | timestamptz | internal           | the hourly limit counts rows by this                                      |

An index on `(user_id, created_at)`. Privileges: the `identity` role keeps select, insert and update and loses delete (an explicit `REVOKE DELETE, TRUNCATE`, since `0000_schemas.sql` default privileges grant all four). `app`, `platform` and `PUBLIC` have none. It is an identity table: region-scoped, no `org_id`, no RLS (rule 2 applies to `app` only).

Retention (architecture §12.4): `new_email` and `new_email_bidx` are set to null when a row is spent (confirm, five wrong tries, cancel, or a new start), and expired rows of any user are cleared by a sweep (`order by id`, `for update skip locked`, as `sweepInvitationEmails` does at `invitation-email.ts:218-260`) run by every email-change start and confirm and by every sign-in code start (`startEmailOtp`). Sign-in codes are requested many times a day, so an expired new address is cleared within hours; the row keeps only `id`, `user_id` and times for the hourly count. A later retention chunk deletes old rows with `otp_challenges`.

### Session audit

Sign out of all devices writes one `signed_out` row to `identity.session_events` for each session family it ends (`tenant` or `second_factor`). An email change writes `signed_out` for each other family it ends (`tenant` or `second_factor`): `family_revoked` stays reserved for refresh reuse (ADR 0026 item 9). Ids only, no new action values, so the check constraint is unchanged.

## Rules touched

- **Self only.** Every `/v1/account/*` route acts on the user of the bearer session. No route takes a user id. A body that carries one is refused with 400 by the strict schema.
- **Billing exempt**: the account routes act only on the caller's own sign-in account and no organisation's data, the ADR 0026 reason, so a read-only organisation (ADR 0014) does not block them.
- **Full sessions only.** The routes require a full tenant session (`kind = 'tenant'`), read with `readSession` as `sessionUser` does (`access-routes.ts:471-486`). A restricted `second_factor` session is refused with 401. They answer only on the admin API host, behind the same `foreignHost` gate as the access routes (`access-routes.ts:464-469`); another host gets 404.
- **Fresh second factor** for the email change start, never satisfied by a recovery session (any non-null `recovery_until`, as `second-factor-reset.ts:190` reads it) or a backup code, which answer 403 `recovery_session` (`access-routes.ts:611-621`, `962-964`); otherwise 403 `fresh_required` when not fresh. Order: validate the body, check the operator grant, then `readSessionFreshness`, then spend the factor with `consumeFreshFactorInTx` (`second-factor.ts:1130`) inside the same transaction that writes the row, so a lost race leaves no live code (the B2b pattern at `access-routes.ts:948-967`). The name update and sign out of all devices need no fresh factor: the first changes nothing about sign-in, and the second only removes access.
- **Code**: 8 digits, an HMAC under the identity blind-index key, 10 minutes, 5 tries. It is bound to the user, so another user's session cannot spend it. A new start spends the previous live code. At most 3 starts per user per hour; past that, the start answers as if sent and sends nothing. If the mail provider refuses or fails, the row is spent, the kind is logged, and the start still answers 202, so a refusal is no oracle either. Cancel spends the live row.
- **No account oracle**: the start answers the same whether the new address is free, taken or the same as the current one. "Taken" is reported only at confirm, after the right code proves the person controls that mailbox. The race at confirm is caught by `users_email_bidx_unique` inside a savepoint, so the code's spend still commits, and answered the same way.
- **Same address**: a confirm whose new address is the current one spends the code and answers 200 with no change, no session ended and no notice.
- **After a change**, in one identity transaction under `lockSecondFactor(userId)`, with the operator-grant check repeated: `email` and `email_bidx` are both swapped (`email` re-encrypted with label `identity.users.email`, row id = user id), every other `tenant` and `second_factor` session of the user is revoked (the current one is kept), and a `signed_out` event is written for each family revoked. Open `identity.invitation_emails` rows whose `email_bidx` is the old address are closed and cleared (as `invitation-email.ts:209-214` does), so an invitation to the old address cannot be accepted later by someone who signs in as that address; the inviter can resend. The new address is confirmed by its code before `email` or `email_bidx` changes; a collision is refused with `email_unavailable`, never a 500. After commit, the old address gets an `email_changed` notice. It doesn't contain the new address. A failure to send is logged by kind only and does not undo the change.
- **Sign out of all devices** revokes the user's `tenant` and `second_factor` sessions, all families, this one included, under `lockSecondFactor(userId)` (`second-factor-lock.ts:4-6`), the lock a refresh takes (`session.ts:331-333`), so a refresh racing the revocation either finishes first and its successor is revoked, or runs after and finds its row revoked. It never touches another user's sessions or any `operator` or `enrolment` session.
- **Grants and links** are keyed by user id, so an email change does not move them. Pending invitations are keyed by address (above).
- **Operator accounts**: the ops console signs in with the same `identity.users.email_bidx` (`operator.ts:996-1011`). A user with a live operator grant is refused the email change with 409 `operator_account`.
- Responses carry `Cache-Control: no-store`. Errors are fixed codes, never a message, SQL text, hostname or stack. Logs carry the route and status only (rule 5).

## Contracts

All `POST`, JSON bodies, `surface: "tenant"`, `billing: "exempt"`. Zod schemas in `packages/contracts` (strict).

| Route                          | Body           | Answers                                                                                                             |
| ------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------- |
| `/v1/account/profile/read`     | `{}`           | 200 `{ name: string \| null, email: string }`                                                                       |
| `/v1/account/profile/update`   | `{ name }`     | 200 `{ name }`; 400 `name_invalid`                                                                                  |
| `/v1/account/email/start`      | `{ newEmail }` | 202 `{}` (always the same); 400 `email_invalid`; 403 `fresh_required` or `recovery_session`; 409 `operator_account` |
| `/v1/account/email/confirm`    | `{ code }`     | 200 `{ email }`; 400 `code_invalid` (wrong, expired, spent, none); 409 `email_unavailable`                          |
| `/v1/account/email/cancel`     | `{}`           | 204                                                                                                                 |
| `/v1/account/sessions/end-all` | `{}`           | 204                                                                                                                 |

Every answer carries `Cache-Control: no-store`. A malformed body is 400 `invalid_request`.

`POST /v1/access/users/list` rows gain `accountName: string | null`, decrypted under the email's rules. No new permission keys: these are self-service routes for any signed-in tenant user. `SecondFactorNoticeKind` gains `email_changed` (subject "Your Community Hub sign-in email changed", body without the new address), with its entries in the SES adapter's maps (`apps/api/src/mail/ses-second-factor-notice.ts`), and the adapter's single `SUBJECT` becomes a per-kind subject map (every existing kind keeps today's subject). Body: "The sign-in email for your Community Hub account was changed at <time>. If you didn't do this, contact your parish office straight away." Closing: the existing owner closing. It never contains the new address. `OtpMail` gains a purpose `email_change` with the code email wording in Behaviour (`ses-otp-mail.ts:72-78`). The production route list (`apps/api/src/__snapshots__/production-routes.txt`) and the route count in `index.test.ts` change with the six new routes. No events are published.

## Risks

- **Account takeover by email swap.** A stolen session could move the sign-in email to an attacker's address. Mitigations: a fresh second factor (not a backup code, not a recovery session), a code to the new address, the old address told, the other sessions ended, and operator accounts refused.
- **A session surviving sign-out-everywhere through a racing refresh.** Mitigation: `lockSecondFactor`, pinned by a two-connection test that does not depend on timing.
- **An old-address invitation accepted by whoever later owns that address.** Mitigation: open invitation rows for the old address are closed on the change.
- **Account oracle.** Probing whether an address has an account. Mitigations: an identical start answer, "taken" only after proving control of the mailbox, and the hourly limit.
- **A minor's or withheld person's details through the name fallback.** Mitigation: the fallback goes through the same directory filter as the email (inline in the users/list handler, `access-routes.ts:1153-1160`), and the minor branch (`access-routes.ts:1196-1215`) sets `accountName: null` explicitly, pinned by a test.
- **Sign out of all devices ending other users' or operators' sessions.** Mitigation: `user_id` and `kind` predicates, pinned with two users, an operator and an enrolment session.
- **Lane collision on migration `0035`.** Renumbered to `0035` after main's `0034_plan_prices` merged. Handled as `docs/work-split.md` says.
- **Proof harness selectors on the user menu** (lesson from #114 and #116): grep `tooling/proof` and open pull requests for the user menu before the pull request opens.

## Laravel parity

Inventory: `routes/profile.php`, `ProfileController`, `Pages/Profile/Edit.jsx` and its partials, `CommunityHubLayout.jsx:590-660`.

| Laravel                                                          | Core                                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dropdown header with name and email                              | Kept                                                                                                                                                                                                                    |
| "Profile Settings" menu item to the profile page                 | Kept                                                                                                                                                                                                                    |
| Name: required, max 255, "Saved."                                | Kept (account name; one across organisations: O3)                                                                                                                                                                       |
| Email: required, lowercase, valid, unique; changed with no check | Changed: it is the sign-in identity, so a fresh factor, a code to the new address, the old address told, other sessions end. Security hardening of a kept feature, not a removal.                                       |
| Update password (current, new, confirm)                          | Changed by decision H (no passwords): a link to the Security screen                                                                                                                                                     |
| Delete account (password confirm; hidden for admins)             | Dropped from the admin (O2, project owner 2026-12-09): a staff member leaves an organisation by an owner or admin removing them (B2b); deleting one's own account ships with the member account and its erasure design. |
| "Logout" in the menu                                             | Kept as "Sign out" (decision I)                                                                                                                                                                                         |
| "Help & Support" menu item (does nothing)                        | Its own chunk after O1 (decision G: build properly)                                                                                                                                                                     |
| (none) sign out of all devices                                   | New (decision J)                                                                                                                                                                                                        |
| Email verification banner (dead code: `MustVerifyEmail` off)     | Dropped: not reachable in Laravel; the change flow verifies instead                                                                                                                                                     |

## Decisions taken by the chunk owner (2026-12-09)

- D1. The name lives on the sign-in account, not on a contact record (O3 approved).
- D2. Help & Support is split off into its own chunk.
- D3. Sign out of all devices includes this device, needs no fresh factor, and leaves operator and enrolment sessions alone.
- D4. An email change ends the other sessions and keeps this one.
- D5. A user with a live operator grant cannot change their email in the admin (reviewer's call after the r1 check, M7).
- D6. An email change closes pending invitations to the old address (r1 M1).
- D7. A same-address confirm is a no-op (r2 N15).

## Owner decisions (§12, project owner)

Answered by the project owner, 2026-12-09:

- O1 = (b). Help & Support is a support request inside core: request text stays in `ap-southeast-2` under RLS, the form tells staff not to include children's details or other personal data, any email carries only the ticket reference, and the parish chunk is paired with a lane A ops-console row in `docs/work-split.md`. It is its own chunk, not this one.
- O2 = (b). No self-delete in the admin; it moves to the member account and its erasure design (Laravel parity above).
- O3 = (a). ADR 0030: `identity.users.name`, encrypted, amending architecture §11.1. Conditions: classification `confidential`, nullable `bytea`, AU identity key, its own AAD label, no blind index, never filtered or sorted in SQL, never logged or audited; decrypted only inside `core/identity`, for the person and for the caller's community directory, only as the fallback when there is no linked adult contact, never for a minor-linked or unreadable contact, never in operator lists or audit views; Profile Settings requires an active full tenant session.
- O4 = (a) (project owner, 2026-12-09, §1 rule 4). `identity.users.name` is stored under the AU identity key like the email. `POST /v1/access/users/list` leaves minor-linked user ids out before it calls identity, even for a `community_admin`, pinned by a test. ADR 0030 records that children do not hold admin accounts today, and that any future member-portal chunk letting a minor sign in must revisit `users.name` under §1 rule 4.

## Out-of-band

No legal sign-off. Architecture change: §11.1 via ADR 0030 (O3). No new subprocessor: mail goes through the existing EmailProvider (SES in `ap-southeast-2`). No new AWS resource, no staging unpark. Verified on the staging hostname by the next milestone proof (project owner's lane), named in the pull request.

## Amendments after approval

- A1 (2026-12-09): O4 answered (a); recorded in Owner decisions and Data. Plan Task 5 tests minor-linked exclusion for a `community_admin` caller; Task 9 adds the ADR 0030 note.
- A2 (2026-12-10): from the PR #125 second review (H1, L3, L4), decided by the chunk owner's reviewer agent under the standing rule.
  - H1: a 401 from end-all, or a missing token, is not success. `signOutEverywhere` clears the tokens and goes to `/sign-in?signout=expired`, returning `{ ok: false, reason: "expired" }`; only a 204 goes to `/sign-in?signout=everywhere`. A network error or 5xx is unchanged (dialog stays open, tokens kept). Behaviour item 3 is edited to match. The sign-in screen shows a polite notice for `signout=expired`: "Your session had ended, so your other devices may still be signed in. Sign in again, then choose Sign out of all devices." An API integration test proves an expired bearer answers 401 and ends nothing (the user's second live session stays live).
  - L4: a new `users-list` integration test uses two organisations and asserts organisation B's account-name user never appears in organisation A's list and `readUserProfiles` never receives B's id.
  - L3: ADR 0030 point 5 now states the code's order: the hourly cap runs before the fresh-factor check, so a capped caller never spends a fresh factor. The code is unchanged.
