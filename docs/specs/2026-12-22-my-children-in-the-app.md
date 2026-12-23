# Spec: My children in the app (A10d3e)

Slug: my-children-in-the-app
Status: approved (2026-12-22, Abdus Salam)
Architecture refs: §1 rules 1, 2, 4, 5 and 7; §11.1 (member sessions); §12.1 (classification); §12.3 points 1, 2 and 6 (children); §13.3 and §13.6 (the app, community hosts); ADR 0017 point 3, ADR 0022 (staff second factor, unchanged), ADR 0039 (member sessions), ADR 0040 (self-deletion), ADR 0041 (community and directory hosts), ADR 0044 points 2 to 4; new ADR 0045 (the parent's second step)

## Problem

A parent can add their own child in the Parish Hub app (A10d3b) but cannot see the child afterwards or remove them. The project owner decided on 2026-12-21 that a parent sees and removes their own child only after a second step beyond the normal sign-in, because a phone left unlocked would show a child's details. The app and the server have no such step for a parishioner. ADR 0044 point 3 leaves the choice of step to this spec.

## The second step: a passkey

The parent confirms with **a passkey**: Face ID, a fingerprint, or the phone's own passcode. The phone signs a one-time challenge and core checks the signature.

| Choice                          | Works on an unlocked phone left on a table?                            | Checked by the server?                            | Result                                   |
| ------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------- |
| **Passkey**                     | Yes: it needs the face, finger or passcode each time                   | Yes                                               | **Recommended**                          |
| Another email code              | No: the parent's email is usually open on the same phone               | Yes                                               | Rejected                                 |
| A PIN made in the app           | No: whoever holds the phone can set or reset it through the open email | Yes                                               | Rejected                                 |
| Face ID checked by the app only | Yes                                                                    | No: a copied token would read children without it | Rejected                                 |
| An authenticator app, as staff  | Yes, when that app is locked                                           | Yes                                               | Rejected: too hard for most parishioners |

Core already checks passkeys for staff. This chunk reuses that code. It adds no vendor.

## Scope

In:

- Setting up a passkey for a parishioner, and confirming with it, on community hosts.
- A parent's own children: a list, and remove.
- The two public files that tell iOS and Android that the app may use passkeys for the platform's domain, on the directory host.
- In the admin: "Reset app passkey", for a parent who lost their phone.
- ADR 0045, with status notes on ADR 0017, ADR 0041 and ADR 0044.

Out:

- **The app release.** The app is another repository. What it needs is under "For the next app release". Until a release carries it, nothing changes for a parishioner.
- Editing a child in the app. A Community Admin does it in Family Records.
- Restoring a removed child in the app.
- A parent listing or removing their own passkeys in the app.
- Asking for the passkey anywhere else, such as at sign-in or before Delete my account.
- Linking a second parent as guardian from the app.

## Behaviour

Every answer carries `Cache-Control: no-store`, except the two public files. No answer tells a parishioner that a child exists before the second step passes.

### Setting up

- Allowed for a member session of this community whose account has no app passkey yet, and only **within 10 minutes of signing in with an email code**. Later, the answer is 403 `sign_in_again`: the app asks for a new code first. A copied 30-day token alone can therefore not set up a passkey.
- An account that already has an app passkey can add another (a new phone) only while the second step is open. At most five.
- The passkey must be one that checks the person (user verification). One that does not is refused.
- A right set-up opens the second step, because the person has just confirmed with their face, finger or passcode.
- After each set-up the account's own address gets an email (text under "Email").

### Confirming

- A right confirmation opens the second step on **that session only, for 5 minutes**. Another phone signed in to the same account stays closed.
- A challenge lasts 5 minutes, works once, and only for the account it was made for.
- A passkey belongs to the account, so a parent in two parishes sets it up once. Each parish's session is confirmed separately.

### My children

- Needs the second step open. Otherwise 403 `second_step_required`, the same whether or not the parent has children.
- Lists each child of whom the caller is a guardian with the `view` right, whoever added the child, oldest record first, at most 50. A deleted child is not listed.
- Each child has `id`, `name`, `relationship`, `date_of_birth` (`YYYY-MM-DD` or null), `birth_year` (four digits, only when there is no date, otherwise null) and `gender` (`Male`, `Female`, `Other` or null). Nothing else: no email, phone, address, life event, group or other guardian.
- `relationship` is the value chosen when the child was added in the app. When none is stored, as for a child staff added, it is `Child`. A second guardian sees the same stored word.
- A child held with neither a date nor a year is listed, with both null.
- When staff have deleted the family, the list is empty and a removal is 404, until the family is restored.
- **From 18 the parent no longer sees them.** A child whose date says 18 or over today, in Sydney, is left out; one known by year is left out from 1 January after the year they turn 18 (ADR 0044 point 5). The record is unchanged, and a Community Admin still sees it. This rule is new: ADR 0044 decides when a child counts as 18, not what the parent sees then. Approved by the project owner on 2026-12-22.
- Each answer with at least one child writes one audit row, `people.minor.guardian_viewed`, with the ids of the children shown. If the row cannot be written, no child is shown.

### Removing a child

- Needs the second step open, and the child must be one the list would show.
- It is the staff Delete: hidden for 720 hours, restorable by a Community Admin in Family Records, then erased. A second guardian does not block it.
- Success: `{success: true, message: "Your child's record was removed. Your parish can restore it for 30 days."}`
- Any other id gets one answer, 404 "Child not found": unknown, another family's, an adult, a child already removed, a guardian without `view`. Each writes one ids-only denial row, `people.permission.denied` with the purpose `people.minor.guardian_removed`.
- In billing read-only the list still answers, and a removal answers the not-available 404, as removing an adult does.
- Two removals at once: the first succeeds and the second answers 404.

### Order of checks, every call

A malformed id (remove only, 404), the member session and its community (401), the rate limit (429), the community (`mobile.listing` and `people.households`, and the passkey settings; otherwise 404), an active member linked to a visible adult contact (401), then the second step (403), then the work.

Limits: 10 set-up and confirm calls a minute for each account and community (`app.second_step`); removing shares the family limit of 10 a minute; the list allows 30 a minute.

### In the admin

- The "Parish Hub app" panel in Contact Details shows "App passkey: set up" or "not set up", and a **Reset app passkey** button when one is set up. It is shown to the people who see the panel today: an organisation owner or admin.
- Reset asks for a fresh second factor ("Confirm it's you"), then a dialog: "Reset this person's app passkey? They will be signed out of the Parish Hub app. They sign in again with an email code and set up a new passkey. Only do this after you have made sure who is asking."
- It deletes every app passkey of that account and ends its app sessions in this organisation. It also closes a second step open on the account's app sessions in other organisations, which stay signed in, so that a lost phone does not keep an open step (added while building, stricter than first approved; PR #159). It never touches a staff passkey, authenticator or session.
- It writes one ids-only audit row, `access.member.app_passkey_reset`. The parent gets the reset email.
- Panel and button are unchanged in billing read-only: the state shows, the button does not.

### Delete my account

Unchanged, and it does not ask for the passkey. When the account is closed its app passkeys are deleted with it, as the existing code already does.

## Email

Sent by SES in Sydney, like the staff notices. No child, parish or device is named. A send failure is logged by kind only and undoes nothing.

- **Set up.** Subject: "A passkey was added to your Parish Hub account". Body: "A passkey was added to your Parish Hub account. It lets the person holding that phone see and remove your children's records in the app. If this was not you, contact your parish straight away and ask them to reset it."
- **Reset.** Subject: "Your Parish Hub passkey was reset". Body: "Your parish reset the passkey on your Parish Hub account and signed you out of the app. Sign in again to set up a new one. If you did not ask for this, contact your parish."

## Data

Migration `0060_member_passkeys` (the next free number when task 1 starts). Expand only.

| Column or check                             | Class    | Notes                                                                                             |
| ------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------- |
| `identity.passkey_credentials.for_member`   | internal | boolean, not null, default false. True only for a parishioner's app passkey.                      |
| check `passkey_credentials_member_verified` |          | a `for_member` row is `user_verified` and has an `rp_id`                                          |
| `identity.second_factor_events_event`       |          | gains `member_passkey_added`, which has no actor, and `member_passkey_reset`, which must have one |

- The open second step is the existing `identity.sessions.fresh_factor_at`, always null on a member session today. The time of sign-in is the session's expiry less its fixed 30 days. No session column is added.
- Identity tables have no `org_id` (§6.3). No `app` table changes.
- Nothing new is encrypted. A passkey row holds a public key, not a secret.
- Recovery note, in the migration: delete the `for_member` rows and the two new kinds of event, restore the checks, drop the column.

**Staff passkeys stay apart.** Three existing reads count any user-verified passkey without naming its domain: `second-factor.ts` and `email-otp.ts` when no admin origin is set, and `setup-code.ts`. An app passkey would make a staff account look as if it had a staff second factor. All three gain `for_member = false`, and a static test keeps every later read of the table to one side or the other.

## Rules touched

- **Rule 4 (children).** A guardian reading their own child is what the rule allows. This is the first path that does it, through one new opener for a guardian (ADR 0045 point 9). The Community Admin's View opener is not changed or shared. No other reader gains anything; operators and support sessions are refused by session kind.
- **Rule 1.** The parishioner opens their own family's data, signed in. Passkeys are checked in Sydney. Apple or Google may sync the passkey itself between the parent's own devices; it holds no parish data. Its label on the phone is the account's own email address, so the parent can recognise it.
- **Rule 5.** Ids in paths are opaque. No name, date, passkey id or email in a URL, log or audit row.
- **Entitlements:** `mobile.listing` and `people.households`, as today. **Permissions:** none new.
- **Consent and retention:** unchanged.

## Contracts

On community hosts, each at `/api/...` and `/api/v1/...`, marked `compat`:

| Call                                           | Answer when right                                               |
| ---------------------------------------------- | --------------------------------------------------------------- |
| `GET /mobile-app/second-step`                  | `{set_up, open_until, can_set_up}`                              |
| `POST /mobile-app/second-step/set-up/options`  | WebAuthn creation options, bytes as base64url                   |
| `POST /mobile-app/second-step/set-up`          | `{open_until}`                                                  |
| `POST /mobile-app/second-step/confirm/options` | WebAuthn request options, naming the account's own app passkeys |
| `POST /mobile-app/second-step/confirm`         | `{open_until}`                                                  |
| `GET /mobile-app/my-children`                  | `{children: [...]}`                                             |
| `DELETE /mobile-app/my-children/{id}`          | the message above                                               |

Each is wrapped as `{success: true, data}`. A refusal is `{success: false, code, message}` with these codes: `sign_in_again`, `second_step_required`, `not_set_up` (409, confirming with no passkey), `too_many_passkeys` (409) and `not_confirmed` (422, one answer for every failed set-up or confirmation).

On the directory host (the zone's apex), public, no personal data, `Cache-Control: public, max-age=3600`:

- `GET /.well-known/apple-app-site-association` (`application/json`, no redirect)
- `GET /.well-known/assetlinks.json`

Staff, on the API host: `POST /v1/access/members/app-passkey/reset` with `{communitySlug, userId}`; `POST /v1/access/members/app-status` gains `passkey: boolean`.

**Settings,** all public values, unset by default: `APP_PASSKEY_IOS_APP_ID`, `APP_PASSKEY_ANDROID_PACKAGE` and `APP_PASSKEY_ANDROID_CERT_SHA256` (one or more fingerprints). Service start fails when one is malformed or only some are set. While they are unset, the seven app calls and the two files answer 404, and the app shows no children entry.

**The passkey's domain** is the apex, `COMMUNITY_HOST_ZONE`, because the app has to name its domains when it is built and cannot list every parish. Core never accepts an older passkey stored without a domain, and always requires the person to be checked. It accepts a passkey only from `https://<apex>` (iOS) or `android:apk-key-hash:<hash>` of a listed signing certificate (Android). A web page on a parish's subdomain is therefore refused.

No event, website collection, island or block.

## Risks

- **A child shown to the wrong person.** The query joins the caller's own guardian link with `view`, under the community's row-level security. Must-fail tests: another adult of the family, a guardian without `view`, a guardian in another community, a hidden child, no second step, an expired one, and one opened on another session.
- **A passkey accepted where it should not be.** Tests: a staff passkey here and an app passkey on every staff and operator check; another origin; a used, expired or other account's challenge; no user verification.
- **Someone who can read the parent's email sets up the passkey first.** Before the parent has one, whoever reads their inbox can sign in and set one up on their own phone, then see and remove the children. The notice email is the only warning. ADR 0022 point 7 accepts the same window for staff with no factor. Accepted by the project owner on 2026-12-22.
- **A script on the apex website** could ask a parent's phone for the passkey, but would still need the parent's app token. The runbook requires that the apex serves no content written by users before the settings are switched on.
- **A reset by the wrong request.** Someone pretending to be the parent could ask for it, and would still need the parent's inbox. The dialog tells staff to make sure who is asking.
- **A reset reaches the parent's other parish.** The passkey belongs to the account, so one organisation's reset removes it everywhere. The parent sets it up once more. No data crosses. Accepted by the project owner on 2026-12-22.
- **Someone who knows the phone's passcode** passes the step, as with a banking app.
- **Old phones.** Passkeys need Android 9 or later and a screen lock. Without them the parent sees "Set a screen lock on your phone, or contact your parish", and a Community Admin helps them.
- **A parent hides a record staff created,** sacraments included. Accepted in ADR 0044; the parish has 30 days to restore it.

## Laravel parity

| Laravel                                                          | Core                                                                           | Why                          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------- |
| My Family shows every child, every field, to every family member | changed: only the guardian, five fields, after the second step                 | rule 4; ADR 0044 point 2     |
| Each child's email, phone, address and initials                  | changed: not sent (ADR 0044 point 2). The app makes the initials from the name | rule 4                       |
| Any family member removes a child                                | changed: only a guardian, after the second step                                | ADR 0044 point 4             |
| Removing leaves the child's contact behind                       | changed: hidden, restorable for 30 days, then erased                           | owner decision 2026-12-20    |
| A child who turns 18 stays in the list                           | changed: no longer shown to the parent                                         | an adult's data is their own |

Nothing is dropped.

## For the next app release

- Add a passkey library (`react-native-passkeys`, MIT, is the candidate) and the associated domain `webcredentials:<apex>`.
- My Family gains "My children", shown to every signed-in parishioner so it hints at nothing. It asks for the passkey, or offers to set one up, then lists the children.
- The app keeps the children in memory only: never in storage, and cleared when the step closes or the app goes to the background.
- Remove asks: "Remove this child's record? Your parish can restore it for 30 days."
- Plus what A10d3b and A10d3d already list: "Is this person under 18?", the year of birth, first and last name, the server's message on a refused add, the date saved one day early, and RSVP with email.

## Cost

None. No new AWS resource, vendor or billed service.

## Out-of-band

- **ADR 0045** (privacy and authentication): approved by the project owner with this spec on 2026-12-22.
- **Before the settings are switched on (project owner):** the Apple team id and the Android signing fingerprints; the two files must be reachable at the apex. The production apex is still served by the old site, so until the cutover the same two files must be put there. A runbook lists the steps.
- **Proof on real phones.** The settings stay unset in every environment until the milestone proof has set up and used a passkey on one iPhone and one Android phone. Apple's and Google's rules for the two files are checked there too.
- **Staging** stays parked. The next milestone proof covers this chunk with A10d3a to A10d3d.
- No legal sign-off and no new subprocessor.
