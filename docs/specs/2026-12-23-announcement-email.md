# Spec: Announcement email and the newsletter

Slug: announcement-email
Status: approved (2026-12-23, Abdus Salam)
Architecture refs: §1 rules 1 to 5, D13, §7.3, §12.1, §12.3, §13.5, §15, §17, §18; ADR 0032, ADR 0034, ADR 0035, ADR 0046
Roadmap row: Announcement email and push, first part (lane A, A3b)
Sensitive: yes (tenancy, a new personal-data table, children's data, a public route), so it has the full plan and a second review

## Problem

When staff publish a bulletin, notice or event in core, nobody is told. Laravel can email the community once when an item is first published. It also takes newsletter sign-ups, but with no confirmation, so anyone can sign up anyone, or undo someone's unsubscribe.

## Scope

In:

- An email switch and an audience on bulletins, notices and events. The email goes once, when the item first goes live.
- Scheduled bulletins published on time. Today that happens only when someone opens the list.
- The newsletter's public sign-up route, confirmed by email.
- "Send message" on an event's RSVP report, and a messages card on the Dashboard.
- A brake that keeps half of the daily email limit for everything else, such as sign-in codes.

Out:

- Push and the app's inbox (A3c). Articles: core has none until C3, which adds its own switch.
- The newsletter form on a parish website. That is a host island (lane C, C5), like the RSVP form. This chunk ships the route it calls.
- Web pages for bulletins, notices and events (lane C).
- HTML design, images and attachments in emails. Open tracking.
- Any apply. Production sending stays off (`docs/runbooks/production-email.md`).

## Behaviour

### The switch

Bulletin, notice and event forms get a section, **Email this to your community**, with a switch and an audience.

- **Off for a new item**, and off on a duplicate.
- **Audience:** Everyone (the default), Specific contacts, All groups, or Specific groups. Up to 500 contacts and 100 groups. Choosing contacts or groups with none picked is refused.
- **Who can use it (O1):** anyone who may publish that kind of item can email Everyone. Choosing contacts or groups also needs `people.view`. Without it, those choices aren't shown, and the service refuses them. A save by that person keeps an audience someone else chose. The person approving a notice doesn't need either: they approve what was set.
- **Support operators can't email a community.** An admin session (ADR 0034) sees whether the switch is on, but not who was chosen, and the service refuses a change to it. It also refuses any change by an operator that would queue an email or move its time, with 409 `announcement_needs_staff`. Other edits work as today.
- **The plan** needs `communications.email`. Without it the section shows the upgrade prompt.

**The note under the switch** says what will happen, and later what did:

| State                          | Words                                                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Off                            | Nobody will be emailed.                                                                                                       |
| Sending is off for the service | Sending is switched off at the moment, so nothing will be emailed.                                                            |
| On, not live yet               | 214 people will be emailed once, when this is first published. 3 people are left out because they unsubscribed.               |
| Waiting for its time           | This will be emailed on 24 December 2026 at 8:00 am (Australia/Perth).                                                        |
| Sending                        | Sending: 75 of 214 so far.                                                                                                    |
| Finished                       | Emailed to 211 people. 2 failed. 1 unsure.                                                                                    |
| Stopped                        | Stopped after 75 of 214 people: it was unpublished. (Or: not finished within 48 hours, the community is suspended, and so on) |
| Never emailed                  | This wasn't emailed. An item can only be emailed when it's first published.                                                   |

**Any action that sends an email asks first.** Saving, approving, switching on or publishing asks "Email 214 people?" when it makes an item with the switch on go live. If the count can't be read, the item isn't published, and the page says why. The service checks that staff were asked: the request carries `emailConfirmed: true`, and without it a change that would queue an email answers 409 `email_confirm_required`. It doesn't check the number, which can change by a few people, because the list is made when sending starts.

### When it goes

An item is announced **once, the first time it goes live**.

| Item     | Live when                                            | The email goes                                                                 |
| -------- | ---------------------------------------------------- | ------------------------------------------------------------------------------ |
| Bulletin | its status becomes `published`                       | at once; a scheduled one at its time                                           |
| Event    | it's published and its publish time has passed       | at once, or at its publish time                                                |
| Notice   | it's approved, active, and its publish date has come | at once, but never before 8:00 am on its publish date, in the community's zone |

- **For its email, a notice goes live at 8:00 am on its publish date,** so until then staff can still change the switch.
- **Live with the switch off** settles it: the item is never emailed later. Staff can still write a broadcast.
- **Already live before this chunk:** never emailed.
- **Edited after it was emailed:** nothing is sent again.
- **Before it goes live,** any change follows the item: a new time moves the email, and a draft, rejected, inactive or deleted item cancels it. Publishing it later sends it then.
- **Unpublished, archived, deactivated or deleted while sending:** the rest isn't sent, and it doesn't restart.
- **A time moved into the past** makes the item live, so it's emailed at once.
- **An event that's already over, or an expired notice,** isn't emailed.

### Who gets it

- **Everyone:** adult contacts who are active or have confirmed the newsletter, have an address, and haven't unsubscribed.
- **Specific contacts, All groups, Specific groups:** those contacts, or the members of those groups, if they are active, have an address and haven't unsubscribed. An archived group has no members here. A confirmed newsletter doesn't bring in an Inactive contact for these.
- **The newsletter counts only for the address that was confirmed.** If staff change an Inactive contact's address, they're no longer in Everyone.
- **A minor never gets one,** even as a member of a chosen group. The count leaves them out, and the note doesn't mention them.
- The list is made when sending starts. Each person is checked again just before their own email.

### The email (O2)

Plain text, from the community's name, with its General email as the reply-to: the same as a broadcast.

- **Subject:** `<community>: <title>`, on one line and at most 150 characters.
- **Body:** the title; for an event, its date, time and place; then the item's own text as plain text, up to 5,000 characters. Longer text is cut at a word and says "Read the rest on our website", or "Ask us for the rest" when the community has no website.
- **Links:** a PDF bulletin links to its file. A notice with its own link shows it. An event with a ticket link shows it. The community's website is added when it has one.
- **An event's online meeting link** follows the rule of the event's public data: it's included only where the public event would show it.
- **The end:** "You received this because you are on <community>'s email list.", its postal address, and the unsubscribe link.

The text is read when sending starts and again at each pass, so a correction made meanwhile reaches the people still waiting.

### The newsletter

**Sign-up.** `POST /v1/public/newsletter/sign-ups` takes first name, last name, email and the answer to "Are you under 18?", with Turnstile and the same origin and rate checks as the other public routes.

- The answer is always "Check your email to confirm", so nobody learns who is on the list.
- **Under 18:** nothing is stored or sent, and the answer says the newsletter is for adults. The answer is the person's own word, as on every public form.
- Nothing else happens until the person confirms. Unconfirmed sign-ups are deleted after 7 days.
- **Limits:** one confirmation email an hour and three a day for each address. Past those the answer is the same and nothing is sent. A community takes 200 sign-ups a day; past that, everyone gets 503 `unavailable`.
- **Everyone also gets 503** while the community can't send (suspended, read-only, no `communications.email` or `people.directory`), while sending is switched off, or while the daily brake is on. So a confirmation email never uses the half kept for sign-in codes.

**Confirming.** The email names the community and has one link, which works for 7 days. Opening it changes nothing. The page's button confirms, and then:

1. The contact is found by email, or created with source "Newsletter", by the rules public forms already use. An existing contact isn't changed.
2. The confirmation is recorded with its time and the version of the words the person agreed to.
3. An earlier unsubscribe for that contact or address is lifted. Only someone who can read that mailbox can do this. Another contact who unsubscribed from that address stays unsubscribed.

Confirming works in a suspended or read-only community too, because the person has already asked. It needs `people.directory`, because it may create a contact. Using the link again says it's already confirmed and changes nothing, even if the person has unsubscribed since.

If the contact can't be linked, for example because staff deleted it, the page says "We couldn't add you. Please contact <community>." and nothing is lifted.

**Unsubscribing** from any email ends the newsletter too, for that contact and address, and sets `ended_at`. Someone who unsubscribes, confirms again and unsubscribes again is blocked again.

**Staff see** the source on a new contact, and "Newsletter: confirmed 24 December 2026" or "Unsubscribed from emails" in Contact Details.

### Event messages and the Dashboard

- **RSVP report:** a "Send message" button for people who hold `broadcasts.send`. It opens Broadcast Messages with "People who RSVP'd to <event>" as the audience: contacts whose RSVP is attending, maybe or pending. A deleted event stops the message.
- **Broadcast history** shows who each message was for. Announcements aren't listed there; they show on their own item.
- **Dashboard card:** "Messages this month", the number of broadcasts that started this calendar month in the community's zone, without announcements, linking to Broadcast Messages. For people who hold `broadcasts.send`.

### The daily brake

Before each pass, the sender compares what the account sent in the last 24 hours with its daily limit, from SES, read at most every 5 minutes. It adds what it has sent itself since that reading, so the 5 minutes can't be overrun. At half the limit, broadcasts and announcements wait. Newsletter confirmations wait too, by refusing sign-ups. Everything else still sends. If SES can't be asked, the last answer counts for 1 hour, and after that sending waits. A message still waiting after 48 hours stops, as today.

## Data

Migration 0063, expand only. New tables have `org_id`, `community_id`, RLS and `FORCE ROW LEVEL SECURITY`.

**`app.announcements`:** one row an item a channel. `channel` is `email`; A3c adds `push`. Unique on organisation, item type, item and channel.

| Column                                                                                              | Class      |
| --------------------------------------------------------------------------------------------------- | ---------- |
| `item_type`, `item_id`, `channel`, `enabled`, `audience`, `audience_ids`, `outcome`, `broadcast_id` | `internal` |
| `set_by`, `updated_at`                                                                              | `internal` |

`outcome` is null until the item first goes live, then `queued` or `skipped`, and never changes back. Nothing is written when an event's or notice's time simply arrives. So the next change to an item that was already live settles it first: `queued` if it has an email, `skipped` if not.

An announcement's `created_by` in `app.broadcasts` is the person who last set the switch, not the approver or the timer.

**`app.broadcasts`** gains `kind` (`message` or `announcement`), `item_type`, `item_id`, `audience` and `audience_ids`, all `internal`. An announcement has no stored subject or body, because its text is read from the item. The text check allows that for that kind only. Existing rows become `message` for `everyone`.

**`app.newsletter_sign_ups`:** one row a sign-up.

| Column                                                                                 | Class                                        |
| -------------------------------------------------------------------------------------- | -------------------------------------------- |
| `email`, `given_name`, `family_name`                                                   | `confidential`, sealed; null once confirmed  |
| `email_bidx`                                                                           | `confidential-blind`, purpose `people.email` |
| `token_hash`, `person_id`, `wording_version`, `created_at`, `confirmed_at`, `ended_at` | `internal`                                   |

A confirmed row is the consent record. It's kept until 1 year after it ends, and is removed when the contact is purged or the person deletes their own account.

**`app.email_unsubscribes`** gains `lifted_at` (`internal`). A lifted block doesn't count. Unsubscribing again clears it. `app` may update those two columns: `lifted_at` and `created_at`.

**Grants:** `app` may also update `scheduled_at` on `app.broadcasts`, to move an announcement. On the new tables it updates named columns only and deletes nothing.

**Definer functions,** in the style of migration 0062, refusing a tenant scope and returning ids or a count:

- `app.due_bulletin_communities(limit)`: communities with a scheduled bulletin that's due.
- `app.resolve_newsletter_token(token_hash)`: the community and sign-up for one link.
- `app.purge_newsletter_sign_ups(limit)`: deletes sign-ups unconfirmed after 7 days, and confirmed ones 1 year after `ended_at`. The sender's hourly purge calls it.

`app.self_delete_member` and `app.purge_deleted_persons` also delete the person's newsletter rows.

## How it works

- **Engagement tells, communications decides.** Engagement declares a port that it calls inside every transaction that can change whether an item is live: save, switch, approve, reject, publish on time, duplicate and delete. The port gets the item's type and id, whether it was live before, and when it is or will be live. "Before" is read from the row under its lock, in the same transaction. Notices and events already work this way. Bulletin save and switch decide from an earlier read today, and copy the PDF before the transaction. If the locked row's status, time, file or public copy has changed since that read, they roll back, remove their own copy and start again from a fresh read. Then a save can't undo a publish that happened meanwhile, or lose or expose its PDF. `apps/api` connects it to communications. Neither module imports the other.
- **One transaction.** The item and its email are written together, so an item can't go live without its email being queued, or the other way round.
- **The queue doesn't change.** An announcement for a live item, or for an event or notice with a time ahead, is a row in `app.broadcasts`. Moving the time moves that row's `scheduled_at` and `next_attempt_at` together, because the queue waits for both. Cancelling stops it with the reason `withdrawn`. A later publish queues a new one only if the item had never been live.
- **A scheduled bulletin has no row until it's published.** Publishing it on time is the write that queues its email. So the sender can never reach a bulletin that isn't live yet. The lease, at-most-once and pause rules of ADR 0046 hold as they are.
- **The sender asks for the item** through a second port at each pass: its subject, its text, and whether it's live, live later, or gone. Gone stops the message as `withdrawn`. Live later, for example because the community's time zone changed, moves the message to the new time. The answer is worked out from the item's times, never from whether a timer has run. Whether it's live is asked again just before each person's email, so an unpublish stops the next one.
- **The timer publishes due bulletins** once a minute, one community at a time, with the existing `promoteDue`. A suspended or read-only community waits until it can write again, so its email isn't lost.

## Rules touched

- **Permissions:** no new key. `bulletins.manage`, `notices.manage`, `notices.approve` and `events.manage` now also allow emailing Everyone (O1).
- **Entitlements:** `communications.email` for the switch and for sending. Sending an announcement also needs `module.engagement`. The newsletter also needs `people.directory`, because it creates contacts.
- **Residency:** everything runs in Sydney. Delivery to a mailbox overseas is ADR 0046 point 7. This spec extends that to announcements and to the confirmation email.
- **Children:** minors are left out of every audience, count and check. An under-18 sign-up stores nothing. The item forms already tell staff not to name a child, and the new section repeats it.
- **Audit:** switching on, a change of audience, queued, stopped, newsletter confirmed, and unsubscribe lifted. Ids and counts only.

## Contracts

- The save, switch and approve routes for the three item types take an optional `announcement: { email, audience, ids }` and `emailConfirmed`. Their read answers carry the setting and its state.
- `POST /v1/announcements/audience-count`: the audience in, `{ recipients, unsubscribed }` out. For anyone who may publish one of the three kinds.
- `POST /v1/broadcasts/create` and `/audience-count` take an optional `eventId`.
- `POST /v1/broadcasts/month-count`: for the Dashboard card.
- `POST /v1/public/newsletter/sign-ups`: JSON, with Turnstile, from the parish's listed origins.
- `GET` and `POST /v1/public/newsletter/confirm?t=…`: the page and its button, in the style of the unsubscribe page.
- IAM: `ses:GetAccount` for the service. It reads the account's sending limits only.

## Cost

No new resource. Emails cost USD 0.16 for each 1,000. Nothing unparks staging.

## Risks

- **An email nobody meant to send.** Off by default, once only, and staff are asked with the count. The service refuses a publish that skipped the question.
- **More people can email the whole community.** A content editor can publish today, and could then email everyone (O1). Each send is audited with who set it.
- **Sign-up abuse.** Turnstile, the address and community limits, and an email with no text from the visitor. Names aren't put in the email, so nobody can use it to send a message.
- **A lifted unsubscribe.** Only a link sent to that address can lift it. Tests cover a forged, expired and reused link.
- **Sign-in codes crowded out.** The daily brake, on top of the rate. Two tasks during a deploy read the same total but not each other's last 5 minutes, which is at most a few hundred emails. In staging's sandbox of 200 a day that could pass half; it can't in production.
- **The permission must come first.** Without `ses:GetAccount` every broadcast waits. The runbook applies Terraform before the new version runs.
- **Text written for the web.** Item text is cleaned HTML. The plain-text version keeps headings, lists and link addresses as lines, and drops everything else.

## Laravel parity

| Laravel                                                                 | Here                                                                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Email switch on bulletins, notices and events, off by default           | **Kept**                                                                                      |
| The same switch on articles                                             | **Later**, with C3                                                                            |
| Push switch beside it, on by default                                    | **Later**, in A3c                                                                             |
| Everyone, specific contacts, all groups, specific groups                | **Kept**                                                                                      |
| The pickers have no search or limit, and an archived group still counts | **Changed:** a search, up to 500 contacts or 100 groups, and an archived group reaches nobody |
| An empty choice of contacts or groups is accepted                       | **Changed:** refused                                                                          |
| Everyone includes newsletter subscribers; the other choices don't       | **Kept**                                                                                      |
| Once only, when first published; off at that moment means never         | **Kept**                                                                                      |
| Audience fixed at first publish; title and link read when sending       | **Kept**                                                                                      |
| Dropped after 48 hours; stopped when unpublished or deleted             | **Kept**                                                                                      |
| A note under the switch with the reach, progress and result             | **Kept**, reworded                                                                            |
| No question before sending                                              | **Changed:** asks, with the count                                                             |
| Subject `<community>: <title>`; reply-to the General email              | **Kept**                                                                                      |
| Title and one button, no text                                           | **Changed (O2):** the item's text, because there's no web page to open yet                    |
| Scheduled bulletins go out on time                                      | **Kept**                                                                                      |
| Scheduled events never publish                                          | **Changed:** they do, and are emailed then                                                    |
| A notice dated ahead is emailed when it's saved                         | **Changed:** on its date, at 8:00 am                                                          |
| Duplicating a published event announces the copy                        | **Changed:** a duplicate starts switched off                                                  |
| Children and Inactive contacts who subscribed are emailed               | **Changed** for children: never. **Kept** for an Inactive contact who confirmed               |
| Newsletter sign-up saves a contact                                      | **Kept**, once confirmed                                                                      |
| Fields are whatever staff define on a form called `newsletter`          | **Changed:** first name, last name and email. Renaming a form can't lose the list             |
| No confirmation; signing up again lifts an unsubscribe                  | **Changed:** lifted only after confirming by email (decided in the forms spec)                |
| Staff are emailed about each sign-up                                    | **Dropped (O3):** it isn't an enquiry, and the contact's source shows it                      |
| Sign-ups listed and exported in Enquiries                               | **Changed (O3):** they're contacts, filtered by source and exported with the others           |
| "Sent Message" on the RSVP report: a button that does nothing           | **Built**                                                                                     |
| Dashboard message count, worked out but never shown                     | **Built** as a card                                                                           |

## Decisions for the project owner

**Decided on 2026-12-23 (Abdus Salam): all six as recommended.** The approval also covers every row marked **Changed**, **Dropped** or **Built** above.

- **O1. Who may email everyone.** Recommended: anyone who can publish the item, as in Laravel. The other choice is only people who hold `broadcasts.send`, so a content editor's items would go out without an email.
- **O2. What the email says.** Recommended: the item's own text, in plain text, until the parish website has a page to link to. Laravel sends the title and a button.
- **O3. Newsletter in Enquiries.** Recommended: drop the staff email and the Enquiries entry for sign-ups.
- **O4. Consent.** Recommended: the form says "Email me news from <community>. I can unsubscribe at any time." The confirmation is kept as the consent record until 1 year after the person unsubscribes. "Are you under 18?" is answered by the person, as on the other public forms.
- **O5. Limits.** Recommended: half of the daily email limit is kept for sign-in codes and other single emails; a newsletter address gets one confirmation an hour and three a day; a community takes 200 sign-ups a day; a chosen audience holds up to 500 contacts or 100 groups.
- **O6. Support operators.** Recommended: they can't cause a community to be emailed, so staff must publish or approve an item that has the switch on.

## Out-of-band

- ADR 0047 records the confirmation rule and who may email. Architecture §17 and the module table change with it.
- No new subprocessor. The client terms already need the parish's duty to have permission to email its contacts (A3a).
- C5 needs the sign-up route's contract, for the website form.
