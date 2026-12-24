# ADR 0047: Announcement email and newsletter consent

Status: accepted (2026-12-23, Abdus Salam)
Date: 2026-12-23
Spec: `docs/specs/2026-12-23-announcement-email.md`
Changes: architecture §17 (Spam Act row), §18 and the module table; extends ADR 0046

## Context

Bulletins, notices and events are to email the community when they first go live. Newsletter sign-ups join that list. Laravel lets anyone sign up any address, and signing up again undoes an unsubscribe.

## Decision

1. **An item is emailed once, the first time it goes live.** The item and its queued email are written in one transaction.
2. **Publishing allows emailing Everyone.** Choosing contacts or groups also needs `people.view`. A support operator can't set it, and can't queue an email by any change.
3. **A newsletter sign-up counts only after its owner confirms by email.** Then the person is a contact, found or created by the rules public forms use. There is no second list of addresses.
4. **Only a confirmation lifts an unsubscribe.** Staff can't, and neither can an unconfirmed sign-up.
5. **The confirmed row is the consent record:** who, when, and which version of the words. It's kept for 1 year after it ends.
6. **Half of the daily email limit is kept for everything that isn't a broadcast or an announcement.** The sender reads the limit from SES and waits when half is used.

## Consequences

- One audience query, one unsubscribe rule and one deletion path cover every email to a list.
- A newsletter confirmation email also waits for the brake, so it can't use the half kept for sign-in codes.
- A person must give a first and last name to join the newsletter, because a contact needs both.
- People who can publish but not send broadcasts, such as content editors, can now email the community.
- The service may read the account's email limits (`ses:GetAccount`).
- A very heavy day delays broadcasts and announcements, and can stop them at 48 hours.

## Alternatives rejected

- **Newsletter addresses kept apart from contacts.** A second encrypted address list, with its own unsubscribe, deletion and matching rules.
- **Single opt-in with Turnstile.** It stops robots, not a person typing someone else's address.
- **Requiring `broadcasts.send` for the switch.** A content editor's items would silently go out without an email.
- **A daily cap for each community.** Fairer between parishes, but it doesn't protect sign-in codes when several send at once. It can be added later.
