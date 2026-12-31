# Automatic deletion

Once an hour the regional service deletes what is past its time, in every community. The design is in [ADR 0054](../adr/0054-automatic-deletion.md), and the periods are in [architecture §12.4](../../architecture.md#124-retention-and-privacy-requests). What it deletes can't be brought back, except from a database backup.

## What it did

Search the service's log group for these messages. They hold counts and error classes only.

| Message              | Meaning                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------- |
| `retention_pass`     | A pass deleted something: a count for each kind. A pass that found nothing says nothing |
| `retention_…_failed` | One kind failed in one community. The others went on, and the next pass tries again     |

Each batch also writes an audit event with the ids, in the community it belongs to.

A failure that comes back every hour needs a look. `retention_enquiries_failed` and `retention_certificate_requests_failed` also appear when a record has a file and the files bucket isn't set up.

Without a files bucket the timer still deletes records that have no file, and leaves stored files alone.

A large backlog takes several passes: at most 500 of a kind in a community each hour.

## Stop it

Only the project owner can.

1. Set `retention_job_enabled = false` in the environment's file under `infra/regions/au/env/`.
2. Plan and apply, as for any other change. New tasks start without the timer.
3. To stop it sooner, set the service to zero tasks. The whole service is then off.

It stops everything: contacts and families deleted by staff stay hidden and aren't erased, expired invitation addresses wait for the next invitation action, and the recipient lists of old messages stay. Turn it on again as soon as the reason has gone.

## Stop it first when

- **A lawyer asks to keep something.** There is no hold on a single record yet.
- **A database backup is restored** to look for a record that was deleted. The first pass comes five minutes after the service starts, and deletes it again.
- **Old data is imported.** An enquiry older than 24 months goes in the first pass. The migration decides which ones to bring, and counts them before the timer runs.

## After a mistake

1. Stop it.
2. Restore a backup beside the live database, never over it.
3. Find out from the audit events which ids were deleted, and when.
