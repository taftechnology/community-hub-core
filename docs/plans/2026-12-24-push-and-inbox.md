# Plan: Push notifications and the app inbox

Spec: docs/specs/2026-12-24-push-and-inbox.md
Slug: push-and-inbox
Status: approved (2026-12-24, Abdus Salam)
Branch: feat/2026-12-24-push-and-inbox

One pull request, one migration wave (expand only). Each task is one commit with its tests first. Database tests run against real Postgres through the `app` role. Tasks 4, 5 and 7 touch different files and can run at the same time after Task 3. Task 6 follows Task 5.

## Task 1: tables, functions and grants (migration 0065, planned as 0064)

- **Files:** `modules/features/communications/{db/schema.ts,module.manifest.ts}`, `packages/db/drizzle/0065_*`, `packages/db/test/`.
- `app.push_devices`, `app.push_recipients`, `channel` on `app.broadcasts`, the wider check on `app.announcements`, the three functions, and the two deletion functions, as the spec's Data section. The manifest gains `communications.push`.
- **Tests:** RLS and FORCE RLS on both tables; another community sees nothing; the app role's exact grants; each function refuses a scope; `claim_due_broadcasts` never returns a push and `claim_due_pushes` never an email; a staff message can't be a push; existing rows read as email; a self-deletion and a purge delete the person's phones and nobody else's; the purge at 1 year and at 30 days. The two deletion functions start from their text in migration 0063, and the claim function from 0062.
- **Must not break:** rule 2, and the A3a and A3b tests, unchanged.

## Task 2: push in the communications module

- **Files:** `domain/announcement.ts`, new `domain/push.ts`, `infrastructure/{announcements,audience}.ts`, new `infrastructure/push-devices.ts`, `public/index.ts`.
- `itemChanged` runs once for each channel, always email first, and answers `{ email, push }`. Every query in `announcements.ts` that names `'email'` takes the channel instead. Push has its own audit actions. It takes whether push can be sent now. `readAnnouncements` reads both.
- The push audience: every phone, or the phones of chosen active adults. It shares the adult and membership rules with email's query, without its address and unsubscribe rules.
- Saving, removing and counting phones. The words and the payload live in `domain/push.ts`, which takes a type, an id and a title, and cuts the title at 200 characters.
- **Tests:** A3b's change table, run for push; one channel on and the other off, both ways; push settled as never when the service can't send; a request without `push` leaves it as it was; yes, yes again (which moves `last_seen_at`), no, first no; the link set, moved and cleared; a new token with the old one moves the row, or deletes the old row when the new one is already saved; an eleventh phone for one person is refused; the 2,000 daily limit, which doesn't stop a known phone; a minor, an Inactive contact and an archived group reach no phone when chosen; an email unsubscribe doesn't matter; the payload has exactly its named keys, for each platform, and stays under 4,096 bytes with the longest title.

## Task 3: the push sender, Apple and Google

- **Files:** new `infrastructure/push-sender.ts`, new `apps/api/src/push/{apple,google,push-settings}.ts`, new `apps/api/src/push-sender.ts`, the timer and `apps/api/src/{env,index}.ts`.
- Whether an item is live comes from the public lists' own rule, in `modules/features/engagement`, not from the email reader, which lets a PDF with no public copy through.
- `blockedReason` in `apps/api/src/broadcast-sender.ts` takes the plan keys to check, instead of naming email's. The hourly purge also calls `app.purge_push`.
- The lease helpers move out of `sender.ts` to a shared file, with no change in behaviour. The pass, the answers, the waits and the 4 in 15 minutes, as the spec's "How it works".
- Apple's adapter uses `node:http2`: one connection, opened again after it closes. A stream refused, or above the last one named when Apple closes the connection, wasn't taken. Google's uses `fetch`. Both sign with `node:crypto`. Tests run them against a local HTTP/2 server and a stub, never the real services.
- **Tests:** each row of the answers table for each platform; a crash leaves the marked phones `unsure` and the rest are still sent; a lost answer is `unsure` and never sent again; a connection that never opened puts the phones back; Google down while iPhones finish, and the other way round; a notification with only waiting phones takes the earliest time; one with unsure phones still finishes; a phone turned off between two batches isn't sent to; an item unpublished between two batches stops; an Apple 410 older than the last yes keeps the phone, and so does a dead token the phone no longer has; clearing the app id part way stops the next batch; a published PDF with no public copy isn't sent; the fifth notification in 15 minutes waits and then goes, with two senders at once too; one still waiting after 48 hours stops, with its phones `skipped`, also when the settings are off; a phone deleted between two batches is `skipped` and the notification finishes; a paused email service doesn't hold push, or the other way round; no token, title, app id or key in any log line or trace, on every answer; the signed tokens verify with the public key and carry the right claims; Apple's is made once in 30 minutes; a malformed `PUSH_KEYS` leaves the service running with push off; the exact request for each platform.

## Task 4: the app's routes

- **Files:** new `apps/api/src/compat/notification-routes.ts`, `apps/api/src/compat/{content-routes,home-routes}.ts`, a reader of public titles by id in `modules/features/engagement`, the route snapshot, `SESSION_ROUTES`/`PUBLIC_ROUTES`.
- The new route, the inbox and the settings flag. The check uses the verifier and the page the guest RSVP already has.
- **Tests:** the inbox in Laravel's shape; a signed-out first yes without a check is 403 `check_required` and saves nothing, with a failed check too; a saved phone, a moved token, a signed-in yes and any no need none; an unknown `previous_token` still needs one; the check's service being down is 503; an expired sign-in and one for another community count as signed out; a database failure is 503, never "signed out"; the limit; a yes to an unlisted or suspended community is 404, and a no still deletes the phone; `push_notifications` stays false; the inbox leaves out a chosen audience, an unpublished, deleted, expired or past item, another community's, and anything over 60 days or 30 entries; the new flag is false without the keys, with an app id that doesn't match, or without the plan.

## Task 5: staff routes and contracts

- **Files:** `packages/contracts/src/{announcements,bulletins,notices,events}.ts`, the three item route files, `apps/api/src/{announcement-routes,item-announcements,item-announcer}.ts`.
- `push`, `pushConfirmed`, `channel` on the count, and the push state on reads. Push has its own plan check, `people.view` check, id check, refusal code `push_confirm_required` and `sendingEnabled`, beside email's.
- **Tests:** A3b's route tests, run for push: who may choose, support sessions, the plan, suspended and read-only communities, another community's ids; 409 without `pushConfirmed`, and one confirmation doesn't stand for the other; a count for a chosen audience is refused; an older page's body changes nothing about push.

## Task 6: admin screens

- **Files:** `apps/ops/src/app-form.tsx`, `apps/admin/src/{announcement,announcement-confirm}.tsx`, the three item forms, the bulletin list switch and the notice buttons.
- The second section, on for a new item, with the reminder about titles, and one question for both channels, which shows the title.
- The ops console's hint for the push app id says what it now holds.
- **Tests:** component tests with axe for the section in every state; the question for email only, push only, both, and neither; no question when the email is off and no phone is reached; nothing sent when a count fails; read-only for a support session.
- Looked at in a browser at 1280 and 375 wide before the pull request.

## Task 7: Terraform

- **Files:** `infra/modules/aws-db-secrets`, `infra/modules/aws-ingress`, `infra/regions/au` and their tests. In `aws-kms-envelope` only a description changes: the new secret joins the list it already takes.
- A secret named `push`, with no value in Terraform, following Turnstile's. `enable_push`, false by default, decides whether the task gets `PUSH_KEYS`.
- **Tests:** no environment entry when it's off; exactly one secret entry when it's on; the execution role may read this one secret and no wider pattern; the secret has no version in Terraform; no var file turns push on.
- **Probed on 2026-12-23** in a scratch copy, with `override_during = plan` and no apply: `aws-db-secrets` 2, `aws-ingress` 46 and `regions/au` 17 runs passed, and the change in row 20 below failed its check.

## Task 8: documents

- ADR 0048, `architecture.md` (§12.3 rule 10, §13.5, §21.1, Q6, the module table), `docs/roadmap.md` (A3c done without articles, whose switches move to the C3 row; the app's side joins A10d3f; next chunk), `docs/work-split.md`, new `docs/runbooks/push-setup.md` (Apple's key, Google's service account, the project id, the check with one test phone, changing a key, switching it off), `docs/runbooks/apply-staging-au.md`.

## Security settings and the change that must break each test

| #   | Setting                                            | Change                              | Test that fails                                     |
| --- | -------------------------------------------------- | ----------------------------------- | --------------------------------------------------- |
| 1   | FORCE RLS on both new tables                       | remove it from one                  | schema test (1)                                     |
| 2   | The new functions refuse a scope                   | remove the check from one           | migration test (1)                                  |
| 3   | The email sender never takes a push                | drop the channel filter             | claim test (1)                                      |
| 4   | A deleted person's phones go                       | drop the delete from one function   | deletion test (1)                                   |
| 5   | Minors are left out of a chosen audience           | drop `is_minor = false`             | audience test (2)                                   |
| 6   | The payload holds only its named fields            | add the item's text                 | payload test (2)                                    |
| 7   | A no deletes the phone                             | keep the row                        | device test (2)                                     |
| 8   | A signed-out yes clears the link                   | keep `person_id`                    | device test (2)                                     |
| 9   | A lost answer is never sent again                  | put the phone back to `pending`     | sender test (3)                                     |
| 10  | Nothing about a phone, title or key is logged      | log the request's address           | log test, with an answer that repeats the token (3) |
| 11  | A phone turned off isn't sent to                   | skip the check in the batch         | sender test (3)                                     |
| 12  | An unpublish stops the next batch                  | skip the item check                 | sender test (3)                                     |
| 13  | Another community's sign-in doesn't link a phone   | skip the community check            | route test (4)                                      |
| 14  | The inbox never lists a chosen audience            | drop the audience filter            | inbox test (4)                                      |
| 15  | The inbox lists only public items                  | read titles without the public rule | inbox test (4)                                      |
| 16  | Choosing people needs `people.view`                | drop the check for push             | route test (5)                                      |
| 17  | A support session can't cause a notification       | drop the check for push             | route test (5)                                      |
| 18  | Publishing with push needs `pushConfirmed`         | accept `emailConfirmed` instead     | route test (5)                                      |
| 19  | A chosen audience has no count                     | answer the number                   | route test (5)                                      |
| 20  | The task gets no key when push is off              | always pass the secret              | Terraform test (7)                                  |
| 21  | The app role's grants on `push_devices`            | allow it to update `community_id`   | grants test (1)                                     |
| 22  | 60 calls a minute                                  | drop the limiter                    | route test (4)                                      |
| 23  | 2,000 new phones a day                             | drop the count                      | device test (2)                                     |
| 24  | 4 notifications in 15 minutes                      | drop the count                      | sender test (3)                                     |
| 25  | A no works in a suspended community                | check the community first           | route test (4)                                      |
| 26  | The app isn't told push works when it doesn't      | always answer true                  | settings test (4)                                   |
| 27  | A signed-out first yes needs the check             | save before checking                | route test (4)                                      |
| 28  | An unknown `previous_token` doesn't skip the check | skip it when the field is present   | route test (4)                                      |
| 29  | The services' addresses are fixed                  | read the token address from the key | adapter test (3)                                    |
| 30  | A wrong setting deletes no phone                   | delete on `BadDeviceToken`          | sender test (3)                                     |
| 31  | Clearing the app id stops push                     | don't read it for each batch        | sender test (3)                                     |
| 32  | Only an item anyone can read is sent               | use the email reader                | sender test (3)                                     |

Each change is made once, seen to fail, put back and reported. The weakened code is never committed.

## Rollback

Clearing the push app id in the ops console stops push within a minute, and the app hides its switch. `enable_push = false` and an apply takes the keys away. Reverting the code leaves the new tables unused, and the old sender still takes email only.

## How it's proved

The next milestone staging proof covers the staff switch, the audiences, the inbox, the question before publishing and the route with its check. Sending to a real iPhone and a real Android phone needs the new app and test keys, so A10d3f proves that before production is switched on.
