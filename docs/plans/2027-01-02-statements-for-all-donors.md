# Plan: Statements for all donors

Spec: docs/specs/2027-01-02-statements-for-all-donors.md
Status: draft
Slug: statements-for-all-donors

Each task is one commit, test first. Existing code to follow: `modules/features/giving/infrastructure/statements.ts` (the builder stays the only one), the membership email queue (`modules/features/membership/infrastructure/email-queue.ts`, `apps/api/src/membership-email-timer.ts`) for claiming, pace and brake, and the Deleted lists for paging and focus. Migration wave: expand only. It needs 0083, so the branch starts after Deleted lists is merged.

## Tasks

### 1. The two tables

- Migration 0084: both tables with RLS and FORCE RLS; the checks (one donor key, the statuses, an end reason exactly when ended); one open run for each community and one open row for each donor and year, as partial unique indexes; `person_id` with the community key and `on delete cascade`; `donation_id` and `run_id` with the community key; `app.due_statement_communities(limit, after)`, which answers only communities with a run that hasn't ended.
- Tests: each check from both sides; another community; the grants and the function's search path; `app.purge_deleted_persons` and `app.self_delete_member` with a waiting and a sent row; the function sweeps and registries.

### 2. The donors of a year

- `listYearDonors` and `countYearDonors` in the giving module: donors, gifts, totals and states in SQL, from one shared query; keyset paging in a fixed order; names opened for one page. The gifts that belong to nobody and the addresses that are also a contact's are counted.
- The single statement and this query use the same rule for which gifts count. One test builds a parish with every kind of gift and checks that each donor's total here equals the total of their single statement.
- `sendStatement` writes a `giving_statements` row, claimed before the email and settled after it, in separate transactions, so that no transaction waits for the mail service.
- Tests: 30 June and 1 July; refunds in full, in part and in a later year; deleted, disputed, in review and unpaid; two contacts with one address; an address with two names; an erased, a deleted and a restored contact; equal names; the donor at the edge of a page.

### 3. Starting, stopping and sending

- `startRun`: under a lock, refuses a year that hasn't ended, a missing legal name and a second run; queues in one statement the donors with an address who haven't been sent one, and the changed ones when asked. `stopRun` cancels what waits. `retryStatement` for one that failed.
- `statement-timer.ts` in the service: communities in turn, a few each; suspended, read-only and without Giving wait; the shared brake and pace; claim, build, send, settle; a row left in `sending` for 15 minutes becomes `unsure`; a donor whose gift was linked meanwhile, or who has nothing to state, becomes `skipped`; the run ends when nothing waits, or after 14 days.
- Tests: a whole parish, each email compared with its donor; two timers at once; a stop during a send; a crash before and after the mail service answers; the brake; a linked, refunded, deleted and erased donor between start and send; 14 days.

### 4. Printing and the routes

- `printStatements`: 50 donors a page of the run of those without an address, made by the same builder.
- The five routes, contracts first, with the order of checks of the other giving routes; the audit rows.
- Tests: each permission alone and the Finance role; a support session; read-only; suspended; strict bodies; no name, address or amount in a log line, an audit row or an error.

### 5. The screen

- "Yearly statements" in Donations, the numbers, the list with filter and pager, the question with the box, progress that refreshes while the run goes, Stop, Try again, and the print document with a page for each donor. "Changed since" and "May have been sent" say what to do.
- Checked in a browser at 1280 and 390, light and dark, and as a PDF of several pages.
- Tests: each state; no button without the permission; a switch of community while loading; focus; axe.

### 6. Documents

- ADR 0057, `architecture.md` (the module table and the jobs), a runbook for a run that waits or stops, the roadmap and the work list. The numbers of the measurement go in the pull request.

## Settings pinned by a test

| Setting                                       | The change that must make its test fail            |
| --------------------------------------------- | -------------------------------------------------- |
| Both permissions on every route               | Drop `people.view` from one                        |
| One builder for both statements               | Build the yearly one without the "not erased" rule |
| Claimed and marked before the email leaves    | Mark after sending; the crash test sends twice     |
| The brake                                     | Skip `holds()`                                     |
| A year that hasn't ended is refused           | Compare with the year's start                      |
| No transaction is open while the mail is sent | Send inside the claim's transaction                |
| Row security on both tables                   | Drop FORCE on one                                  |

## Rollback

The earlier version ignores both tables, and a run waits until this version is back. A run older than 14 days then ends by itself. Nothing in the gifts is changed, so there is nothing to undo.
