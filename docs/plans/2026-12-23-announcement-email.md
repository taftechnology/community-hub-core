# Plan: Announcement email and the newsletter

Spec: docs/specs/2026-12-23-announcement-email.md
Slug: announcement-email
Status: approved (2026-12-23, Abdus Salam)
Branch: feat/2026-12-23-announcement-email

One pull request, one migration wave (expand only). Each task is one commit with its tests first. Database tests run against real Postgres through the `app` role. Tasks 5 and 6 touch different files and can run at the same time. Task 7 follows Task 5, whose contracts it uses.

## Task 1: tables, functions and grants (migration 0063)

- **Files:** `modules/features/communications/db/schema.ts`, `packages/db/drizzle/0063_*`, `packages/db/test/`, the person source "Newsletter" in `modules/core/people` and `packages/contracts`.
- `app.announcements`, `app.newsletter_sign_ups`, the new columns on `app.broadcasts` and `app.email_unsubscribes`, and the three definer functions, as the spec's Data section. The two deletion functions gain the newsletter rows. `drizzle-kit generate` runs in a scratch copy, because it would overwrite an older snapshot.
- The audience readers count a block only while `lifted_at` is null. `blockRecipient` clears `lifted_at` on a conflict instead of doing nothing, and ends the newsletter.
- `app` gains `UPDATE` on `scheduled_at` in `app.broadcasts` and on `lifted_at` and `created_at` in `app.email_unsubscribes`.
- **Tests:** RLS and FORCE RLS on both new tables; another community sees nothing; `app` can update only the named columns; each function refuses a scope; the text check allows null text for an announcement only; existing broadcast rows read as before; a purge and a self-deletion remove the newsletter rows and leave the unsubscribe; the sign-up purge deletes at 7 days and at 1 year after the end; unsubscribe, lift, unsubscribe again is blocked.
- **Must not break:** rule 2, and A3a's tests, unchanged.

## Task 2: audiences and announcements in the communications module

- **Files:** `infrastructure/audience.ts`, new `infrastructure/announcements.ts`, `domain/announcement.ts`, `public/index.ts`.
- One audience query for the four choices and for an event. Group members and event RSVPs come from ports, as ids. Every choice goes through the same adult, address and unsubscribe rules.
- `itemChanged(tx, { type, id, wasLive, liveAt, setting? })`: writes the setting; then queues, moves, cancels, stops or skips, as the spec's "When it goes".
- **Tests:** a table of every change (draft, scheduled, live, moved, unpublished, republished before and after going live, deleted, switched on after going live, time passed with no write) against the outcome; a minor in a chosen group is left out; a chosen contact who unsubscribed is left out; an Inactive contact is in Everyone only with a confirmed newsletter for their present address, and in no other audience; an archived group reaches nobody; an empty choice, 501 contacts and 101 groups are refused; two saves at once queue one email; a queued email moved into the past goes at once; a cancelled one is `withdrawn` and a later publish queues again; each audit row.

## Task 3: the sender learns announcements, and the daily brake

- **Files:** `infrastructure/sender.ts`, `domain/bulk-mail.ts`, new `apps/api/src/mail/ses-send-quota.ts`, `apps/api/src/broadcast-sender.ts`.
- For an announcement, `prepare` asks the item port for its subject, text and live state at each pass. Gone means stopped as `withdrawn`; live later moves the message to that time, `scheduled_at` and `next_attempt_at` together. `mark` asks again whether the item is live, in the same transaction that marks the person. `module.engagement` is checked with the other sending checks.
- The brake reads the quota at most every 5 minutes, before a pass.
- **Tests:** all of A3a's sender tests pass unchanged; an item unpublished between two passes stops, and so does one unpublished between two people in one pass; a time zone change moves the message instead of stopping it; a community without `module.engagement` isn't sent to; an edited text reaches only the people still waiting; a deleted event stops its message; the brake holds at half, counts its own sends since the last reading, lets go below half, uses the last answer for 1 hour and then holds. The hourly purge also calls `app.purge_newsletter_sign_ups`.

## Task 4: engagement tells, and bulletins publish on time

- **Files:** `modules/features/engagement/infrastructure/{bulletins,notices,events}.ts`, a new port and `domain/announcement-text.ts`, `apps/api` wiring, the timer.
- Every write that can change whether an item is live calls the port inside its own transaction. The item reader and the HTML-to-text converter live here. The converter works on the already cleaned HTML and needs no new package.
- Bulletin save and switch compare the locked row with their earlier read. If it changed, they roll back, remove their own public copy and start again, at most 3 times and then a conflict. File copying stays outside the transaction.
- The timer calls `app.due_bulletin_communities` once a minute, then `promoteDue`.
- **Tests:** a list of every write method against the port call it makes, which fails when a new write method isn't listed; the port throwing rolls the item back; a scheduled bulletin publishes with nobody looking, and its email is queued by that publish and not before; a save that loaded before a publish can't put the bulletin back to scheduled; a PDF saved at the moment it's published keeps one public copy, and a PDF put back to draft or scheduled at that moment has none; a notice dated ahead goes at 8:00 am in the community's zone, across a daylight saving change; an event that's over and an expired notice aren't emailed; the converter on headings, lists, links, entities, a script tag and 5,000 characters; the meeting link is in the email only for an online or hybrid event, as in the public projection.

## Task 5: staff routes and contracts

- **Files:** `packages/contracts/src/{announcements,bulletins,notices,events,broadcasts}.ts`, the three item route files, `apps/api/src/{announcement-routes,broadcast-routes}.ts`.
- The optional `announcement` and `emailConfirmed`, the audience count, the state on reads, `eventId` on broadcasts, and the month count.
- **Tests:** a content editor can email Everyone and is refused contacts and groups; a support session can't change the setting, isn't shown who was chosen, can't queue or move an email by any write, and its other saves keep the setting; a save without `people.view` keeps the chosen audience; 409 without `emailConfirmed`; no plan key; suspended and read-only communities; another community's contact, group or event id is refused; an old client that sends no `announcement` changes nothing.

## Task 6: the newsletter

- **Files:** `modules/features/communications/infrastructure/newsletter.ts`, `apps/api/src/{newsletter-routes,newsletter-page}.ts`, `apps/api/src/forms-contact-port.ts` (the new source), a `NewsletterMail` port and `apps/api/src/mail/ses-newsletter-mail.ts`, the route snapshot.
- Sign-up through `public-submit-kit`. Confirming checks `people.directory`, then calls `resolveContactIn` with the email only and the source `newsletter`.
- **Tests:** the same answer for a new, known, unsubscribed and limited address; 503 for everyone when the community can't send, sending is off or the brake is on; the third-a-day and 200-a-day limits; confirming without `people.directory` creates nothing; confirming works in a suspended community; under 18 stores nothing; GET writes nothing; confirming twice is one row, and a used link can't lift a later unsubscribe; a forged, expired or other community's link does nothing; a confirmed address lifts the block and is emailed again; an unconfirmed one isn't; a deleted contact isn't linked and nothing is lifted; the token, name and address are in no log line.

## Task 7: admin screens

- **Files:** `apps/admin/src/`: a shared announcement section and audience picker, the three item forms, the bulletin list switch, the notice approve and active buttons, the RSVP report, Broadcast Messages compose and history, Contact Details, the Dashboard card.
- **Tests:** component tests with axe for the section in every state; the confirm step on every path that publishes; the pickers hidden without `people.view`; read-only for a support session; nothing sent when the count fails.
- Looked at in a browser at 1280 and 375 wide before the pull request.

## Task 8: Terraform

- **Files:** `infra/regions/au/ses.tf` and its tests. `ses:GetAccount` for the task role, only when SES is on.
- **Tests:** the new statement holds that one action, and the send statement is unchanged.

## Task 9: documents

- ADR 0047, `architecture.md`, `docs/roadmap.md` (A3b done, A3c next), `docs/work-split.md` (C5's newsletter form and the contract it calls), `docs/runbooks/production-email.md` (the daily limit step now names the brake) and `docs/runbooks/apply-staging-au.md` (Terraform's `ses:GetAccount` before the new version).

## Security settings and the change that must break each test

| #   | Setting                                          | Change                                     | Test that fails     |
| --- | ------------------------------------------------ | ------------------------------------------ | ------------------- |
| 1   | FORCE RLS on both new tables                     | remove it from one                         | schema test (1)     |
| 2   | The definer functions refuse a scope             | remove the check from one                  | migration test (1)  |
| 3   | Minors are left out of every audience            | drop `is_minor = false`                    | audience table (2)  |
| 4   | Once only                                        | let `outcome` go back to null on unpublish | change table (2)    |
| 5   | An item that isn't live is never sent            | ignore the live answer                     | sender test (3)     |
| 6   | Half of the daily limit is kept                  | compare with the whole limit               | brake test (3)      |
| 7   | The email is queued in the item's transaction    | call the port after the commit             | rollback test (4)   |
| 8   | Choosing people needs `people.view`              | drop the check                             | route test (5)      |
| 9   | A support session can't change the setting       | drop the check                             | route test (5)      |
| 10  | Publishing with an email needs `emailConfirmed`  | drop the check                             | route test (5)      |
| 11  | GET doesn't confirm a sign-up                    | confirm on GET                             | page test (6)       |
| 12  | Only a confirmed sign-up lifts an unsubscribe    | lift it at sign-up                         | newsletter test (6) |
| 13  | The sign-up answer never says who is on the list | answer differently for a known address     | newsletter test (6) |
| 14  | An under-18 sign-up stores nothing               | store it                                   | newsletter test (6) |
| 15  | Unsubscribing again blocks again                 | leave `lifted_at` set on a conflict        | block test (1)      |
| 16  | A stale save can't undo a publish                | decide from the earlier read               | race test (4)       |
| 17  | A support session can't queue an email           | drop the check                             | route test (5)      |
| 18  | No confirmation email while the brake is on      | skip the check                             | newsletter test (6) |
| 19  | An unpublish stops the next person's email       | drop the check in `mark`                   | sender test (3)     |

Each change is made once, seen to fail, put back and reported. The weakened code is never committed.

## Rollback

`BROADCAST_MAIL_ENABLED = false` stops every broadcast and announcement within one email, and newsletter confirmations with them. Reverting the code leaves the new tables and columns unused, and existing broadcasts still read. A bulletin that's due would again wait for someone to open the list.

## How it's proved

The next milestone staging proof, with verified synthetic addresses: a bulletin scheduled ahead publishes and emails on time with nobody signed in; a notice emails one chosen group; an event is unpublished before its time and nobody is emailed; a newsletter sign-up is confirmed and gets the next announcement.
