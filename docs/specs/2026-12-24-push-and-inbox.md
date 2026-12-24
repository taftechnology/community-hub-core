# Spec: Push notifications and the app inbox

Slug: push-and-inbox
Status: approved (2026-12-24, Abdus Salam)
Architecture refs: §1 rules 1 to 5, D13, §7.3, §12.1, §12.3 rule 10, §13.5, §13.6, §17, §21.1 (APP 8), Q6; ADR 0034, ADR 0041, ADR 0046, ADR 0047
Roadmap row: Push and the app inbox (lane A, A3c)
Sensitive: yes (tenancy, a new personal-data table, children's data, a public write, two overseas providers), so it has the full plan and a second review

## Problem

Laravel notifies people's phones when a bulletin, notice or event is first published. In core the app is told that notifications don't exist: its switch is hidden and its inbox is always empty. Staff can only email.

## Scope

In:

- The service's side of the app's notification switch, for one community, with no sign-in needed.
- A push switch and its own audience on bulletins, notices and events. It goes once, when the item first goes live.
- Sending straight to Apple (APNs) and Google (FCM), behind a `PushProvider` port.
- The app's inbox: the last 60 days.

Out:

- **The app's side.** It needs a new release, which joins A10d3f. "What the app needs" below lists it. Until then core sends to nobody.
- Articles: core has none until C3, which adds its own switch.
- Push for Broadcast Messages. Laravel sends those by email only.
- Moving phones that said yes in Laravel. The new app registers them itself the next time the community is opened.
- Any apply, and switching sending on in production.

## Behaviour

### The switch in the app

`mobile-app/settings` gains `phone_notifications`. It's true when the service has its keys, the app's id in the ops console matches them, and the community has `communications.push`. The old `push_notifications` stays false for good: the installed app reads it, and would register a OneSignal id that core can't use.

`POST /api/mobile-app/phone-notifications` takes the phone's own Apple or Google token, `ios` or `android`, and yes or no.

- **Yes** saves the phone for this community. The app repeats it each time the community is opened, so it also marks the phone as still in use.
- **The check.** A yes from someone who isn't signed in, for a phone that isn't saved yet, needs a Turnstile token. Without one the answer is 403 `check_required`, and the app opens the check page that guest RSVPs already use. Nobody is asked again on the same phone: Apple and Google sometimes give a phone a new token, and the app then sends the old one with it as `previous_token`, which moves the saved row. If the new one is already saved, the old row is deleted.
- **No** deletes it. A first "no" saves nothing. A no needs no check and works even when the community is suspended or no longer in the app, so nobody is stuck with notifications on.
- **Signed in:** the phone is linked to that person's contact, only while they're signed in. The next yes without a sign-in clears the link. A sign-in that has expired or belongs to another community counts as signed out.
- **Limits:** 60 calls a minute for each address and community, because a whole parish may share the church's wifi. One person can have 10 phones in a community. A community takes 2,000 new phones a day. A person's eleventh phone gets 409. One that's already saved is never refused: it stays, linked to nobody. Past the daily limit a new phone gets 503, and phones already saved still work.
- A phone that hasn't opened the community for a year is deleted.

Laravel's two older routes, `notification-choice` and `push-subscription`, stay unserved in core, as today.

### The switch for staff

Bulletin, notice and event forms get a second section, **Notify people in the app**, below the email one, with its own switch and audience.

- **On for a new item**, as in Laravel, while notifications can be sent. While they can't, the switch is off and can't be turned on, so an item saved then never sends one later without anyone being asked. The service makes sure of it: a setting saved while notifications can't be sent is stored as off. Off on a duplicate, and off for a draft or scheduled item made before this chunk, because nobody was shown the switch.
- **Audience:** Everyone who turned on notifications (the default), Specific contacts, All groups, or Specific groups, with the email section's limits and pickers.
- **Who can use it** is the rule for email (ADR 0047): anyone who may publish the item can notify Everyone. Choosing contacts or groups also needs `people.view`. A support operator can't change the setting or cause a notification.
- **The plan** needs `communications.push`. Without it the section shows the upgrade prompt.

| State                         | Words                                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Off                           | No notification will be sent.                                                                                                                 |
| The service can't send        | Notifications aren't switched on yet, so nothing will be sent.                                                                                |
| On, Everyone                  | 84 phones will get this once, when it's first published. Only people who turned on your notifications in the app are included.                |
| On, a second line             | The title shows on phones, even when they're locked. Don't name a child in it.                                                                |
| On, chosen contacts or groups | Sent once, when this is first published. It only reaches the people you choose who are signed in to the app and have turned on notifications. |
| Waiting for its time          | This will be sent on 24 December 2026 at 8:00 am (Australia/Perth).                                                                           |
| Sending                       | Sending: 2,000 of 3,150 phones so far.                                                                                                        |
| Finished                      | Sent to 81 phones. 3 couldn't be reached. 2 unsure. (Only the parts that aren't zero)                                                         |
| Finished, nobody to reach     | Nobody in this audience had notifications on.                                                                                                 |
| Stopped                       | Stopped after 2,000 of 3,150 phones: it was unpublished. (The reasons and their words are the email section's)                                |
| Never sent                    | No notification was sent. An item can only be sent when it's first published.                                                                 |

**For chosen contacts or groups no result has a number,** for the reason the question has none (below): "Sending to the people chosen.", "Sent to the people chosen who had notifications on." and "Stopped before it finished: it was unpublished."

"Sent" means Apple or Google accepted it. Core doesn't learn whether a phone showed it. "Unsure" means their answer was lost.

**Publishing asks first.** The question that email already asks now covers both: "Send this to your community?", with a line for each: "Email: 214 people" and "Notification: 84 phones". For chosen people it says "the people you chose", with no number, because a count for one contact would tell staff whether that person uses the app. When the email is off and no phone would be reached, nothing is asked. The request carries `pushConfirmed: true`. Without it, a change that would send or move a notification answers 409 `push_confirm_required`.

### When it goes, and to whom

The rules are those of announcement email, which already share one function: once, the first time the item goes live; a notice from 8:00 am on its publish date; off at that moment means never; unpublished means stopped; dropped 48 hours after it was due. Email and push are decided separately, so one can be off.

If the service can't send when an item goes live, its push is settled as never sent. It isn't kept for later. While it can't send, nothing is queued and nobody is asked, also for an item with a later time.

- **Everyone:** every phone that said yes for this community, signed in or not. It isn't checked against contacts: the item is public, and a phone may belong to anybody.
- **Chosen contacts and groups:** phones linked to those people, if they're active adults. An email unsubscribe doesn't count here: the app has its own switch.
- The list is made when sending starts. Each batch checks again that the phone still says yes and, for a chosen audience, that the person still belongs to it.
- **At most 4 notifications in 15 minutes** start for one community. The rest wait their turn. Twelve events typed in one morning would otherwise buzz every phone twelve times.

### What it says

- **Heading:** the community's name.
- **Text:** "New bulletin: <title>", "New notice: <title>" or "New event: <title>", as in Laravel. The title is read when it's sent, and cut at 200 characters.
- **Data:** `site_url` (the community's app address), `type` (`bulletin`, `notice` or `event`) and `id`. Tapping opens that list in the app, which gets its content from Sydney. For another community it says which one.
- Only an item anyone can read is ever sent, checked again before each batch by the rule of the public lists. A PDF bulletin with no public copy isn't sent.
- A phone that is off gets it when it's back on, up to 48 hours after it was due.

### The inbox

`GET /api/mobile-app/notifications` lists what was sent to **Everyone** in the last 60 days, newest first, up to 30. Each entry has `id`, `title` ("New bulletin", "New notice" or "New event"), `message` (the item's title), `type` (`update`, `alert` or `event`), `item_type`, `item_id` and `sent_at`, as in Laravel. No sign-in is needed, because it holds public items only.

- An item that's no longer public isn't listed: unpublished, deleted, expired, or an event that's over. The answer may be cached for a minute, like the app's other reads.
- What went to chosen people is never listed.
- It's listed even if no phone had notifications on. It's empty without `communications.push`.

## Data

Migration 0065, expand only (planned as 0064, which life events parity took first). New tables have `org_id`, `community_id`, RLS and `FORCE ROW LEVEL SECURITY`.

**`app.push_devices`:** one row a phone a community. A row is a yes; there is no row for a no.

| Column                                                | Class      |
| ----------------------------------------------------- | ---------- |
| `id`, `app_key`, `platform`                           | `internal` |
| `token` (Apple's or Google's, up to 1,024 characters) | `internal` |
| `person_id` (null when signed out)                    | `internal` |
| `opted_in_at`, `last_seen_at`                         | `internal` |

`token` is a random value that names no one, and is useless without our keys. It's clear because the service looks a phone up by it and sends it. Unique on organisation, community, app, platform and token. `person_id` is clear, as on `app.broadcast_recipients`, because the audience joins on it. Neither is ever logged or shown to staff. The app role may insert, delete, and update `token`, `person_id` and `last_seen_at`.

**`app.push_recipients`:** one row a phone a notification: `broadcast_id`, `device_id`, `status` (`pending`, `sending`, `sent`, `failed`, `unsure`, `skipped`), `retry_at`. All `internal`. `device_id` has no foreign key: a phone may be deleted while its notification is being sent. Deleted 30 days after the notification finishes; the counts stay on `app.broadcasts`.

**`app.broadcasts`** gains `channel` (`email` or `push`, default `email`; `internal`). Only an announcement can be a push. Its count columns count phones.

**`app.announcements`:** the check on `channel` is replaced by one that also allows `push`.

**Definer functions,** in the style of migration 0062:

- `app.claim_due_broadcasts` now takes email rows only. A task still running the old version during a deploy then can't pick up a push and email it.
- `app.claim_due_pushes(limit)`: the same for push rows.
- `app.purge_push(limit)`: old phones and old recipient rows. The hourly purge calls it.

`app.self_delete_member` and `app.purge_deleted_persons` also delete the phones linked to the person.

## How it works

- **One decision function, two channels.** `itemChanged` runs its rules for `email` and `push`, each with its own row, inside the item's transaction. Engagement doesn't change.
- **Its own sender.** Push has its own loop beside the email sender, so a busy or paused email service can't hold a notification, or the other way round. The lease is ADR 0046's.
- **One request a phone.** Neither service takes a list. A pass marks up to 100 waiting phones `sending`, commits, sends to all of them together, over one connection to Apple and several to Google, with 10 seconds for each of Apple's answers and 15 for Google's, and records the answers. The next pass follows at once.
- **At most once.** Neither service recognises a repeat. After a crash, phones left in `sending` become `unsure`, as for email, and so does a phone whose answer was lost. They're never sent to again. A connection that never opened, or a request the service says it didn't take, sent nothing, so those phones go back to waiting. So does a phone whose answer was "not now, try again" (429 or 5xx), which is what both services' documentation asks for. As a guard, every request carries the notification's id as Apple's `apns-collapse-id` and Android's `tag`, so the phone merges a repeat with the first.
- **`sent`, `failed`, `skipped` and `unsure` are final.** The notification is finished when no phone is `pending` or `sending`. A phone that turned off or was deleted since the list was made becomes `skipped`.
- **Every notification ends.** At 48 hours after it was due, or when the item is unpublished, every phone still `pending` becomes `skipped`, one still `sending` becomes `unsure`, and the notification is stopped. A suspended or read-only community, or one without the plan, stops it at once, as for email. Settings that are off only make it wait, up to the same 48 hours.
- **One service down doesn't hold the other.** A waiting phone has its own `retry_at`. An answer about us rather than the phone puts off every waiting phone of that platform. A service that answers nothing at all to a batch puts off its other phones for 15 minutes, so a dead connection doesn't use them up. When only phones that must wait are left, the notification's `next_attempt_at` is the earliest of them.
- **The limit of 4 in 15 minutes.** Before a notification starts, the sender takes a lock for the community and counts its pushes whose `started_at` is in the last 15 minutes. At 4 it doesn't start: `next_attempt_at` becomes 15 minutes after the oldest of them. `scheduled_at` doesn't move, so the 48 hours still count from when it was due.
- **Answers.**

| Apple or Google says                                                                                                              | Core does                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Accepted                                                                                                                          | `sent`                                                                                                                       |
| The app was removed or the token has ended (Apple 410, Google 404 `UNREGISTERED`)                                                 | `failed`, and the phone is deleted if it still has that token, unless Apple's time for it is older than the phone's last yes |
| The token doesn't fit our app (Apple `BadDeviceToken`, `DeviceTokenNotForTopic`; Google `SENDER_ID_MISMATCH`, `INVALID_ARGUMENT`) | `failed`, and the phone is kept, because a wrong setting of ours looks the same                                              |
| Apple 429 for one phone                                                                                                           | That phone waits 2 minutes                                                                                                   |
| Google 429, 500 or 503                                                                                                            | Android phones wait as long as it asks, from 1 minute to 1 hour                                                              |
| Apple 5xx                                                                                                                         | iPhones wait 15 minutes, as Apple asks                                                                                       |
| Our key is refused (Apple 403, any other Google 401 or 403)                                                                       | That platform waits 15 minutes, and an error line is logged                                                                  |
| Any other 4xx                                                                                                                     | `failed`, and the phone is kept                                                                                              |

- **Checks before each batch:** the settings below still allow it, the item is still live, and the community isn't suspended or read-only and still has `communications.push`, `module.engagement` and `mobile.listing`. Each phone must still say yes.
- **Settings.** `PUSH_KEYS` is one JSON value from Secrets Manager: Apple's team id, key id and signing key, and Google's project id, service account address and key. A malformed value leaves push off and the service running. The secret must have a value before `enable_push` is applied, because AWS won't start the service with an empty one. The iPhone app's id comes from `bundle_ids` in the app registry. `push_app_id` there holds the Google project id, and must match the key's, so clearing it in the ops console stops push within a minute with no apply. A notification part way through then waits.
- **Signing.** Node's own crypto signs Apple's token (ES256) and Google's (RS256). Apple's is renewed every 30 minutes and Google's every hour. No new package. The addresses of both services are fixed in code, never read from the key.

## What the app needs (A10d3f)

- Read `phone_notifications`, ask the phone for its own token, and call the new route. The OneSignal library in the app today has a call for that token, so a second library may not be needed. A test on real phones decides.
- Open the check page on 403 `check_required`, and send `previous_token` when the token changes.
- Create the Android channel `community`, and handle a tap on a notification that came straight from Apple or Google.
- Real phones are tested with a store-signed build (TestFlight and Google's internal testing), because core only talks to Apple's production address.
- No Google Analytics, and Google's messaging software doesn't start itself.
- Keep OneSignal for parishes still on Laravel, and remove it after the last one has moved.

## Rules touched

- **Residency (rule 1).** Apple and Google become named subprocessors in architecture §21.1. For each phone they get its token, the community's name and app address, the item's title, type and id. Never a person's name, email, contact id or group, or the item's text. Both may hold it outside Australia. We ask them to keep an undelivered one no longer than 48 hours after it was due. Google says it may process data anywhere it operates.
- **What that reveals.** Apple and Google can tell which phone follows a parish, which can suggest its owner's religion. That is so today, because OneSignal delivers through them. The person chooses it by turning notifications on.
- **Children (rule 4, §12.3 rule 10).** Rule 10 says push text is generic when it concerns a child. It becomes: a notification may carry the title of an item anyone can read, and anything else about a child stays generic. Children never appear in public content, so a title must not name one. The service can't check that, so staff are reminded beside the switch. Minors are left out of chosen audiences, and can't sign in to the app.
- **Rule 5.** No token, title or key in a log line, an error or a URL that we log. Apple's address has the token in its path, so request addresses are never logged or traced. Only a reason from a fixed list is.
- **Rule 6.** No analytics software. Google's delivery reports need Google Analytics, so they stay off.
- **Permissions:** no new key. **Entitlements:** `communications.push`, declared in the communications manifest. It's already in the catalogue.
- **Audit:** enabled, audience changed, queued and stopped, as for email, under their own names (`communications.push_announcement.*`), so the two can be told apart. Ids and counts only. A phone's yes or no isn't audited.

## Contracts

- `POST /api/mobile-app/phone-notifications`, also at `/api/v1/…`: `{ token, platform, enabled, previous_token?, turnstile_token? }`.
- `GET /api/mobile-app/notifications`: Laravel's shape. `mobile-app/settings` gains `phone_notifications`.
- The item save, switch and approve routes: `announcement` gains an optional `push: { on, audience, ids }`, and the body an optional `pushConfirmed`. An older admin page that sends neither changes nothing about push. Reads carry the push setting and its state.
- `POST /v1/announcements/audience-count` takes an optional `channel`. For push it answers `{ phones, sendingEnabled }`, for Everyone only.
- `PushProvider` port, one adapter a platform: `send({ token, heading, text, data, expiresAt })`, answering one of a fixed list of outcomes.
- Outbound, from the Sydney service: `api.push.apple.com`, `fcm.googleapis.com` and `oauth2.googleapis.com`. Port 443, which the task's network rules already allow.

## Cost

- One Secrets Manager secret for each environment: USD 0.40 a month.
- Apple and Google charge nothing for notifications.
- Nothing unparks staging.

## Risks

- **A notification nobody meant to send.** The switch starts on, so the question before publishing matters more than for email. The service refuses a publish that skipped it.
- **A title that should have stayed private.** It can't be taken back from a phone. The reminder beside the switch, and the question before publishing, which shows the title.
- **Made-up phones.** The check, the rate limit and the daily limit hold them down. They only raise the count staff see, until Apple or Google refuses them.
- **A shared phone.** The link to a person lasts until the next time the app is opened signed out. Someone else could see a notice meant for a group. The item is public.
- **A wrong key or app id.** Phones wait or are kept, never deleted, and an error line is logged. The runbook has a check with one test phone.
- **A lost answer.** Those phones miss the notification. The inbox still lists it if it went to everyone.
- **Apple's and Google's services in the same app as OneSignal.** Not proved. It's tested on real phones in A10d3f before anything is switched on, and core's side doesn't depend on which library the app uses.

## Laravel parity

| Laravel                                                                      | Here                                                                                                       |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| The app's switch, with no sign-in; a yes and no for each community           | **Kept**, from the next app release, with a Turnstile check the first time                                 |
| 20 calls a minute from one address                                           | **Changed:** 60, so a parish on one wifi can turn it on together. A community takes 2,000 new phones a day |
| The phone is linked to the signed-in person by email address                 | **Changed:** linked to the contact, with no address stored                                                 |
| Turning off keeps the row, marked off                                        | **Changed:** the row is deleted                                                                            |
| Deleting the account deletes the person's phones                             | **Kept**                                                                                                   |
| Sent through OneSignal                                                       | **Changed:** straight to Apple and Google                                                                  |
| The older `push-subscription` route                                          | **Dropped:** the present app doesn't use it                                                                |
| Push switch on bulletins, notices and events, on for a new item              | **Kept**                                                                                                   |
| A duplicate copies the switch                                                | **Changed:** a duplicate starts switched off, as for email                                                 |
| The same switch on articles                                                  | **Later**, with C3                                                                                         |
| Everyone, specific contacts, all groups, specific groups, apart from email's | **Kept**                                                                                                   |
| An archived group still counts, and a child's contact can be reached         | **Changed:** neither is, as for email                                                                      |
| Once only; never for items already published; dropped after 48 hours         | **Kept**                                                                                                   |
| A note with the reach before and the result after                            | **Kept**, reworded                                                                                         |
| No question before sending                                                   | **Changed:** asked together with the email                                                                 |
| Heading is the community's name                                              | **Kept**                                                                                                   |
| Text is "New bulletin: <title>"                                              | **Kept**                                                                                                   |
| Tapping opens the item's list in the app, or says which community it's from  | **Kept**                                                                                                   |
| Retried up to 8 times with the same key                                      | **Changed:** "not now, try again" is retried for 48 hours; a lost answer never is                          |
| A refused key marks it failed                                                | **Changed:** waits, so a wrong key loses nothing                                                           |
| Phones no longer reached are marked inactive                                 | **Changed:** deleted; they register again by themselves                                                    |
| No limit on how many go out together                                         | **Changed:** 4 in 15 minutes for one community                                                             |
| Inbox: sent to everyone, still public, 60 days, up to 30                     | **Kept**                                                                                                   |
| An event that's over stays in the inbox                                      | **Changed:** left out, because the app's event list no longer has it                                       |
| Push can be off for a site while email is on                                 | **Kept**, as `communications.push`                                                                         |

## Decisions for the project owner

Decided on 2026-12-24: straight to Apple and Google, the title in the notification, the Turnstile check, push on for new items with a question before publishing, and the limits (60 calls a minute, 2,000 new phones a day, 4 notifications in 15 minutes, a year unused).

Approved with this version on 2026-12-24, along with every row marked **Changed**, **Dropped** or **Later** above:

- **O1. Nobody on core gets notifications until the new app is out.** The installed app only knows OneSignal ids. Build core's side now, and the app's side in A10d3f.
- **O2. A lost answer isn't sent again.** A few people may miss one, and nobody's phone buzzes twice. It's the rule for email.
- **O3. No check for someone signed in.** They proved who they are with an emailed code, and architecture §17 asks for the check on signed-out writes only.
- **O4. At most 10 phones a person in one community.** It stops one signed-in person using up a parish's 2,000.
- **O5. Rule 10 changes** as written under Children, to allow a public item's title.

## Out-of-band

- ADR 0048 records the two services, the title and the at-most-once rule. Architecture §12.3 rule 10, §13.5 and §21.1 change with it, and Q6 is closed.
- **Before production (project owner):** an Apple signing key limited to this app and to production; a Google service account that may only send notifications; both put in the secret; the Google project id in the ops console. Staging gets its own keys, never production's. The runbook gives each step.
- The privacy notice and the client terms name Apple and Google, with the terms already on the list for A3a.
