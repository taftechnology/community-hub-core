# Spec: Broadcast Messages and the send queue

Slug: broadcast-messages
Status: approved (2026-12-23, Abdus Salam)
Architecture refs: §1 rules 1 to 5, D13, §7.3, §12.1, §13.5, §17, §18, §20; ADR 0009, ADR 0013 (SES), ADR 0027 (suspension), ADR 0040 (self-deletion)
Roadmap row: Broadcast Messages (lane A, first part of A3)

## How A3 is split

A3 touches five modules, a new vendor and production email. It ships as three chunks, in this order:

1. **A3a, this spec:** the send queue, unsubscribe, Broadcast Messages by email, and production SES in Terraform.
2. **A3b:** announcement email. Email switches and audiences (everyone, contacts, groups) on bulletins, notices and events, announce-once, a scheduler that publishes bulletins on time, the double opt-in newsletter, the RSVP report's "Sent Message" action and the Dashboard message card. Articles follow with C3, which has no code yet.
3. **A3c:** push and the app's inbox. OneSignal, phone registration, push switches, the 60-day inbox, and phones in self-deletion.

A3a has no push, so nothing leaves Australia except delivery to each recipient's own mail provider (ADR 0013).

## Problem

Staff can't email their community from core. Laravel can, but it emails Inactive contacts, has no unsubscribe link, never sends scheduled messages, and says "sent successfully" when every send failed. Core also has nowhere to run a long send: work after an answer lives in memory, is capped at 100 waiting jobs, and is lost in a crash.

## Scope

In:

- A send queue in the database, and a sender inside the service that works through it.
- Communication → Broadcast Messages in the admin: compose, preview the count, send now or schedule, history, view, delete.
- Unsubscribe: a link in every message, one-click headers, a page, and a permanent block list for each community.
- Production SES in Terraform behind a switch, and bounce and complaint alarms.

Out:

- Choosing groups or contacts, announcements, newsletter, push and inbox (A3b, A3c).
- SMS (decided 2026-11-04). Open tracking (decided 2026-12-06). HTML design, attachments and templates.
- Any apply, and the request to AWS for production sending. The project owner does both.

## Behaviour

**Who can use it.** New permission `broadcasts.send`, held by `org_owner`, `org_admin` and `community_admin`, and available to custom roles. The community's plan needs `communications.email`; without it the page shows the upgrade prompt.

**Compose.** Subject (1 to 150 characters, one line), message (1 to 10,000 characters, plain text), and Send now or Schedule. A schedule is a date and time in the community's time zone, at least 5 minutes and at most 1 year ahead. The page shows how many people will get it and how many are left out because they unsubscribed, and says not to include private details. Send asks "Send to 214 people?" before anything is queued. The browser sends an id it made for the message, so a double click or a retry queues it once. The same id with a different subject, message or time is refused. Tabs in pasted text become spaces.

**Who gets it.** Adult contacts in the community that are active, not deleted, have an email address, and haven't unsubscribed. The list is made when sending starts, not when the message is scheduled. Each person is checked again just before their own email goes.

**The email.** From `<Site Title> <no-reply@mail…>`, or the community's name in our records before a Site Title is saved, reply-to the community's General email when it has one. Plain text: the message, then the community's name, its postal address when set, and the unsubscribe link. Headers `List-Unsubscribe` and `List-Unsubscribe-Post` carry the same link.

**Sending.** One email per person, never a shared To line. A person is marked before their email is handed to SES:

| What happens                                                                                      | Result                                                                                                                   |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| SES accepts it                                                                                    | `sent`                                                                                                                   |
| SES refuses this email                                                                            | `failed`                                                                                                                 |
| No clear answer (timeout, crash)                                                                  | `unsure`, never retried, so nobody is emailed twice; the message pauses 15 minutes, so an outage doesn't use up the list |
| SES can't take mail from us now: too fast, over the day's limit, account paused, or a setup fault | the person goes back to waiting; the message pauses 15 minutes                                                           |

A message still unfinished 48 hours after the time it was due stops, and the rest are counted as not sent.

**History.** Newest first, 25 a page, with status, time, who sent it, and counts: people, sent, failed, unsure, not sent. "Sent" means our mail service accepted it; the page says so and never says "delivered". Cards: Total, Sent, Scheduled. A status filter works. Empty and error states follow the other admin pages.

**Delete.** Every delete removes the subject, the text and the history entry. Deleting a scheduled message also cancels it, and deleting a sending one also stops it. The confirm step says how many people may already have it. Its recipient rows stay for their year, so the unsubscribe links already sent keep working.

**Unsubscribe.** The link opens a small page that names the community and has one button; opening it changes nothing, because mail scanners open links. The button, or a mail app's one-click request, blocks that address for that community at once. A link works for 1 year. After that, or for an unknown link, the page says the link has expired and to use the one in a newer email. It never says "done" when nothing was blocked. Staff can't undo a block. Someone who changes their mind signs up again through the newsletter, which comes with A3b. Sign-in codes, receipts, invitations and form confirmations still arrive.

**When a community can't send.** Suspended, read-only for billing, or without the plan key: composing is refused as other writes are, and a message that comes due is stopped with the reason shown.

## Data

New module `modules/features/communications`, migration 0062. All tables have `org_id`, `community_id`, RLS and `FORCE ROW LEVEL SECURITY`.

**`app.broadcasts`:** one row a message.

| Column                                                                                                                                                                                 | Class                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `id`, `client_key`, `created_by`, `status`, `stop_reason`, `scheduled_at`, `started_at`, `finished_at`, `deleted_at`, `next_attempt_at`, `lease_token`, `lease_until`, the five counts | `internal`                                     |
| `subject`, `body`                                                                                                                                                                      | `confidential`, sealed under the community key |

Subject and body are free text that may name people, and nothing filters or sorts on them.

**`app.broadcast_recipients`:** one row a person a message: `person_id`, `status`, `attempted_at`, `token_hash` (SHA-256 of the unsubscribe token), all `internal`. It holds no address. Unique on message and person. `token_hash` has a unique index. Rows are deleted 1 year after sending. The sender does that once an hour, across all communities.

**`app.email_unsubscribes`:** `email_bidx` (`confidential-blind`), `person_id`, `created_at` and `source` (`internal`). Unique on community, index and person. It holds no readable address. The index is copied from the contact's own `email_bidx` in SQL, so the two always match. A person is skipped if either their address or their contact is blocked, so changing an address doesn't undo it. A row stays after the contact is deleted, when its `person_id` points to nothing.

**Grants and policies.** `app` may update only the columns that staff and the sender change, as migration 0056 does. The three functions below run as `migrator`, which is under RLS too, so the tables get read and update policies for it.

**Three `SECURITY DEFINER` functions,** in the style of `app.support_inbox_counts`: they refuse a tenant scope and return ids or a count only.

- `app.claim_due_broadcasts(limit)`: leases due messages with `FOR UPDATE SKIP LOCKED` and returns organisation, community and message ids. Due means `scheduled` or `sending`, not deleted, `scheduled_at` and `next_attempt_at` in the past, and no live lease. An index covers it. All other work runs in that community's own scope under RLS.
- `app.resolve_unsubscribe(token_hash)`: returns the same ids for one token.
- `app.purge_broadcast_recipients(limit)`: deletes recipient rows more than 1 year old and returns how many.

`app.self_delete_member` and `app.purge_deleted_persons` also delete the person's recipient rows. A block in `email_unsubscribes` stays, so an address imported again later isn't emailed.

## The send queue

Architecture §18 and the hosting table say SQS and EventBridge "when the first job needs them". This spec proposes the database instead, in **ADR 0046**:

- The service looks for due messages every 10 seconds and leases one for 2 minutes. It sends up to 25 emails, renewing the lease before each one, then lets go so that messages take turns. Another task can carry on from there after a crash or a deploy.
- Every message needs a database row anyway, for history, counts and at-most-once. A queue would be a second record of the same work.
- It adds no AWS service, no monthly cost, and no personal data in a queue.
- **Limits:** it runs only while the service runs, and it shares a small task with web requests. One sender runs in each task, one email at a time, and each address is read in a short transaction that closes before sending.
- **When to revisit:** a month over about 100,000 emails, or a job that must not share the service's memory.

Each email costs one KMS `Decrypt`, about USD 0.03 for 10,000.

At shutdown the sender stops claiming and finishes the email in hand, inside the existing 28-second drain.

## Rules touched

- **Rule 1, residency:** SES in `ap-southeast-2`. No new subprocessor. SES then delivers to each recipient's own mail provider, which may be overseas, and a message is free text that may name people. ADR 0009 doesn't list that case and ADR 0013 covers sign-in codes only, so the project owner decided it (O5).
- **Rule 2, tenancy:** the sender runs outside a request, so it sets the scope itself from the claimed ids. A test proves that one community's message can't reach another's contacts.
- **Rule 3:** nothing encrypted is filtered or sorted.
- **Rule 4, children:** recipients are adults only, checked when the list is made and again at each send.
- **Rule 5:** no address, name, subject or token in a log. The unsubscribe link holds an opaque random token, and the service and the gateway log route patterns, not query strings.
- **Permission and entitlement:** `broadcasts.send`; `communications.email`, declared for the first time in a manifest.
- **Audit:** queued, stopped and deleted, with ids and counts only.

## Contracts

Staff routes on the API hostname, all `POST`, under `/v1/broadcasts/`: `list`, `read`, `audience-count`, `create`, `delete`.

Public routes, no sign-in, `billing: "exempt"`:

- `GET /v1/public/unsubscribe?t=…`: the page. `no-store`, no referrer, no scripts.
- `POST /v1/public/unsubscribe?t=…`: the block. The path is fixed, because the gate allows no path value on a `POST`. It has no Turnstile and no per-address limit, because mail apps call it from shared servers without a person. The 256-bit token can't be guessed, and the gateway's cap on public writes still applies.

Settings: `BROADCAST_MAIL_ENABLED` (on in staging, off in production) and `BULK_MAIL_PER_SECOND` (1 in staging). The rate is for each task, and two tasks overlap during a deploy. In production it is set to at most a quarter of the account's limit a second, so sign-in codes always have room in each second. The daily limit is separate (see Risks).

Port: `BulkMail` in the new module, with an SES adapter beside the others. ADR 0046 also records that D13's general `EmailProvider` stays split into small ports.

## Infrastructure and cost

- `enable_ses` replaces "staging only". Production's resources are ready and off.
- The proof inbox stays staging only.
- Two CloudWatch alarms to the existing topic: bounce rate at 2% and complaint rate at 0.1%, the levels [AWS advises](https://docs.aws.amazon.com/ses/latest/dg/reputationdashboard-cloudwatch-alarm.html). They read an hourly average, and a quiet hour doesn't clear an alarm. Staging and production are separate accounts, so staging can't trip production's.
- **Cost:** two alarms, about USD 0.20 a month. Email is USD 0.16 for each 1,000 on SES's Essentials plan, which new accounts start on ([SES pricing](https://aws.amazon.com/ses/pricing/), read 2026-12-23), with no monthly fee. An account can switch to pay-as-you-go pricing. Nothing unparks staging.

## Risks

- **Emailing the wrong people or twice.** Unique rows, mark-before-send, a re-check per person, and tests that stop the sender at each step.
- **Mail reputation.** One bad list could hurt sign-in codes for every parish, because they share a domain and account. SES stops mailing addresses that bounced or complained, and the alarms warn us. Neither isolates one parish from another.
- **The daily limit is shared.** Nothing caps broadcasts by day or by community, so a very heavy day could use up the account's daily limit and hold up sign-in codes. A community that queues many messages also gets more turns than one that queues one. Neither can happen while production sending is off. The production email runbook makes checking this a step before switching on.
- **Production email waits for DNS.** AWS checks the mail records on the live domain. Terraform writes them to the new Route 53 zone, which isn't attached to the live domain until the cutover (ADR 0041). So before that, the project owner copies the mail records to the domain's current DNS. The runbook lists them.
- **Staging can't prove real volume.** The SES sandbox sends 200 emails a day, one a second, to verified addresses only.
- **Unsubscribe law.** The Spam Act needs a working unsubscribe link and a clear sender. Whether a parish may email each contact is the parish's duty, and the client terms should say so.

## Laravel parity

| Laravel                                                      | Core                                                                        |
| ------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Subject, message, send now                                   | Kept                                                                        |
| Schedule with date and time (stored, never sent)             | **Changed:** it sends                                                       |
| Goes to every contact with an email, Inactive too            | **Changed:** active adults only (decided 2026-11-20)                        |
| No unsubscribe                                               | **Changed:** a link, one-click headers and a block list                     |
| Message type: one choice, "Notification"                     | **Dropped**: a field with one value                                         |
| History, View details, Delete with confirm                   | Kept                                                                        |
| Search box and status filter that do nothing                 | Status filter works; search **dropped**, because the text is encrypted (O3) |
| Cards: Total, Delivered, Scheduled, Open Rate (fixed at 86%) | "Delivered" becomes "Sent"; Open Rate **dropped** (decided 2026-12-06)      |
| Communication Templates page (a mock-up that does nothing)   | **Dropped** (O3)                                                            |
| Any admin-panel user can send                                | **Changed:** needs the new permission                                       |
| Success message even when all sends fail                     | **Changed:** real counts                                                    |

## Out-of-band

For the project owner:

- **O1. Decided 2026-12-23.** A3 is split into A3a, A3b and A3c, in that order.
- **O2. Decided 2026-12-23.** The send queue is in the database, not SQS and EventBridge (ADR 0046).
- **O3. Decided 2026-12-23.** The search box and the Communication Templates mock-up are dropped.
- **O4. Decided 2026-12-23: yes.** Keep an unsubscribe block after the person's contact is deleted. It can't be read back as an address.
- **O5. Decided 2026-12-23: yes, with a reminder to staff on the compose page.** A broadcast's text may reach a mailbox hosted overseas, as every email from Laravel does today. ADR 0046 records it.
- **O6.** Later, for production: apply `enable_ses`, copy the mail records to the live DNS, then ask AWS for production sending.
