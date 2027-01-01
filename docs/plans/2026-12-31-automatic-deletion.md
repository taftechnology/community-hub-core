# Plan: Automatic deletion

Spec: docs/specs/2026-12-31-automatic-deletion.md
Status: approved (2026-12-31, Abdus Salam)
Slug: automatic-deletion

Each task is one commit, test first. Existing code to follow: `apps/api/src/shop-timer.ts` and its integration test for the timer; `app.due_shop_communities` (0077) and `app.purge_deleted_persons` (0078) for the functions; `apps/api/src/contact-sweep.ts` and `family-sweep.ts` for what follows a purge.

## Tasks

### 1. The two functions and the grant

- `packages/db`, migration 0081, by hand. Owned by `migrator`, `EXECUTE` for `app` only, a fixed `search_path`, and a policy for `migrator` where RLS needs one, as 0063 and 0077 do.
- `app.due_retention_communities(p_limit, p_after)` refuses a set tenant scope, pages by community id, and names a community that holds any of: a contact, family or life event hidden for 720 hours; an enquiry of 24 months; a support request closed for 24 months; a certificate request closed for 24 months by `updated_at`; a file that is discarded, or unused for 24 hours; an attachment row that was released or whose token has expired. For contacts, families and life events it repeats what each purge skips, so a community with only skipped rows isn't named. An index is added only where the plan of the query shows a full read of a large table.
- `app.purge_closed_support_requests(p_limit)` needs a tenant scope, takes 1 to 50, locks and skips, deletes the messages and then the requests, and returns the ids.
- `GRANT DELETE ON identity.email_changes TO identity`.
- Tests: each kind one hour before and one hour after its time; an open and a reopened support request; a certificate request that isn't closed; ids only; paging without a gap or a repeat; a community with only skipped rows isn't named; one whose only work is a discarded file is; the identity role can delete an email change and nothing more than before; a scope that is set, or missing, is refused; another community's rows stay; `app` still can't delete from the two tables itself.

### 2. The deletes in the modules

- `modules/features/forms`: `purgeOldSubmissions(tx, limit)`. It marks the attachments discarded in the same transaction, as the staff delete does, and returns the submission and file ids.
- `modules/features/records`: `purgeOldRequests(tx, limit)`, the same for the PDF.
- `modules/features/support`: `purgeClosedRequests(tx, limit)` around the function.
- `modules/core/identity`: `purgeOldChallenges(sql, now)` for `identity.otp_challenges` and `identity.email_changes`, 30 days after they expired, 500 at a time, locked and skipped. The hourly limits read these rows for an hour, so none of them changes.
- An audit action for each of the three tenant kinds. The rows are written in the deleting transaction with the system as the actor, as `people.person.purged` is.
- Tests: both sides of each edge; a child's enquiry goes with its key row; the attachment is discarded in the same transaction, and stays if that fails; at most the limit; two at once delete each row once; the sign-in and email-change limits still count.

### 3. The timer

- `apps/api/src/retention-timer.ts`: one pass an hour, the first a few minutes after the start. It pages until no due community is left. In each, the kinds in this order: `purgeDeletedPersons`, `purgeDeletedHouseholds`, `purgeDeletedLifeEvents`, enquiries, support requests, certificate requests. Each kind is up to 10 batches of 50, each in its own transaction. Then `releaseFiles` for enquiry attachments, and `sweepStale` with a limit for the objects. One kind that fails doesn't stop the others, and one community doesn't stop the next. It stops between batches.
- Then, outside any community: `sweepInvitationEmails`, `purgeOldChallenges`, and the hourly purges that the broadcast and push senders run today, moved here from both senders, with a cap for each pass.
- `sweepDeletedContacts` and `sweepDeletedHouseholds` leave the list, delete and restore routes. Their tests move to the timer. The invitation routes keep their own sweep, which decides what they answer.
- `RETENTION_JOB_ENABLED` in `env.ts`, on only for the exact word `true`, as `RECORD_REMINDERS_ENABLED` is; in `infra/`, `retention_job_enabled` with the default true, in `regions/au` and `modules/aws-ingress`, the task's environment list and the test that pins it. The asserts are run in a scratch probe first (AGENTS §4).
- Tests: a full pass over every kind in two communities; suspended, read-only and without the module; the file's object is deleted, and tried again at the next pass after a failure, when nothing else is due there; an erased contact's enquiry attachment goes; a failing kind; two timers at once give one audit row for each record; more than 500 leaves the rest; off means nothing is read; a log line holds counts only; a list route erases nothing.

### 4. The three lines on screen

- Enquiries, Certifications' requests and Help & Support, with the spec's words, from one place each. Shown also when the list is empty. Tests, axe, and the browser check at 1440 and 390 pixels, light and dark.

### 5. Documents

- `architecture.md` §12.4 (each "until the job ships" sentence, and the timers), status notes in ADRs 0020, 0021, 0026, 0031, 0035 and 0042, the roadmap (the row done, the lines that wait for a scheduler, snapshot), `docs/work-split.md`, and a short `docs/runbooks/automatic-deletion.md`: how to stop it, how to see what it did, and reading the waiting counts before it is switched on where there are real people. §12.4 also says that the contact purge skips a child; the function has no such check because contacts are adults, so that sentence is corrected.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                 | Change that must make a test fail            |
| --------------------------------------- | -------------------------------------------- |
| 720 hours, 24 months and 30 days        | Shorten each by a day                        |
| An open support request stays           | Drop the closed check                        |
| A certificate request in progress stays | Drop the status check                        |
| An erased contact's attachments go      | Drop `releaseFiles` from the pass            |
| The attachment goes with the enquiry    | Drop the discard                             |
| A read-only community's data goes too   | Ask the billing guard first                  |
| Work stays inside one community         | Drop the community from the delete, past RLS |
| `app` can't delete support requests     | Grant it                                     |
| Each batch is audited                   | Drop the audit call                          |
| The limit for one pass                  | Drop the cap                                 |
| The switch                              | Start the timer without reading it           |

## Migration wave and rollback

One expand wave, 0081: two functions and a grant. Undo: set `retention_job_enabled` to false, or revert the pull request, which also brings back the erasing from the lists. Nothing that was deleted comes back, except from a backup. If another lane takes 0081 first, this one takes the next number.
