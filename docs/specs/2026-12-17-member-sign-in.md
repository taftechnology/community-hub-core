# Spec: Parishioner sign-in and delete my account (A10d1)

Slug: member-sign-in
Status: approved (2026-12-17, Abdus Salam)
Architecture refs: §11.1 (identity, sessions, memberships), §11.2 (person versus user), §11.3 (roles), §12.1 (classification), §12.3 and §12.4 (minors, erasure and retention), §13.3 (the member flow), §13.6 (compatibility), §17 (API), §19.2 (audit); ADR 0017 (children's data), ADR 0020 (contact deletion), ADR 0021 (household purge), ADR 0022 (second factor for staff), ADR 0026 (definer functions), ADR 0029 (member removal), ADR 0038 (App Registry); new ADR 0039 (member sessions) and ADR 0040 (member self-deletion); owner decisions 2026-12-15 (keep the Expo app) and 2026-12-17 (A10d split; email code with a 30-day token; immediate self-delete as Laravel)

## Problem

A parishioner cannot sign in to the Parish Hub app against core, and cannot delete their own account.

- **Laravel** signs a parishioner in with a 6-digit code sent to their email, and gives the app a 30-day token.
- **Core sign-in** exists only for staff and ends in a second factor. There is no session a phone can hold for 30 days without refreshing.
- **Core deletion** gives a person no way to erase their own record: ADR 0020 never deletes a contact linked to an account.

A10d2 (the compatibility router) and A10d3 (RSVPs, family members, donation history, certificate requests) need a signed-in parishioner first.

## Scope

In:

- **A member session:** a new session kind for parishioners (ADR 0039).
  - Email code only, bound to one community.
  - A 30-day bearer token with no refresh.
  - It reaches only the member routes in this spec. Staff routes refuse it, and the member routes refuse every other kind.
- **Member sign-in** with a 6-digit code. That is Laravel's length, and the installed app requires it.
- **Self-enrolment:** a successful sign-in links the account to the parishioner's own adult contact in that community.
- **Register** (Laravel's `mobile-app/register`): creates the parishioner's contact when the community has none for that address, without signing them in.
- **Delete my account** (ADR 0040): immediate, as in Laravel.
  - It removes the parishioner's contact and what hangs off it in that community, their link and their membership.
  - It closes their sign-in when nothing else uses it.
  - It sends a confirmation email and writes an audit row with IDs only.
- **Blocking an app member** from Contact Details. Laravel did this by setting the user Inactive in Users & Roles.

Out:

- **The legacy paths and hostnames:** `/api/(v1/)mobile/auth/send-otp`, `/verify-otp`, `/api/(v1/)mobile-app/register`, `DELETE /api/(v1/)mobile/account`, and the `{slug}.communityhub.one` hostnames. A10d2 maps them onto this chunk's routes, which are in core's own `/v1` shape.
- **Member features, in A10d3:** RSVP, My RSVPs, `my-status`, family members, donation history and certificate requests.
  - A10d3 also extends delete my account to the family members a parishioner added in the app, and to their certificate requests.
  - RSVPs the parishioner already made through the public RSVP form are deleted here, as ADR 0020's purge deletes them.
- **Push, in A3:** push devices and the notifications inbox (owner decision 2026-12-17). A3 extends delete my account to push devices.
- **An App Store review account.** Core stores none (§11.1). It is needed before the next store submission of the app against core, and is named as a follow-up for A10d2.
- **Guardian features, later with the member portal:** guardian self-entry of a child and a guardian's read of a child (ADR 0017 points 2 and 3).
- **Web member portal sign-in, later.** The member session is built so the portal can reuse it.

## Behaviour

### Which communities

- Every member route takes the community's id in the JSON body.
- It works only for a community that holds `mobile.listing` and is not suspended, the same rule as A10c's app home. Otherwise the route answers a bare 404, whatever else is wrong.
- The routes are on the API hostname only, like the A10b directory and the A10c reads. The gate refuses them on the auth, webhooks and ops hostnames.

### Who may sign in

An address is **eligible** in a community when it belongs to either:

- a **visible adult contact** in that community, matched on the email blind index only (never the phone), with `is_minor = false` and not hidden; or
- an account already **linked** to a visible adult contact in that community.

A hidden (deleted) contact, a minor and any other address are not eligible. Minors' addresses are indexed under the household key and never match.

### Sign-in

1. **Send a code.** `POST /v1/member/auth/start {community, email}`.
   - It always answers 204, at once. The account lookup, the code and the send run after the answer, so the time to answer never reveals whether an address is known.
   - For an eligible address, it stores a 6-digit code for that community, valid for 10 minutes. It then hands the email to a send the route does not wait for, so the answer goes out first.
   - A send failure is caught and logged by error class only. The code stays unusable to anyone without the email.
   - A new code makes the previous one for that address and community unusable.
   - It sends nothing beyond 5 codes an hour per address and community, or while the address is locked (step 3).
2. **The email** uses the existing sign-in sender.
   - Subject "Your Parish Hub sign-in code", plain text.
   - It contains the code, the community's Site Title (A10a), and "If you didn't ask for this code, you can ignore this email."
   - It holds no link.
3. **Verify.** `POST /v1/member/auth/verify {community, email, code}`.
   - A code that is not six digits is 400, and does not count as a try.
   - A wrong, expired or used code answers 422 `code_invalid`, and so does an address with no code. The fifth wrong try uses the code up, as in Laravel.
   - **Lockout:** after 10 wrong tries for one address and community within an hour, across codes, start sends nothing and verify answers 422 until the hour has passed. Laravel had no lockout.
   - Only a correct code is checked against the block. A blocked member then gets 403 `account_blocked`, and no session is made. Laravel checked the block first, so it told anyone that an address was blocked.
   - Success answers 200 `{ token, expiresIn: 2592000, user: { id, name, email } }`, with `Cache-Control: no-store`. `id` is the account's id, `name` is the contact's given and family names, and `email` is the normalised address.
4. **Self-enrolment** on success, in one transaction:
   1. The account is found or made by the address, the way staff sign-in does.
   2. If the account already has a link in this community to a visible adult contact, that link is used.
   3. Otherwise, an organisation membership with source `mobile_app` is added first, if the account has none in that organisation. Then the visible adult contact with that address is linked to the account.
   4. No role is granted. So the community never shows in the admin's community switcher, and the parishioner holds no permission.

   If the contact was deleted between the code and the verify, or the address no longer matches one, the answer is 422 `code_invalid` and nothing is written.

   A staff member who signs in to the app gets a member session for their own contact, like anyone else. It reaches only the member routes.

5. **The member session** lasts 30 days from sign-in.
   - There is no refresh and no sliding expiry. After 30 days the app signs in again, as with Laravel's token.
   - Signing in again makes a new session and leaves the others until they expire.
   - The token is kept in the phone's secure storage (§11.1).
6. **Every member route re-checks the session on each call:**
   - the session's community is the body's community;
   - the account's link in that community still points to a visible adult contact;
   - the membership is active.

   Anything else answers 401. So a Block, a deleted contact, a staff edit that makes the contact a minor, and a failed account close all stop a token at once.

7. **Other session kinds are refused.** A staff, support, enrolment, operator or second-factor token on a member route answers 401. So does a member token on any other route.

### Register

`POST /v1/member/register {community, name, email, phone?}` answers 204 whatever happens, and makes no session. The app then asks the parishioner to sign in, as Laravel does.

- **Matching:** it matches on the address only, in the community, never on the phone.
  - A contact with that address, visible or hidden, is left unchanged and nothing is made.
  - A hidden contact is not brought back.
  - Laravel overwrote the contact's name and phone with whatever was typed. Core does not, because anyone could change a parishioner's details that way.
- **Creating:** if no contact has the address, an adult contact is created with `createPerson`, source `mobile_app`. The name is split into given and family names at the last space, and the phone is kept if given.
- **Not the forms rule:** register does not use `resolveContactIn`. That rule also matches on the phone, so it would make no contact for a new address whose phone matches someone else.
- **Open to anyone:** as in Laravel, anyone who knows a community's id can create a contact this way. That is how the app lets a newcomer join. The rate limit bounds it, and staff see the source "Mobile app" on the contact.
- **Field limits:**
  - `name`: required, up to 120 characters.
  - `email`: an address, up to 254.
  - `phone`: up to 30.

### Rate limits

On top of the per-address limits above:

- `member.auth`: 20 a minute per source address and community, across start, verify and account delete.
- `member.register`: 6 a minute per source address and community.

Over a limit the answer is 429. The limits use the existing public rate-limit table and key, as the public forms and A10c do.

### Delete my account

`POST /v1/member/account/delete {community}` with the member token.

It deletes the parishioner's data **in that community**, as Laravel did for its one community. If the same person also uses the app with another parish, that parish's account is untouched until they delete it there too.

**Refusals**

- **403 `staff_account`** when the account holds any role in that organisation, at organisation or community level, or is an operator. Staff close their account through the parish office.
  - A role in another organisation does not refuse. It keeps the account open (below).
  - Laravel had one community per install, so "staff" meant the same thing there.
- **409 `sole_guardian`** when the contact is a guardian of a minor who has no other visible guardian (the purge's rule).
  - The app shows "Please contact the parish office to delete your account, because you are the only guardian of a child in the parish records."
  - Laravel deleted anyway and left the child with no guardian.

**What is deleted at once,** in one transaction in that community:

- **The contact,** and with it what ADR 0020's purge removes: group memberships, guardian links, tags, activity, life events, event RSVPs and form submissions.
- **Invitations naming the contact:**
  - Every pending invitation is voided, expired or not. The purge in 0045 voids only expired ones, and a live one would block the delete through its foreign key.
  - Every other invitation loses its contact.
- **The household, if nobody is left in it:** its guardian links, its household keys and the row. This is done directly; ADR 0021's 720-hour purge is not used.
- **The link, then the membership,** when the account has no other link in that organisation.

**Then the sign-in**

If the account has no other membership, role or operator grant anywhere, it is closed:

- Its address is replaced by the placeholder `deleted-<account id>@invalid`, encrypted the way addresses are.
- Its address index is computed from that placeholder, so the index is unique to the account and matches no real sign-in.
- Its name is cleared.
- The account's address-change rows have their addresses replaced the same way.
- Every session of the account is ended.
- The account row and its append-only sign-in history stay, without the address.

Otherwise, only the member sessions for this community end.

**What is kept**

- **Donations,** for 7 years. They are not linked to the contact. Laravel keeps them too.
- **On those donation rows:** the donor's name, email address and address index, encrypted as today.
- **Nothing else** about the parishioner is kept in that community.

**Answer, email and audit**

- The answer is 200 `{ deleted: true }`.
- After the commit, a confirmation email goes to the address the account had.
  - Subject "Your Parish Hub account has been deleted", plain text.
  - It names the community's Site Title and says that donation records are kept for 7 years for tax and audit purposes. The project owner confirmed this wording on 2026-12-17.
  - A failed email is logged by error class and does not undo the deletion.
- The audit row is `access.member.self_deleted`, actor `user`, with the account id and the deleted contact's id only.

A10d3 extends the deletion to the family members the parishioner added in the app that nobody else uses, and to their certificate requests. A3 extends it to push devices.

### Blocking an app member

Laravel blocked an app member by setting the user Inactive in Users & Roles, which stopped the sign-in code working. In core, app members hold no role, so they do not appear in Users & Roles.

- **Contact Details** shows a "Parish Hub app" line for a contact linked to an account that has a `mobile_app` membership and no role. It reads "Signed in to the app" or "Blocked from the app".
- **Who can block:** the same staff the existing Deactivate and Reactivate member actions allow, which is organisation owners and organisation admins. They see **Block from the app** and **Unblock**, each with a confirmation.
  - Block uses the existing `/v1/access/members/deactivate` route, then ends the account's member sessions.
  - Unblock uses `/v1/access/members/reactivate`.
- **Scope:** a membership belongs to the organisation, so a block covers every community of that organisation. The confirmation says so when the organisation has more than one community.
- **The `fromApp` flag:** a Block sent from Contact Details carries it.
  - With the flag, the route refuses an account that holds any role. Such an account is managed in Users & Roles.
  - Without the flag, the route behaves exactly as today, so staff deactivation in Users & Roles is unchanged.
- **A blocked member's codes still send,** as in Laravel, and a correct code then answers 403 `account_blocked`.
- **Audit:** the action uses the existing member-status audit actions.

### States and errors

- **Errors:** a malformed body is 400, an unknown community is 404, and a database failure is 503. A mail failure is never visible to the caller.
- **Logs** carry the route pattern, the status, the request id and an error class. They never carry the address, the code, the community id, the token or a database message.

## Data

Migration `0052_member_sign_in`, expand only.

### `identity.sessions`

- The kind check allows `member`.
- New nullable `member_org_id` and `member_community_id`, both `internal`.
- A new check, `sessions_member_binding`, requires both for `member` and neither for any other kind.
- A member session is stored as a second-factor session is: a refresh hash and family that are never handed out, `refresh_expires_at` equal to the access expiry, and no absolute expiry. `sessions_absolute_expiry` is therefore unchanged.

### `identity.otp_challenges`

- The purpose check allows `member_sign_in`.
- New nullable `community_id`, `internal`, required for `member_sign_in` and null otherwise.
- The code is stored as an HMAC, as today. The purpose sets the 6-digit length.

### Other check changes

- `identity.session_events`: the method check allows `member_email_code`.
- `app.organisation_members`: the source check allows `mobile_app`.

### Closing an account

There is no new function. `closeAccount` in the identity module does it in TypeScript, in one identity transaction, because addresses are encrypted with the key service and indexed with an HMAC computed in TypeScript:

- it encrypts the placeholder `deleted-<account id>@invalid` and computes its index, then rewrites the account's address, index and name;
- it rewrites the addresses on the account's address-change rows the same way;
- it ends every session of the account.

The identity role can already update those rows (migration 0035 removes only its delete), so no grant changes.

### `app.self_delete_member(p_user uuid)`

A new `SECURITY DEFINER` function, following ADR 0026's pattern: `search_path = pg_catalog, app`, `OWNER TO migrator`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO app`.

- **Guards:**
  - the tenant scope is set;
  - the account holds no role in that organisation;
  - the account has a link in the scoped community;
  - the linked contact is not the only visible guardian of a minor.
- **What it deletes:** the rows listed under "What is deleted at once" above, for that one contact. The statements are copied from the purge in migration 0045, but without the 720-hour wait, without the skip for linked contacts, and voiding every pending invitation.
- **What it returns:** one boolean, whether the account still has a membership or a role in any organisation. That is the only cross-organisation fact it reads.
- **Callers:** exactly one, pinned by a repository scan.

### Not changed

- No new personal-data column.
- Nothing becomes encrypted or unencrypted.
- Nothing is reclassified.

## Rules touched

- **Authentication:** a new session kind with no second factor, limited to the member routes and to one community (ADR 0039). Staff keep their second factor (ADR 0022), unchanged.
- **Tenancy:** member routes run in the community's scoped transaction. The definer function is bound to one account and reads across organisations for one boolean only.
- **Minors:**
  - A minor's contact is never eligible, linked or matched by register.
  - Delete my account refuses a minor's only guardian.
  - A contact that becomes a minor after sign-in loses access on the next call.
- **Erasure:** a parishioner may delete their own contact although it is linked to an account (ADR 0040 amends ADR 0020). Their membership is removed without ADR 0029's function (ADR 0040 amends ADR 0029).
- **Retention:** donations, with the donor's name, email address and address index, are kept for 7 years.
- **Permissions:** blocking uses the existing Deactivate and Reactivate authorisation, which is organisation owners and admins. There is no new permission or entitlement key; the member routes use `mobile.listing`.
- **Residency:** codes and confirmations go through the existing SES sender in `ap-southeast-2`.

## Contracts

- **Routes:** `apps/api/src/member-routes.ts`. All are `POST` on the API hostname, at fixed paths, with ids in the bodies and `billing: "exempt"`:
  - `/v1/member/auth/start`
  - `/v1/member/auth/verify`
  - `/v1/member/register`
  - `/v1/member/account/delete`
- **Contracts:** `packages/contracts/src/member.ts`, holding the Zod bodies and answers.
- **Errors:** `code_invalid`, `account_blocked`, `staff_account`, `sole_guardian`, `rate_limited`.
- **Identity:**
  - the `member` session kind;
  - `readSession(..., { kinds: ["member"] })`, returning the bound organisation and community;
  - `startMemberSignIn` and `verifyMemberSignIn`, with the purpose and community passed in, never hard-coded;
  - `endMemberSessions(userId, communityId?)`;
  - `closeAccount`;
  - `OtpMail` gains the purpose `member_sign_in`, with the Site Title.
- **Access:**
  - `enrolMember(tx, scope, userId, email)`;
  - `selfDeleteMember(tx, scope, userId)`;
  - `memberAccess(tx, scope, userId)`, the per-call re-check;
  - the deactivate route's `fromApp` flag.
- **People:**
  - a reader for the visible adult contact with an address in the scoped community, matched on the email index only;
  - an address-in-use check that also sees hidden contacts, for register;
  - `createPerson`'s source type gains `mobile_app`.
- **Mail:** a new `MemberAccountMail` port, with an SES adapter, for the deletion confirmation.
- **Audit:** `access.member.self_deleted`.
- **Session events:** method `member_email_code`.
- **Events:** none are published.

## Risks

- **A member token reaching a staff route.** Staff routes read only `tenant` sessions. A test sends a member token to every production route except the member routes and expects 401, as the support-session test does for support tokens.
- **A staff token acting as a parishioner.** The member routes read only `member` sessions, and the same test sends every other kind of token to them.
- **Guessing codes.**
  - Six digits, with 5 tries per code and 5 codes an hour, would allow about 25 guesses an hour per address.
  - The lockout caps this at 10 wrong tries an hour per address and community, about 1 in 100,000 an hour.
  - Codes are HMACs, single use and bound to one community.
- **Locking a parishioner out.** Anyone who knows an address can make 10 wrong tries and stop that parishioner signing in for an hour. This is accepted:
  - the lockout lasts only an hour;
  - the source limit slows it;
  - Laravel's lack of a lockout was worse.
- **Account discovery.**
  - Start and register answer 204 for every address, at once. The work that depends on the address (the account lookup, the code, the send, the contact save) runs after the answer.
  - Verify gives the same 422 for an unknown address and a wrong code.
  - The block is checked only after a correct code.
- **A stolen phone.** The token lasts 30 days. Delete my account, Block, and a staff edit to the contact end it, through the per-call re-check.
- **Deleting the wrong contact.** The definer deletes only the contact linked to the calling account in the scoped community. Tests cover another community, another organisation, a minor, a sole guardian, a live and an expired pending invitation, and a shared household.
- **Closing an account someone still needs.** The close is refused for any role in that organisation or any operator grant. It is skipped when the account is used in any other organisation.
- **A failed close after the commit.**
  - The contact, the link and the membership are already gone, so the per-call re-check refuses the token and the account reaches nothing.
  - The failure is logged as `member.close_failed`, with the account id only.
  - A runbook step this chunk adds, `docs/runbooks/member-account-close.md`, finds those log lines and runs the close for each account.
  - No alarm is added, because that would be an infrastructure change.
- **Rollback.** Expand only. The new values are unused by older code, and the definer function has one caller.

## Laravel parity

| Laravel                                                                                                                                                    | Core                                                                                                                                                                                                                                                                         | Why                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `send-otp` always answers `success`; a 6-digit code, valid for 10 minutes, sent by Brevo or mail                                                           | **Kept**: always 204, 6 digits, 10 minutes, sent by SES                                                                                                                                                                                                                      | —                                                                                              |
| `send-otp` makes a user for a contact with that address                                                                                                    | **Kept**. The account is made at verify, once the code proves the address                                                                                                                                                                                                    | —                                                                                              |
| `verify-otp`: 422 for a bad or expired code, 403 for an inactive account, 5 tries                                                                          | **Kept**. The block is checked only after a correct code, and there is an hourly lockout                                                                                                                                                                                     | Laravel told anyone that an address was blocked, and had no lockout                            |
| `verify-otp` answers `token, user{id,name,email,avatar:null}`                                                                                              | **Kept**, in core's shape. A10d2 maps it to the legacy shape                                                                                                                                                                                                                 | —                                                                                              |
| Sanctum token, 30 days, pruned daily                                                                                                                       | **Kept**: a member session, 30 days, no refresh                                                                                                                                                                                                                              | Owner decision 2026-12-17                                                                      |
| A session cookie was also accepted                                                                                                                         | **Dropped**: bearer only                                                                                                                                                                                                                                                     | —                                                                                              |
| `register` updates or creates the contact by address, and returns `contact_id` and `user`                                                                  | **Changed**: it creates only when no contact has that address, and answers 204                                                                                                                                                                                               | Otherwise anyone could overwrite a parishioner's details, or learn whether an address is known |
| `register` errors come back as `{status:"failed",reason}` with HTTP 500                                                                                    | **Changed**: 400 for a bad body                                                                                                                                                                                                                                              | Real status codes                                                                              |
| An app review account with a fixed code                                                                                                                    | **Out of this chunk**: a named follow-up for A10d2, before the next store submission                                                                                                                                                                                         | Core stores none (§11.1)                                                                       |
| `DELETE mobile/account` deletes at once and refuses staff                                                                                                  | **Kept**. "Staff" means a role in that organisation, or an operator                                                                                                                                                                                                          | Core has more than one organisation                                                            |
| It deletes the contact, life events, family membership, RSVPs, certificate requests, push devices, announcement recipients, newsletter sign-ups and tokens | **Kept**, for what core has now: the contact and its dependents, an empty family, RSVPs, form submissions and sessions. Certificate requests and app-added family members come with A10d3, and push devices with A3. Core has no newsletter or announcement-recipient tables | —                                                                                              |
| It deletes the user                                                                                                                                        | **Changed**: the account is closed (address replaced, name cleared, sessions ended) when nothing else uses it                                                                                                                                                                | The append-only sign-in history refers to it                                                   |
| It keeps donations and orders                                                                                                                              | **Kept**: donations, with the donor's name, email address and address index. Core has no orders                                                                                                                                                                              | 7-year retention                                                                               |
| It sends no email                                                                                                                                          | **Changed**: a confirmation email                                                                                                                                                                                                                                            | Owner decision 2026-12-17                                                                      |
| It deletes a sole guardian, leaving the child without one                                                                                                  | **Changed**: refused, with a message to contact the parish office                                                                                                                                                                                                            | Safeguarding                                                                                   |
| Users &amp; Roles lists app members, with an Inactive status that blocks sign-in                                                                           | **Changed**: app members show on Contact Details, with Block and Unblock                                                                                                                                                                                                     | In core, Users &amp; Roles is for staff roles, and app members hold none                       |

**Confirmed by the project owner (AGENTS §12), 2026-12-17:**

- the sole-guardian refusal;
- app members on Contact Details, with Block and Unblock, instead of Users & Roles;
- register never overwrites a contact;
- delete per community, with the account closed only when nothing else uses it;
- the confirmation email's wording: "Donation records are kept for 7 years for tax and audit purposes.";
- the review account deferred to A10d2;
- ADR 0039 and ADR 0040 accepted.

## Out-of-band

- **Sensitive:** yes (authentication, children's data, tenancy). Full spec and plan, and a second review.
- **ADRs:** ADR 0039 and ADR 0040, drafted with this spec and accepted with it, before any code.
- **Legal and privacy:** the confirmation email says donations are kept. Whether the client privacy notice needs a line about deleting an app account is a question for the project owner. This chunk does not change the notice.
- **Vendors and cost:** no new subprocessor, and no new resource billed by the hour or the month. SES is already in use.
- **Staging:** stays parked. The behaviour is covered by the next milestone staging proof.
