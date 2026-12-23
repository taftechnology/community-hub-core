# ADR 0045: A parent's second step in the app

- Status: accepted (2026-12-22, Abdus Salam)
- Date: 2026-12-22
- Spec: docs/specs/2026-12-22-my-children-in-the-app.md
- Plan: docs/plans/2026-12-22-my-children-in-the-app.md
- Completes: [ADR 0044](0044-guardians-in-the-app.md) points 2 to 4, which left the choice of step to this chunk
- Amends: [ADR 0039](0039-member-sessions.md) (a member session may hold an open second step) and [ADR 0041](0041-community-hostnames.md) point 3 (two more public paths on the directory host)
- Related: [ADR 0022](0022-second-factor-for-staff.md) (staff second factor, unchanged)

## Context

A parishioner signs in to the app with an email code and keeps a token for 30 days. The project owner decided that a parent sees their own children only after a second step, because a phone left unlocked would show them. On such a phone the parent's email is usually open too.

## Decision

1. **The step is a passkey with user verification:** the phone's face, fingerprint or passcode, checked by core. An email code, a PIN and a check made only by the app are not a second step for this purpose.
2. **It opens one session for 5 minutes.** It never changes the session's kind, and it opens only the parent's own children, to read and to remove.
3. **Set-up needs an email code from the last 10 minutes,** or an open second step when the account already has an app passkey. Each set-up sends a notice to the account's address.
4. **The passkey belongs to the account and to the zone's apex domain.** One passkey works in every parish of that account. Core accepts it only from the app's own origins.
5. **App passkeys and staff passkeys never stand in for each other.** App passkeys are marked, every staff check leaves them out, and every app check reads only them.
6. **Recovery is a reset by an organisation owner or admin,** with a fresh second factor of their own. It deletes the account's app passkeys and ends its app sessions in that organisation. It also closes a second step open on the account's other app sessions, which stay signed in. There is no self-service reset, because it would rest on the inbox alone.
7. **A child who is 18 is no longer shown to the parent.** A date decides on the day; a year decides from 1 January after the year they turn 18. The record itself does not change.
8. **The directory host serves two public files,** the ones iOS and Android read to link the app to the domain. They hold public app identifiers only.
9. **One new opener for a guardian.** `people` gains a reader that opens a child's name, relationship, date or year of birth, and gender under the family's key, for a guardian whose `view` link it checks in the same transaction. Only the app's children list uses it. The Community Admin's View keeps its own opener, one field at a time.

## Consequences

- A parent who loses their phone, and whose passkey was not synced, contacts the parish.
- Until a parent has set up a passkey, whoever reads their inbox can sign in and set one up. ADR 0022 point 7 accepts the same for staff.
- A reset in one organisation also removes the passkey in the parent's other parish.
- A phone without a screen lock, or older than Android 9, cannot be used for this.
- Someone who knows the phone's passcode passes the step.
- Changing the platform's domain would end every app passkey.
- The step can protect other parishioner screens later, each by its own decision.
- No new vendor, AWS service or billed resource.

## Alternatives considered

- **Another email code.** Rejected: the inbox is on the same unlocked phone.
- **A PIN.** Rejected: it is set and reset through the same inbox, and has to be guarded against guessing.
- **The phone's face or fingerprint check, made by the app only.** Rejected: the server cannot tell, so a copied token would read children without it.
- **An authenticator app, as staff use.** Rejected: too hard for most parishioners.
- **A passkey for each parish's own hostname.** Rejected: the app has to list its domains when it is built.
- **A self-service reset after a waiting time.** Rejected: whoever controls the inbox can wait, and can delete the warnings.
