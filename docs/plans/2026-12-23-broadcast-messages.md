# Plan: Broadcast Messages and the send queue

Spec: docs/specs/2026-12-23-broadcast-messages.md
Status: approved (2026-12-23, Abdus Salam)

Nine tasks, one commit each, each with its test first. One migration (0062), expand only. No new dependency. Nothing is applied, and staging stays parked.

## Task 1: the module, the tables and the permission

- **Files:** new `modules/features/communications/` (package, TypeScript and test configs as the forms module has them, manifest, `db/schema.ts`), `pnpm-workspace.yaml`, `turbo.json`, `apps/api/{package,tsconfig}.json`, `apps/api/Dockerfile` if it lists modules, `packages/db/drizzle.schema.ts`, migration `0062_broadcasts.sql` with its snapshot, `modules/core/access/{domain/role,db/schema}.ts`, `packages/policy/src/decide.ts`, `packages/contracts/src/access.ts`, `apps/admin/src/role-labels.ts`, and the tests that pin the permission lists in each of those places.
- `app.broadcasts`, `app.broadcast_recipients` and `app.email_unsubscribes`, as the spec's Data section. `subject` and `body` are null exactly when `deleted_at` is set. `status` is one of `scheduled`, `sending`, `sent`, `stopped`. Recipient `status` is one of `pending`, `sending`, `sent`, `failed`, `unsure`, `skipped`.
- `app.claim_due_broadcasts(p_limit)`, `app.resolve_unsubscribe(p_token_hash)` and `app.purge_broadcast_recipients(p_limit)`: `SECURITY DEFINER`, fixed `search_path`, owned by `migrator`, revoked from `PUBLIC`, granted to `app`, and raising when a tenant scope is set. `migrator` is under FORCE RLS, so the tables get read, update and delete policies `TO migrator` where a function needs them, as 0038 and 0033 do.
- `app` keeps `UPDATE` only on these columns, as 0056 does. Broadcasts: `status`, `stop_reason`, `subject`, `body`, `started_at`, `finished_at`, `deleted_at`, `next_attempt_at`, `lease_token`, `lease_until` and the counts. Recipients: `status`, `attempted_at` and `token_hash`. Blocks: none. Indexes: unique on `token_hash`, and one for the due predicate.
- `app.self_delete_member` and `app.purge_deleted_persons` are replaced with their latest bodies (0058 and 0056) plus one delete each. The migration test compares the rest of each body with the one before.
- `broadcasts.send` joins the catalogue and the custom-role constraint, and the three roles hold it. The manifest declares it and the feature `communications.email`.
- **Tests:** RLS and FORCE on all three tables; one community can't read, insert into or update another's rows; `app` can't change a column it wasn't granted; the three functions refuse a scope, find rows in two communities, and return ids or a count only; the purge keeps a row one day short of a year; the due predicate against a future, leased, paused, deleted, sent and stopped message; both deletion functions remove the person's recipient rows and keep the block; each role's permission list.
- **Must not break:** contact purge, self-deletion, existing custom roles.

## Task 2: composing, history and the audience

- **Files:** `modules/features/communications/{domain,infrastructure,public}`, and an email reader in `modules/core/people/infrastructure/` exported from its `public/`.
- `createBroadcast` (idempotent on `client_key`), `listBroadcasts`, `readBroadcast`, `deleteBroadcast`, `countAudience`. Subject and body are sealed under the community key with their own labels. Every change writes one audit event with ids and counts only.
- The people reader takes one contact id and returns the address if that contact is adult, active and not deleted. It opens the email field only. The audience itself is one SQL query on clear columns and the blind index, with nobody who is on the block list by address or by contact.
- **Tests:** the limits on subject, message and schedule time; the same key twice makes one message; the same key with different text is refused; the audience leaves out a minor, an Inactive contact, a deleted one, one with no email, one who unsubscribed, and another community's; a delete removes the ciphertext.

## Task 3: the sender

- **Files:** `modules/features/communications/{domain/bulk-mail,infrastructure/sender}.ts`, and `apps/api/src/broadcast-sender.ts` for the timer.
- One pass:
  1. Lease one due message through `claim_due_broadcasts`, with a random lease token.
  2. In the community's scope, check that it isn't suspended or read-only and that the plan has `communications.email`. If not, stop it with a reason. These live in the `platform` schema, so they are read on the platform connection. Step 6 reads them again just before each person's transaction.
  3. If the message has no list yet, write the recipient rows with one `insert … select … on conflict do nothing` and set `started_at` in the same transaction.
  4. Mark rows left at `sending` by an earlier lease as `unsure`. Past 48 hours, stop and count the rest as not sent.
  5. Read the ids of up to 25 pending people.
  6. For each person: in one transaction, renew the lease and check the lease token, the message and the person again, read the address, store the token's hash and mark `sending`. Commit, send, and record the result in a second transaction, which changes the row only while it is still `sending` under this lease. If that write fails, the row stays `sending` and step 4 of the next pass makes it `unsure`.
  7. If no row is `pending` or `sending`, count the rows by status and finish the message. Otherwise release the lease and put it at the back of the line.
- No transaction is open while SES is called. The pace comes from `BULK_MAIL_PER_SECOND`. The timer starts the next pass at once while work remains, and otherwise after 10 seconds. Once an hour it also runs `purge_broadcast_recipients`. A pass that throws is logged by class and doesn't stop the timer.
- **Tests, with a fake clock and mail port:** stopping at each step and starting again never sends twice, including between the list and the first send; two senders at once send each person one email; an expired lease stops the first sender; a timeout, or a result that couldn't be recorded, becomes `unsure` and isn't retried; the counts always add up to the list; a throttle puts the person back and pauses 15 minutes; a message deleted, or a community suspended, mid-send stops before the next person; someone who unsubscribes, is made Inactive, is deleted, or is corrected to a child after the list was made is skipped; a changed address gets the new one; two communities' messages take turns; an address is never in a log line.

## Task 4: SES and the service

- **Files:** `apps/api/src/mail/ses-bulk-mail.ts`, `apps/api/src/{env,index,server}.ts`.
- The adapter sends one plain-text email with the display name, the reply-to, `List-Unsubscribe` and `List-Unsubscribe-Post`, and today's configuration set. The installed SES SDK (3.1151.0) takes these headers on a simple message. The display name is encoded so that a comma, quote, line break or accent can't change the header. It returns `sent`, `refused`, `throttled` or `unsure`, and logs a class name only.
- `BROADCAST_MAIL_ENABLED` and `BULK_MAIL_PER_SECOND` (1 to 50). With the switch off, the timer never starts and `create` answers 503.
- At SIGTERM the timer stops claiming, and the drain waits for the email in hand.
- **Tests:** the exact SES input; each SES error class to its result; header injection through the Site Title and the subject; the switch; the drain.

## Task 5: the staff routes

- **Files:** `packages/contracts/src/broadcasts.ts`, `apps/api/src/broadcast-routes.ts`, `gate.ts` and `server.ts` for one body size (64 KiB, on `create` only), the route snapshot and the billing-guard table.
- Five `POST` routes as the spec's Contracts. `create` and `delete` use the write guard.
- **Tests:** permission, entitlement, read-only and suspended answers for each route; another community's id is a 404; no other route takes the larger body; no address in any answer.

## Task 6: unsubscribe

- **Files:** `apps/api/src/unsubscribe-routes.ts` and its page, the route snapshot, and the block-list writer in the module.
- The path is fixed, `/v1/public/unsubscribe`, with the token in `?t=`, so the gate needs no change. `GET` shows the page and writes nothing. `POST` accepts the page's form and a mail app's `List-Unsubscribe=One-Click` body, resolves the token outside a scope, then writes the block in the community's scope, copying `email_bidx` from the contact in SQL. Doing it twice is the same as once.
- The page has fixed text, the escaped Site Title, no script, a policy that allows only its own form, `no-store`, and `Referrer-Policy: no-referrer`.
- **Tests:** a GET changes nothing; a POST blocks that person in that community only, and the sender then skips them; two people who used the same address at different times can each be blocked; an unknown or expired token gets the "expired" page and writes nothing; a post with no `Origin` and one from a mail provider's site both work; the token isn't in the log; a blocked person still gets a sign-in code; the service starts with both routes in place.

## Task 7: the admin screens

- **Files:** `apps/admin/src/broadcasts*.tsx`, `broadcasts-api.ts`, `nav.tsx`, `people-access.tsx`, routes, and tests.
- Communication → Broadcast Messages: the cards, the list with its status filter and paging, compose with the live count and the confirm step, view, and delete with confirm. Upgrade prompt without the plan key. A notice says when sending is switched off.
- **Tests:** each state (loading, empty, error, no plan, no permission); the confirm step names the count; a double click sends one request; the counts say "Sent", never "Delivered"; axe on each screen.
- Checked in the browser at desktop and phone widths on the local stack.

## Task 8: Terraform

- **Files:** `infra/regions/au/{main,ses,proof-inbox,variables}.tf`, both var files, `infra/modules/aws-ingress/{main,variables}.tf`, and their tests.
- `enable_ses` replaces the staging test: true in staging, false in production. The mail records take the ingress module's zone, because production's zone is made there. The proof inbox gets its own staging-only condition, so production never creates it. The two alarms go on the existing topic: hourly average, 0.02 and 0.001, missing data ignored.
- The two new settings reach the task. Staging has the switch on at one email a second; production has it off.
- Tests don't read the var files, so every staging run sets `enable_ses` itself.
- **Tests:** production with `enable_ses` false plans no mail resource; with it true, it plans the same set as staging and no proof inbox; the exact send policy; both alarms' metric, threshold and topic; the settings in the task.
- These assertions were run in a scratch copy on 2026-12-23, offline: region 17 passed, ingress 46 passed. Pins 10, 11 and 13 were each broken there and failed a run. The scratch copy isn't committed.

## Task 9: the documents

- ADR 0046, `architecture.md` (D13, the module table, §17, §18, the hosting table), `docs/roadmap.md`, `docs/work-split.md` (A3 becomes A3a, A3b and A3c), and the runbooks: the next staging apply, and production email (apply `enable_ses`, copy the mail records to the live DNS and check them, ask AWS for production sending, set the rate to at most a quarter of the limit, then switch on).
- The roadmap marks this chunk done and names A3b next.

## Security settings and the change that must break each test

| #   | Setting                                                         | Change                                  | Test that fails                  |
| --- | --------------------------------------------------------------- | --------------------------------------- | -------------------------------- |
| 1   | FORCE RLS on the three tables                                   | remove it from one                      | schema and isolation tests (1)   |
| 2   | `claim_due_broadcasts` refuses a scope                          | remove the check                        | migration test (1)               |
| 3   | Adults only at send time                                        | drop `is_minor = false` from the reader | audience and sender tests (2, 3) |
| 4   | Unsubscribed people are skipped at send time                    | drop the second check                   | sender test (3)                  |
| 5   | Marked before sending                                           | mark after sending                      | crash test (3)                   |
| 6   | Lease token checked for each person                             | drop it from the update                 | two-sender test (3)              |
| 7   | Display name can't inject a header                              | join it raw                             | adapter test (4)                 |
| 8   | `broadcasts.send` on every staff route                          | remove it from `create`                 | route test (5)                   |
| 9   | GET doesn't unsubscribe                                         | write the block on GET                  | page test (6)                    |
| 10  | Send policy names only the configuration set and the one sender | use `*`                                 | Terraform test (8)               |
| 11  | Production is off                                               | set either switch true                  | Terraform test (8)               |
| 12  | `app` can't change ungranted columns                            | grant UPDATE on the table               | migration test (1)               |
| 13  | The proof inbox is staging only                                 | use `enable_ses` for it                 | Terraform test (8)               |

Each change is made once, seen to fail, put back and reported. The weakened code is never committed.

## Rollback

Set `BROADCAST_MAIL_ENABLED` to false: sending stops within one email, and history still reads. Reverting the code leaves the three tables unused. The two deletion functions keep working with or without the new code, because the tables stay.

## How it's proved

The next milestone staging proof: send to two verified synthetic addresses, one unsubscribes, a second message reaches only the other, and a scheduled message goes out on time. Staging can't prove volume or real delivery.
