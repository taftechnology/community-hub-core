Spec: docs/specs/2026-12-15-public-event-rsvp.md

# Plan: Public event RSVP

Status: approved (2026-12-16, Adnan Bin Hossen)
Branch: feat/2026-12-15-public-event-rsvp (from `origin/main` at `7f1b9b2a`; the spec is committed as `a6fcc5b4`)
Base: `main` at `eef00dfc`, merged into the branch before Task 0. Next migration: `0047` (the spec says `0046`; PR #139 took it first, so this one is renumbered as docs/work-split.md says).
Sensitive: **yes** (tenancy: a signed-out public write; children's data: the under-18 answer, ADR 0035). Full spec and full plan. The second review runs when the pull request opens, on a model that differs from the implementer's and the reviewer's.

## Shape

Ten tasks (0 to 9), **one commit each**, test first. Task 8 is the browser check, run by the orchestrator. It commits only if it finds a fix. This plan is committed on its own, after approval and before Task 0.

**One chunk, one pull request.** The exception to AGENTS.md §3 (three modules: engagement, forms and people, plus `apps/api`) is recorded in the spec header (chunk owner, 2026-12-15). If two pull requests are ever wanted, the seam is after Task 3: the activity kind and the staff RSVP lines (Tasks 0 to 3) work alone.

**Migration wave: expand only.** One migration, in Task 0. The deployed service ignores the new columns until Tasks 2 and 4 ship: `source` has a default, and the widened `NOT NULL`s accept every existing insert.

**Rollback.** Before production use: revert the pull request. After use: leave `PUBLIC_RATE_LIMIT_KEY` unset (every public call answers 503), then revert the code. The columns stay. Re-adding `NOT NULL` to `event_rsvps.added_by_user_id` or `forms.created_by` is a later contract step, after deleting or re-owning the public rows and system forms. The recovery note at the end of `0047` says so.

**Terraform.** None. No probe.

**No ADR.** The system form, the daily ceiling and the 409 are behaviour inside the forms and engagement modules, recorded in the spec. No architecture decision (D…) or ADR changes. ADR 0035 is applied unchanged.

## Spec clarifications (found by the plan check; they narrow the approved spec and change no decision)

- **Time zone.** Core has no per-community time zone. Staff routes take it from the request, and forms use `DEFAULT_TIME_ZONE` (`Australia/Sydney`, `modules/features/forms/domain/limits.ts:31`). So "not ended" is judged in `DEFAULT_TIME_ZONE` until a community time zone exists.
- **The daily ceiling is approximate under concurrency.** The count and the insert are serialised per event (the event lock), not across a community's events, so parallel RSVPs to different events can pass 1,000 by a few. The ceiling's purpose (bounded storage) still holds.
- **Malformed `Origin`** is checked where the forms route checks it: after `checkConfig` and before Turnstile, answering the bare 404.
- **The RSVP CSV export** is unchanged (no `source` column). The staff list shows the tag.

## Working rules for every task

- Test first (RED), minimum code (GREEN), refactor. Run `pnpm gate` before reporting, tee'd to `.superpowers/sdd/t<N>-gate.log`, and each targeted test run tee'd to its own log. Every test claim in the report names its log file. A claim without a log is not accepted.
- **Every commit leaves `pnpm gate` green.** A port or type change ships with every implementation and fake of it in the same commit.
- **Time.** Every time-dependent function takes `now`. Tests pass a fixed instant they define (`const NOW = new Date("2026-12-15T09:00:00Z")`) and build every other date from it. No test sleeps, uses a timer, measures duration or compares with the real clock.
- **Fixtures** are synthetic: addresses at `example.org`, phones `0491 570 101` and up, names like "Sentinel Alpha". Secret-shaped values are built at run time (`Buffer.alloc(32, 9)`). No `sk_` or `whsec_` strings. Nothing needs a `.gitleaksignore` entry.
- **Sentinel sweep.** Public route tests send one sentinel set (name, email, phone). They assert the set appears in no log line, thrown error, audit row, activity `detail`, or response body other than the permitted one.
- **Isolation.** Every repository and route integration test runs against two organisations, and inside one organisation two communities, each with an event and a system form with the same slug.
- **Races and interleavings** are tested with injected hooks (precedents: `afterRead` in `events.ts`, `beforeCreate` in `forms-contact-port.ts`). The hook inserts the conflicting row or changes the event at the exact point. Never by timing.
- **Limits are injected**, not seeded in bulk: `rsvpLimit` (precedent `events.ts:800`), `maxPerForm` (`submissions.ts:148`) and the new `dailyCeiling`. Each test sets a small value. A separate unit test pins the production constants (5,000, 10,000, 1,000).
- **Query counts, not time.** "Same work" is shown with the kit's injected tracer (step names and statement counts), never durations.
- Integration tests need the Docker Postgres. Only one run at a time uses it. The implementer states the exact command it ran.
- After a change to `packages/db`, rebuild it before running `apps/api` tests. Use turbo `--force` when a test reads a file outside its package.
- Commits contain only the files the task names. No `*-report.md`, no `.superpowers/`.

## Task table

| #   | Commit                                                              | Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Migration 0047, schemas, manifest                                   | `packages/db/drizzle/0047_*.sql`, its snapshot and journal, `modules/features/engagement/db/schema.ts`, `modules/features/forms/db/schema.ts`, `modules/core/people/db/schema.ts`, the three `module.manifest.ts`, their manifest and schema tests, the `packages/db` migration test                                                                                                                                                                                                                                                    |
| 1   | The `event_rsvp` activity kind                                      | `modules/core/people/infrastructure/activity.ts`, `activity.integration.test.ts`, `packages/contracts/src/people.ts` and its test                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2   | Engagement: staff RSVP activity, source, public add, title reader   | `modules/features/engagement/infrastructure/events.ts`, `event-rsvp-people.ts`, `public/index.ts`, `events.integration.test.ts`; `apps/api/src/event-rsvp-people.ts` (the port's new method), `apps/api/src/event-routes.ts` (keeps the delete body `{ deleted: 1 }`), `event-routes.test.ts` fakes                                                                                                                                                                                                                                     |
| 3   | Activity Logs title, staff RSVP lines end to end, RSVP row `source` | `apps/api/src/people-routes.ts` (activity read), `apps/api/src/people-activity-routes.integration.test.ts`, `apps/api/src/event-routes.integration.test.ts`, `packages/contracts/src/events.ts` (RSVP row `source`)                                                                                                                                                                                                                                                                                                                     |
| 4   | Forms: the system form                                              | `modules/features/forms/infrastructure/forms.ts`, `submissions.ts`, `public/index.ts`, `forms.integration.test.ts`, `isolation.integration.test.ts`; `packages/contracts/src/forms.ts` (`formsListBody.includeSystem`); `apps/api/src/forms-routes.ts`                                                                                                                                                                                                                                                                                  |
| 5   | Public RSVP route: contract, gate, checks before any write          | `packages/contracts/src/events-public.ts` (new), `packages/contracts/package.json` (`./events-public` export), `apps/api/src/events-public-routes.ts` (new; checks and uniform answers, write stubbed to 503), `apps/api/src/gate.ts`, `apps/api/src/index.ts` (`bindServices`, `buildRoutes`), route lists (`__snapshots__/production-routes.txt`, `second-factor-gate.integration.test.ts`, `index.test.ts`, `billing-guard.integration.test.ts`, `route-seams.test.ts`), `gate.test.ts`, `events-public-uniform.integration.test.ts` |
| 6   | Public RSVP route: the write                                        | `apps/api/src/events-public-routes.ts`, `apps/api/src/forms-contact-port.ts` (extract `resolveContactIn`), `modules/features/engagement/public/index.ts` (audit action registration), `events-public-routes.integration.test.ts`, `forms-public-routes.integration.test.ts` (unchanged behaviour after the extraction)                                                                                                                                                                                                                  |
| 7   | Admin                                                               | `apps/admin/src/all-contacts.tsx` (activity labels), `apps/admin/src/event-rsvps.tsx` (Website tag), `apps/admin/src/forms-api.ts` (`includeSystem`), `apps/admin/src/enquiries.tsx` (filter), their tests                                                                                                                                                                                                                                                                                                                              |
| 8   | Browser check (orchestrator)                                        | none, unless a fix is needed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 9   | Docs and roadmap (last commit)                                      | `architecture.md` (the public submit prose near line 506), `docs/roadmap.md`, `docs/work-split.md`                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## Task 0: migration 0047, schemas, manifest

**Behaviour.** Generate `0047_<name>.sql` with drizzle-kit from the schema changes. Drizzle covers the new columns, the CHECKs, the dropped `NOT NULL`s and the plain unique index `(org_id, community_id, system_key)`. Then add by hand:

- a `DO` block that raises if any form holds the slug `system-event-rsvp`;
- the `person_activity` kind CHECK recreated with `event_rsvp`, `NOT VALID`, then `VALIDATE CONSTRAINT`;
- the recovery note.

The new columns:

- `event_rsvps.source text not null default 'staff'`, with a CHECK on its two values and the pair CHECK `(source = 'staff') = (added_by_user_id is not null)`.
- `forms.system_key text null` with `CHECK (system_key in ('event_rsvp'))`, and the pair CHECK `(system_key is null) = (created_by is not null)`.

`packages/db/drizzle.schema.ts` needs no new factory: the tables exist. Each new column goes in its module's `module.manifest.ts` dataClasses as `internal`, with the manifest test. The people CHECK mirror (`schema.ts`) and `schema.test.ts` gain `event_rsvp`. Rebuild `@community-hub/db`.

**Tests (first).** The migration test:

- both pair CHECKs refuse a mismatched row;
- the slug guard raises on a seeded clash (run against a scratch schema);
- the activity CHECK accepts `event_rsvp`;
- RLS and FORCE RLS are unchanged on the three tables.

Also the manifest tests. Pins 1 to 3.

## Task 1: the `event_rsvp` activity kind

**Behaviour.**

- `PERSON_ACTIVITY_KINDS` gains `event_rsvp`, with a `detailFor` case whose detail is `{ eventId, action: 'added' | 'removed', source: 'staff' | 'public' }` (ids only), and the detail type.
- `packages/contracts/src/people.ts` gains `event_rsvp`, `guardian_linked` and `guardian_unlinked`, and a test asserts the two kind lists are equal.
- `personActivityDetail` gains optional `eventId`, `action`, `source` and `eventTitle`. `eventTitle` is response-only, filled in Task 3. All are optional, so no admin code breaks before Task 7.
- `recordPersonActivity` keeps its adult-only rule.

**Tests (first).** `activity.integration.test.ts`: the detail allow-list for the kind (an extra key is dropped), and a minor gets no line. The contracts test. Pin 37 (storage half).

## Task 2: engagement: staff RSVP activity, source, public add, title reader

**Behaviour.**

- `EventRsvpPeoplePort` gains `recordRsvpActivity(tx, { personId, eventId, action, source, actorUserId })`. `apps/api/src/event-rsvp-people.ts` implements it over `recordPersonActivity`, and the test fakes gain it, in this commit.
- Staff `addRsvp` calls it after the insert, and `deleteRsvp` after the delete. `deleteRsvp` returns `{ deleted, personId, source }`, and `event-routes.ts` still answers `{ deleted: 1 }` (existing test at line 1058 unchanged).
- `RsvpListRow` gains `source`.
- `readOpenEventIn(tx, scope, { eventId, now, timeZone, forUpdate })` returns the event only if it is open for RSVP. It selects by `org_id`, `community_id` and `id`.
- `addPublicRsvpIn(tx, scope, { event, status, rsvpLimit, contact })`. `contact` is a callback that returns `{ kind: 'person', personId } | { kind: 'none' }`. It runs, in order:
  1. capacity for a seat-taking status, and `rsvpLimit` → `full`;
  2. the callback;
  3. for a person: duplicate → `repeat`;
  4. else the insert with `source = 'public'` and a null actor → `added`, and `recordRsvpActivity`.
- `addPublicRsvpIn` reuses the count and insert helpers extracted from `addRsvp`. Staff `addRsvp` keeps its order (duplicate, then capacity). Pin 48 is not edited.
- The public insert uses `on conflict do nothing returning`. No returned row is `repeat`. An `afterDuplicateCheck` hook lets a test insert the conflicting row between the check and the insert.
- `readEventTitlesIn(tx, scope, eventIds)` returns titles for the activity join. It is exported from `engagement/public`.

**Tests (first).** `events.integration.test.ts`, with two organisations and two communities:

- each part of the open-event rule;
- capacity first, for a repeat and for a new person;
- declined on a full event;
- the injected `rsvpLimit`;
- the source and the null actor;
- the hook-driven conflict (gives `repeat`);
- `deleteRsvp`'s return;
- the staff activity lines through the port;
- titles only in scope.

Pins 4 to 6, 10 to 12, 15, 23, 36 (staff half), 39.

## Task 3: Activity Logs title, staff RSVP lines end to end, RSVP row `source`

**Behaviour.**

- The people activity read in `people-routes.ts` collects the `eventId`s of `event_rsvp` lines on the page and calls `readEventTitlesIn` once in the same scope, as it does for group names. It sets `eventTitle`, or "an event" when no title comes back.
- The RSVP list contract gains `source`.

**Tests (first).** `people-activity-routes.integration.test.ts`:

- the title is joined live: rename the event, and the line shows the new title;
- a deleted event shows "an event";
- an event id from another organisation or community is never resolved.

`event-routes.integration.test.ts`: staff add and delete each write one line with the right detail, through the real routes.

Pins 36 (route half), 37 (join half).

## Task 4: forms: the system form

**Behaviour.**

- `insertForm`'s slug candidate loop skips any candidate starting with `system-`. An exact `system-` slug (the `exactSlug` path, `forms.ts:839`) answers `invalid`.
- `findActiveFormIn` adds `and f.system_key is null`.
- Every staff function that takes a form id loads it with `system_key is null`, so a system form id answers `not_found`. That covers `getForm`, `saveDraft`, `publish`, `setStatus` (every action), `duplicateForm` and `deleteForm`.
- `listForms` and both status counts exclude system forms unless `includeSystem`. `formsListBody` gains `includeSystem`, and `assertRoom` counts non-system forms only.
- `ensureSystemFormIn(tx, scope, 'event_rsvp', { afterInsertAttempt? })` runs inside a savepoint:
  - It inserts the form: slug `system-event-rsvp`, title "Event RSVP", status `inactive`, `created_by` null, `on conflict (org_id, community_id, system_key) do nothing returning id`.
  - Only on a returned row, it inserts version 1 as published, with the spec's fixed definition (name as a text field mapped to `full_name`; event date with `dateKind` other) and settings with no confirmation, no notice and no mapping.
  - Then it re-reads and returns the form and its published version.
  - The definition is a constant, validated by the forms definition validator in a unit test.
- `insertIn` gains `exemptFromCap`, which only the system path passes. `maxPerForm` stays injectable.
- `countSystemSubmissionsIn(tx, scope, 'event_rsvp', since)` supports the daily ceiling.
- All of these are exported from `forms/public`.

**Tests (first).** `forms.integration.test.ts` and `isolation.integration.test.ts`:

- a staff form titled "System event RSVP", then `ensureSystemFormIn` succeeds;
- an exact `system-` slug is refused;
- the conflict path, with the row inserted first through the hook: one form and one version, no error;
- each of the eight staff functions on a system id answers `not_found` (a loop);
- list and counts with and without `includeSystem`;
- `assertRoom` with an injected cap;
- the public reader refuses a system form whose status was set to `active`;
- the cap exemption with `maxPerForm` 1;
- the definition is valid;
- two organisations with system forms with the same slug.

Pins 24 to 29, 41.

## Task 5: public RSVP route: contract, gate, checks before any write

**Behaviour.**

- The contract `publicEventRsvpRequest`: `community`, `event`, `name`, `email`, `phone?`, `status`, `under_18` and `turnstile_token`, all required except `phone`. A missing `under_18` is a 400 naming `under_18` (the forms helper `splitUnder18` defaults it, so the RSVP route does not use it). Response schemas for 200, 400, 409 and 503.
- `POST /v1/public/events/rsvps` runs the forms route's order:
  1. hostname → 404;
  2. media type → 415;
  3. JSON and schema → 400;
  4. `checkConfig` → 503;
  5. malformed `Origin` → 404;
  6. Turnstile;
  7. `resolvePublicTarget` with `module.engagement`;
  8. the limiter;
  9. the uniform 404.
- The `find` callback checks `module.forms` with a transaction-scoped entitlement query (`entitled(tx, scope, key)` on the same snapshot the kit's reader uses, added beside it in the kit), then `readOpenEventIn`.
- The limiter rule is `engagement.rsvp`, 10 a minute, with the exported `RateLimitRule`, counted whenever a community was found.
- In this task the write is a stub that answers 503, so the route is releasable.
- `gate.ts` renames `PUBLIC_FORMS_PATHS` to `PUBLIC_SUBMIT_PATHS` and adds the path.
- The route is registered with the forms submit route's surface and billing settings, wired in `index.ts`, and added to every route list.

**Tests (first).** `events-public-uniform.integration.test.ts`. Each cause gets the same bytes and headers:

- unknown community, suspended, read-only, no `module.engagement`, no `module.forms`;
- `Origin` not allowed, malformed `Origin`;
- draft, future `publish_at`, completed, `require_rsvp` false;
- an event of another community, an event of another organisation.

The tracer shows the same steps and statement counts for each. Further tests:

- a refused Turnstile writes nothing and reaches no database step;
- missing key or client IP → 503 before counting;
- a missing `under_18` → 400;
- the limiter at the 11th request;
- `gate.test.ts`: the preflight on the new path only.

Pins 5, 6, 8, 9, 31 to 34, 42 to 45.

## Task 6: public RSVP route: the write

**Behaviour.**

- Extract from `saveContact` a transaction-taking `resolveContactIn(tx, scope, { names, email, phone, emailBidx, phoneBidx, source })` in `forms-contact-port.ts`. It keeps `decide`, the system create inside a savepoint, the duplicate re-lookup after a unique race, and `beforeCreate`. It returns `{ kind: 'person', personId } | { kind: 'none' }`. `saveContact` keeps its own transaction and calls it with `source: 'form'`. The forms public route tests pass unchanged.
- The write opens the community key session once (`openCommunityKeySession`, as `forms-sealer.ts`), within one transaction:
  1. `readOpenEventIn(... forUpdate)`, with an `afterTarget` hook between the target step and the write for pin 7; 404 if it no longer holds;
  2. capacity and `rsvpLimit` (409), through `addPublicRsvpIn`'s first step;
  3. the daily ceiling, with `countSystemSubmissionsIn` over the 24 hours before `now` and `dailyCeiling` injected (1,000 in production) → 503 and the ids-only log line;
  4. under 18 = yes: `ensureSystemFormIn`, then `insertIn` as a child's submission (ADR 0035 branch), and stop;
  5. under 18 = no: `ensureSystemFormIn`; `insertIn` as an adult submission (cap-exempt); `addPublicRsvpIn` with the contact callback `resolveContactIn(..., source: 'event_rsvp')` (with `people.directory` read before the transaction); on `added` or `repeat` with a person, `linkContactIn` the submission.
- A `repeat` writes nothing. The submission insert runs inside a savepoint that the route rolls back on `repeat`, so no enquiry stays.
- Audit: `engagement.event.rsvp_added` (existing) and `engagement.event.rsvp_unlinked` (new: `defineAuditAction` and `defineAuditPurpose` beside the existing ones in `engagement/public/index.ts`). Both have `actorKind` `system` and ids only.
- Error mapping, through a `validateAnswers` dependency the test can replace: `invalid_answers` → 400 `{ error: "invalid", fields }`; `unavailable` → 503; anything else → 500 with the fixed body `{ error: "server_error" }`. Every answer carries `publicCors` for an allowed origin.

**Tests (first).** `events-public-routes.integration.test.ts`, with a real Postgres, a fake Turnstile, an injected clock, the tracer and two organisations with two communities each:

- the same 200, compared byte for byte, for a new RSVP, a repeat, a no-link visitor and a child;
- the same 409 for all four on a full event (`rsvpLimit` 1);
- a repeat writes nothing: the row counts of `event_rsvps`, `form_submissions`, `person_activity` and `audit_events` are unchanged;
- the child branch: one sealed child's submission, and no contact, RSVP, activity line or person in the audit row;
- the no-link causes: a hidden contact, a phone on another adult, a one-word name, no `people.directory`; each leaves an adult enquiry and an `rsvp_unlinked` audit row with no person;
- the created contact has source `event_rsvp`;
- the RSVP row's source and null actor;
- the event unpublished through `afterTarget` → 404, nothing written;
- two first RSVPs: the second hits the conflict path through `ensureSystemFormIn`'s hook, and both succeed with one system form;
- the ceiling, with `dailyCeiling` 2: the third caller gets 503 whatever their contact, and the tracer shows no contact lookup;
- an injected refusing validator → 400; an injected throwing dependency → 500 with the fixed body;
- the sentinel sweep;
- the forms route tests are rerun unchanged after the extraction.

Pins 4, 7, 10, 13, 14, 16 to 22, 30, 35, 36 (public half), 38, 40, 46.

## Task 7: admin

**Behaviour.**

- `activityLabels` (`all-contacts.tsx`) gains "RSVP added: <title>" and "RSVP removed: <title>".
- `event-rsvps.tsx` shows a "Website" tag (a `StatusBadge`, neutral tone) on `source = 'public'` rows.
- `forms-api.ts` `listForms` accepts `includeSystem`, and the Enquiries form filter passes it, so "Event RSVP" is listed.
- No other screen changes.

**Tests (first).** Component tests for the three changes; axe on the RSVP list with a public row.

## Task 8: browser check (orchestrator)

The orchestrator first asks Adnan to open Brave (his 2026-12-15 rule). Then, on `pnpm dev:local` with Playwriter, at 1280 and 375, light and dark:

- staff add and delete an RSVP, and both lines show in the contact's Activity Logs;
- a public RSVP is posted to the local route with the fake verifier, and its "Website" tag shows;
- the "Event RSVP" enquiry opens in Enquiries and is listed in its filter;
- the Forms builder does not show the system form.

Synthetic data only. A fix found here is its own commit.

## Task 9: docs and roadmap (last commit)

- `architecture.md`: the public submit prose (near line 506) gains the RSVP route and one line on the system form.
- `docs/roadmap.md`: "Public event RSVP route" and "Event RSVP contact history" are marked done. Guest RSVPs come out of the row (D4), the paid RSVP row's "waits for A11" is fixed, and the snapshot is updated.
- `docs/work-split.md`: B9's notes are updated, and the stale cross-lane row (B8 paid RSVP waits for A11) is fixed.

## Security-relevant settings: pin and weakening

The implementer supplies each weakening as a patch, with a manifest. The orchestrator runs each once in a scratch tree with `pinrun.mjs`, sees the named test fail, restores the source, and never commits a weakened tree. For predicate pins (4, 5, 41), the weakening removes every scope predicate in that query **and** the matching RLS policy clause, because `communities.id` is globally unique and one predicate alone would leave the test green.

| #   | Setting                                                                         | Test that pins it (task)                                                                                | Source change that must make it fail                                                                |
| --- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1   | `source` and `added_by_user_id` pair CHECK                                      | migration test (T0)                                                                                     | drop the pair CHECK in `0047`                                                                       |
| 2   | `system_key` and `created_by` pair CHECK, and the slug guard                    | migration test (T0)                                                                                     | drop the pair CHECK; separately, remove the `DO` guard                                              |
| 3   | `event_rsvp` accepted by the activity CHECK and its mirror                      | migration test, people `schema.test.ts` (T0)                                                            | leave `event_rsvp` out of the recreated CHECK                                                       |
| 4   | An event of another organisation is never found or written                      | `events.integration.test.ts` (T2), `events-public-routes.integration.test.ts` (T6)                      | drop `org_id` and `community_id` from `readOpenEventIn` and both RLS clauses                        |
| 5   | An event of another community in the same organisation is never found           | `events.integration.test.ts` (T2), uniform test (T5)                                                    | drop `community_id` from `readOpenEventIn` and the policy's community clause                        |
| 6   | Open-event rule: published, publish time, not completed, `require_rsvp`         | `events.integration.test.ts` (T2), uniform test (T5)                                                    | drop the `require_rsvp` predicate; separately, the lifecycle check; separately, `publish_at <= now` |
| 7   | The write re-reads and re-checks the event under the lock                       | route test (T6), using `afterTarget`                                                                    | use the event from the target step instead of re-reading                                            |
| 8   | `module.forms` required                                                         | uniform test (T5)                                                                                       | remove the forms entitlement check in `find`                                                        |
| 9   | Uniform 404: same bytes and headers for every cause                             | uniform test (T5)                                                                                       | answer `require_rsvp` false with a distinct body                                                    |
| 10  | Capacity before the duplicate and the contact decision                          | `events.integration.test.ts` (T2), route test (T6)                                                      | move the capacity check after the duplicate check in `addPublicRsvpIn`                              |
| 11  | Declined takes no seat                                                          | `events.integration.test.ts` (T2)                                                                       | count `declined` towards capacity                                                                   |
| 12  | The RSVP limit on the public path                                               | `events.integration.test.ts` (T2), with `rsvpLimit` 1                                                   | remove the limit check from `addPublicRsvpIn`                                                       |
| 13  | Same 200 for new, repeat, no-link and child                                     | route test (T6)                                                                                         | add `repeat: true` to the repeat's body                                                             |
| 14  | A repeat writes nothing                                                         | route test (T6)                                                                                         | do not roll back the submission savepoint on `repeat`                                               |
| 15  | Staff order unchanged (existing pin 48)                                         | `event-routes.integration.test.ts` (T2)                                                                 | swap the staff order to capacity first                                                              |
| 16  | Under 18 yes: child's submission; no contact, RSVP, activity or person in audit | route test (T6)                                                                                         | ignore `under_18` and take the adult path                                                           |
| 17  | `under_18` is required                                                          | uniform/route test (T5)                                                                                 | default `under_18` to false in the schema                                                           |
| 18  | A hidden contact is not linked                                                  | route test (T6)                                                                                         | in `decide`, link a hidden match                                                                    |
| 19  | A phone matching a different adult means no link                                | route test (T6)                                                                                         | in `decide`, ignore the phone conflict                                                              |
| 20  | One-word name with no match creates no contact                                  | route test (T6)                                                                                         | default the family name to "Unknown" in `resolveContactIn`                                          |
| 21  | No `people.directory` → no contact                                              | route test (T6)                                                                                         | skip the entitlement read                                                                           |
| 22  | A created contact's source is `event_rsvp`                                      | route test (T6)                                                                                         | pass `source: 'form'` from the RSVP route                                                           |
| 23  | Public row: `source = 'public'`, null actor                                     | `events.integration.test.ts` (T2)                                                                       | insert public rows with source `staff`                                                              |
| 24  | The system form is never served publicly, even when active                      | `forms.integration.test.ts` (T4)                                                                        | remove `system_key is null` from `findActiveFormIn`                                                 |
| 25  | All eight staff functions refuse a system form id                               | `forms.integration.test.ts` (T4), one loop                                                              | drop the guard in `setStatus`; separately, in `getForm`                                             |
| 26  | List and counts exclude the system form unless asked                            | `forms.integration.test.ts` (T4)                                                                        | drop the filter in `listForms`                                                                      |
| 27  | No staff slug starts with `system-`, generated or exact                         | `forms.integration.test.ts` (T4)                                                                        | remove the prefix skip from the candidate loop                                                      |
| 28  | First-use conflict path creates one form and one version                        | `forms.integration.test.ts` (T4), route test (T6)                                                       | insert the version without checking the returned row                                                |
| 29  | System submissions are exempt from the per-form cap                             | `forms.integration.test.ts` (T4), `maxPerForm` 1                                                        | ignore `exemptFromCap`                                                                              |
| 30  | The daily ceiling: 503 for every caller, before the contact                     | route test (T6), `dailyCeiling` 2                                                                       | check the ceiling after the contact callback; separately, compare with `>` instead of `>=`          |
| 31  | Limiter scope `engagement.rsvp`, 10 a minute, counted when a community is found | uniform test (T5)                                                                                       | set the limit to 11                                                                                 |
| 32  | Missing key or client IP → 503 before counting                                  | uniform test (T5)                                                                                       | call the limiter before `checkConfig`                                                               |
| 33  | A disallowed `Origin` → 404, nothing written                                    | uniform test (T5)                                                                                       | skip the origin step                                                                                |
| 34  | The preflight answers CORS on the new path only                                 | `gate.test.ts` (T5)                                                                                     | leave the path out of `PUBLIC_SUBMIT_PATHS`                                                         |
| 35  | No sentinel in logs, errors, audit, activity or responses                       | route test (T6)                                                                                         | log the typed name on the no-link path                                                              |
| 36  | Activity lines for staff add and delete and public add, ids only                | `events.integration.test.ts` (T2), `event-routes.integration.test.ts` (T3), route test (T6)             | skip `recordRsvpActivity` in `deleteRsvp`; separately, in the public add                            |
| 37  | The event title is joined live and never stored in `detail`                     | `activity.integration.test.ts` (T1), `people-activity-routes.integration.test.ts` (T3)                  | let `detailFor` keep a `title` key                                                                  |
| 38  | Audit rows: system actor, ids only, no person on `rsvp_unlinked`                | route test (T6)                                                                                         | add the person id to `rsvp_unlinked`                                                                |
| 39  | A conflicting insert is a repeat, with no database text                         | `events.integration.test.ts` (T2), `afterDuplicateCheck` hook                                           | drop `on conflict do nothing` from the public insert                                                |
| 40  | `invalid_answers` → 400                                                         | route test (T6), refusing validator injected                                                            | map it to 500                                                                                       |
| 41  | System forms isolated per organisation and community                            | `isolation.integration.test.ts` (T4)                                                                    | look up the system form by `system_key` alone, with RLS clauses removed                             |
| 42  | Turnstile refused → nothing read or written                                     | uniform test (T5)                                                                                       | call `resolvePublicTarget` before Turnstile                                                         |
| 43  | `module.engagement` required                                                    | uniform test (T5)                                                                                       | pass `module.forms` as the kit's entitlement and drop the engagement check                          |
| 44  | Suspended and billing read-only communities get the uniform 404                 | uniform test (T5)                                                                                       | skip the suspension step in the kit call (separately, the read-only step)                           |
| 45  | The limiter key is the keyed hash, never the address                            | uniform test (T5): the stored `key_hash` differs from an unkeyed hash and never holds the address bytes | hash without the key                                                                                |
| 46  | A 500 or 503 carries only the fixed body                                        | route test (T6), throwing dependency injected                                                           | put the error message in the body                                                                   |

## Reviews

The reviewer agent reviews each task on the diff only. The independent check ran on this plan before approval: one check (Haiku 5.5). The second review runs when the pull request opens. The Review record names every configuration: implementer Claude Sonnet 5.5 (medium effort), reviewer Claude Opus 5.5, independent checks Claude Haiku 5.5. The second review uses a model different from Sonnet and Opus.

## Amendments

**A1 (2026-12-16, orchestrator, under the chunk owner's standing permission): the activity contract keeps refusing guardian kinds.** The spec and Task 1 add `guardian_linked` and `guardian_unlinked` to the list in `packages/contracts/src/people.ts` so that it equals the storage list. Their absence is deliberate: an existing contract test refuses them, as a second barrier behind the route filter that keeps guardian lines off an adult's history. So the contract list gains only `event_rsvp`, the existing refusals stay, and the parity test asserts that the contract list equals the storage list minus exactly those two kinds. New pin 47: the contract refuses a guardian kind (`packages/contracts/src/people.test.ts`, T1); weakening: add `guardian_linked` to the contract list.

**A2 (2026-12-16, orchestrator, from the Task 2 review): three more pins and a check on the contact.** `deleteRsvp` requires `actorUserId`. `addPublicRsvpIn` checks, through the same people port the staff add uses, that the person the callback returns is an adult of this organisation and community, and throws if not. It does not trust its caller. New pins, all in `events.integration.test.ts` (T2):

- 48: `readOpenEventIn` with `forUpdate` locks the event row (a `for update nowait` probe on a second connection gets `55P03`); weakening: ignore `forUpdate`.
- 49: `readEventTitlesIn` is scoped in its own SQL, tested on the connection that bypasses RLS; weakening: drop `org_id`; separately, `community_id`.
- 50: a person of a sibling community or another organisation is refused by `addPublicRsvpIn`, and nothing is written; weakening: skip the check.

**A3 (2026-12-16, orchestrator, from the Task 5 review and the Task 6 brief): the limiter key, one clock per request, the wiring, and the contact hidden mid-request.**

- The limiter hash lower-cases the community id inside `limiterHash` in the shared kit. Hashing it as typed let a caller pass the limit by changing letter case. The merged forms public routes share the helper, so this fixes them too; their answers do not change.
- The target step reads the clock once per request, so the entitlement cache cannot expire between the two module checks.
- On a repeat, the rollback covers the system form as well as the submission. Room is checked for every caller, children's RSVPs included, through an exported `publicRsvpHasRoomIn`. The contact callback answers `none` when the linked person is no longer a visible adult under the share lock.

New pins:

- 51 (T6): a contact hidden before the share lock gives an enquiry with no link, and not a 500; weakening: skip the visible-adult check in the callback.
- 52 (T5): the limit holds across letter cases of the community id, on the RSVP route and the forms submit route; weakening: hash the id as typed.
- 53 (T5): one clock read per target step; weakening: read the clock again for the `module.forms` check.
- 54 (T5): `index.ts` wires the real verifier and the configured secrets into the RSVP route; weakening: an always-passing verifier; separately, constant secrets.
- 55 (T5): the event rule uses `Australia/Sydney`, the limiter window is 60 seconds, and the 429 has the same headers for a known and an unknown event; three weakenings: UTC, a 1 second window, CORS only when the event is open.

**A4 (2026-12-16, orchestrator, from the Task 6 review): an unusable email never links by phone, a key service failure is a 503, and the unpinned guards of the write.** All in T6, in `events-public-routes.integration.test.ts`. Pin 56 (the key session opens before the event lock) was added by the implementer and stands.

- 57: an email the people rules refuse (no email index) gives `none`, even when the phone matches a contact; weakening: drop the check.
- 58: a key service failure at any call of the write gives the fixed 503 and leaves nothing; weakening: let the second failure through.
- 59: the write holds the event row lock (a `for update nowait` probe from a hook gets `55P03`); weakening: `forUpdate: false`.
- 60: the enquiry is exempt from the per-form cap; weakening: do not pass `exemptFromCap`.
- 61: the ceiling counts 24 hours, and no person is looked up before it; weakenings: a 1 hour window; a lookup before the ceiling.
- 62: the enquiry holds the chosen status and both contact indexes, and a created contact holds the phone; weakenings: a fixed status; no phone index; no phone on the contact.
- 63: the sentinel sweep covers every branch, the full event and an unusable name included; weakening: log the name on each of those two.
- 64: a contact created and hidden between the lookup and the create gives an enquiry with no link; weakening: let `duplicate_deleted` through.
- 65: a name of blank-looking characters (the Hangul filler, the Braille blank, the grapheme joiner, variation selectors) creates no contact; weakening: the shorter character list.

**A5 (2026-12-16, orchestrator, from the merge of origin/main): the migration is `0048`.** PR #141 took `0047` (`0047_ops_data_gaps`) first, so ours is regenerated as `0048_public_event_rsvp` (docs/work-split.md: delete, merge, generate again). Read `0047` as `0048` throughout this plan, and `0046` (the journal point the migration test stops at) as `0047`. Nothing else changes.

**A6 (2026-12-16, second review, note 1): the tenant filters on the event read are pinned.** Dropping the `org_id` or `community_id` predicate in `selectEventById` failed no test; only RLS stopped it. New pin 66 (`events.integration.test.ts`, T2): on a connection that bypasses RLS, the lock read and the plain read (through `get`) refuse a sibling-community event, another organisation's event, and the own event under a scope with a wrong organisation or a wrong community. Weakenings 66a to 66d: drop each predicate in each branch.
