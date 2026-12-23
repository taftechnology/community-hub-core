# ADR 0046: The send queue is in the database

Status: accepted (2026-12-23, Abdus Salam)
Date: 2026-12-23
Spec: `docs/specs/2026-12-23-broadcast-messages.md`
Changes: architecture §18 and the hosting table ("SQS and EventBridge, when the first job needs them"); D13

## Context

Broadcast Messages is the first work that outlives a request. Architecture §18 planned an outbox, SQS and EventBridge for it. Each email needs a database row anyway, for the history, the counts and the promise never to email a person twice.

## Decision

1. **The queue is the `app.broadcasts` and `app.broadcast_recipients` tables.** The service looks for due work every 10 seconds.
2. **Claiming crosses tenants, working doesn't.** One `SECURITY DEFINER` function leases a due message and returns its ids. Everything after that runs in that community's scope under RLS.
3. **At most once.** A person is marked before the email is handed to SES. A send with no clear answer is never retried.
4. **Announcements (A3b) and push (A3c) use the same sender.** They add work to it, not another queue.
5. **`app.outbox` stays unused.** Events between modules can still use SQS later.
6. **D13's `EmailProvider` stays split into small ports.** Bulk mail gets its own port, `BulkMail`, so nothing that sends a sign-in code can send to a list.

7. **Delivery overseas (project owner, 2026-12-23).** Email a parish sends to a person goes from SES in Sydney to that person's own mail provider, wherever it is. ADR 0013 accepted this for sign-in codes. This extends it to messages staff write. The compose page tells staff not to put private details in a broadcast.

## Consequences

- No new AWS service, no monthly queue cost, and no personal data in a queue.
- Sending happens only while a task runs, and shares its memory and database connections. One sender runs in each task, one email at a time.
- A crash between SES accepting an email and our note of it leaves that person as `unsure`.
- Revisit above about 100,000 emails a month, or when a job must not share the service's memory.

## Alternatives rejected

- **SQS and EventBridge.** Two more services, a dead-letter queue and backlog alarms, and still the same rows.
- **The in-memory tracker (`deferred.ts`).** It holds 100 jobs and loses them in a crash.
- **A separate worker task.** About the cost of a second service task, for one customer's email.
