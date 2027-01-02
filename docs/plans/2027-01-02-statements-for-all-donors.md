# Plan: Statements for all donors

Spec: docs/specs/2027-01-02-statements-for-all-donors.md
Status: approved (2027-01-02, Abdus Salam)
Slug: statements-for-all-donors

Each task is one commit, test first. Existing code to follow: `modules/features/giving/infrastructure/statements.ts` (the builder stays the only one), the membership email queue (`modules/features/membership/infrastructure/email-queue.ts`, `apps/api/src/membership-email-timer.ts`) for claiming, pace and brake, and the Deleted lists for paging and focus. Migration wave: expand only. It needs 0083, so the branch starts after Deleted lists is merged.

## Tasks

### 1. The three tables

- Migration 0084: the three tables with RLS and FORCE RLS; the checks (one donor key, the statuses, an end reason exactly when ended); one open run for each community, and one waiting or sending row for each contact and year, as partial unique indexes (an address is kept single by the lock of task 3); `person_id` with the community key and `on delete cascade`; `donation_id` and `run_id` with the community key; `giving_statement_gifts` goes with its statement (`on delete cascade`); `app.due_statement_communities(limit, after)`, which answers only communities with a run that hasn't ended. The new columns' classes go in the giving manifest.
- Tests: each check from both sides; another community; the grants and the function's search path; `app.purge_deleted_persons` and `app.self_delete_member` with a waiting and a sent row; the function sweeps and registries.

### 2. The donors of a year

- `listYearDonors` and `countYearDonors` in the giving module: donors, gifts, totals and states in SQL, from one shared query; keyset paging in a fixed order; names opened for one page. Latest gift first, then id. Counted as well: the gifts that belong to nobody, deleted contacts, and addresses that have linked and unlinked gifts, compared by the gifts' own index.
- The single statement and this query use the same rule for which gifts count. One test builds a parish with every kind of gift and checks that each donor's total here equals the total of their single statement.
- `sendStatement` writes a `giving_statements` row, claimed before the email and settled after it with its gifts, in separate transactions, so that no transaction waits for the mail service. It uses the bulk mail port (`apps/api/src/mail/ses-bulk-mail.ts`), which tells a refusal from no answer, and refuses a donor who waits in a run. The contact's address comes from `readMailableAddress`. The two sentences of S6.
- The single statement's existing tests stay, with the new outcomes.
- Tests: 30 June and 1 July; refunds in full, in part and in a later year; deleted, disputed, in review and unpaid; two contacts with one address; an address with two names; a gift linked after its address got a statement; an inactive contact; an erased, a deleted and a restored contact; equal names; the donor at the edge of a page.

### 3. Starting, stopping and sending

- The Zod contracts of the five routes first.
- `startRun`: under the community's statement lock, which the single send takes too, refuses a year that hasn't ended, a missing legal name and a second run; queues in one statement the donors with an address who haven't been sent one and none of whose gifts is on a sent statement of the year, and the "Changed since" ones when asked, marked `again`. `stopRun` removes what waits. `settleStatement` tries a failed one again, and sends an uncertain one again or marks it as sent.
- `statement-timer.ts` in the service: communities in turn, a few each; suspended, read-only and without Giving wait; the shared brake and pace; claim, build, send, settle; a row left in `sending` for 15 minutes becomes `unsure`; a donor with nothing to state leaves the run, and so does one, unless marked `again`, with a gift that is by now on another sent statement; the run ends when nothing waits. Runs older than 14 days are ended before the check that a community may send, so a suspended one ends too.
- Tests: a whole parish, each email compared with its donor; two timers at once; a single send against a run; the representative gift linked or deleted; a gift sent to an address and then linked to a contact who waits; a stop during a send; a crash before and after the mail service answers; the brake; a linked, refunded, deleted and erased donor between start and send; 14 days.

### 4. Printing and the routes

- `printStatements`: 50 donors a page of the run of those without an address, made by the same builder.
- The five routes, with the order of checks of the other giving routes; the audit rows.
- Tests: each permission alone and the Finance role; a support session; read-only; suspended; strict bodies; no name, address or amount in a log line, an audit row or an error.

### 5. The screen

- "Yearly statements" in Donations, the numbers, the list with filter and pager, the question with the box, progress that refreshes while the run goes, Stop, Try again, Send again, Mark as sent, and the print document with a page for each donor. "Changed since" and "May have been sent" say what to do.
- Checked in a browser at 1280 and 390, light and dark, and as a PDF of several pages.
- Tests: each state; no button without the permission; a switch of community while loading; focus; axe.

### 6. Documents

- ADR 0057, `architecture.md` (the module table and the jobs), a runbook for a run that waits or stops, the roadmap and the work list. The numbers of the measurement go in the pull request.

## Settings pinned by a test

| Setting                                                                                      | The change that must make its test fail            |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Both permissions on every route                                                              | Drop `people.view` from one                        |
| One builder for both statements                                                              | Build the yearly one without the "not erased" rule |
| A timeout is uncertain, not refused                                                          | Map it to refused; the retry test sends twice      |
| Claimed and marked before the email leaves                                                   | Mark after sending; the crash test sends twice     |
| A donor with a gift on another's sent statement is left out, at the start and before sending | Drop the check at either place                     |
| The single send and a run share one lock                                                     | Take no lock in the single send                    |
| The brake                                                                                    | Skip `holds()`                                     |
| A year that hasn't ended is refused                                                          | Compare with the year's start                      |
| No transaction is open while the mail is sent                                                | Send inside the claim's transaction                |
| Row security on the three tables                                                             | Drop FORCE on one                                  |

## Rollback

The earlier version ignores the tables, and a run waits until this version is back. A run older than 14 days then ends by itself. Nothing in the gifts is changed, so there is nothing to undo.
