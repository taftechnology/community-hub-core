Spec: docs/specs/2026-12-17-admin-dashboard.md

# Plan: Admin Dashboard

Status: approved (2026-12-17, Adnan Bin Hossen)
Branch: feat/2026-12-17-admin-dashboard (from `origin/main` at `57edb572`; the spec is committed as `ae5e9ece`)
Sensitive: yes (donation totals; children's form submissions). The second review starts when the pull request opens.

## Shape

Nine tasks, one commit each, test first. Tasks 1 to 3 are server reads, 4 and 5 let a screen open from the Dashboard, 6 and 7 are the page, 8 is the browser check and 9 is documents. Task 8 commits only if it finds a fix. This plan is committed on its own after approval.

**Migration wave:** none. No table, column, index, Dockerfile, workflow or Terraform change. The one package change is in Task 6: `apps/admin` lists `lucide-react` at `1.58.0`, the version `packages/ui` and `apps/ops` already use, so nothing new is downloaded. If a task seems to need one, stop and report.

**Modules:** server changes are in engagement and giving, plus `apps/api`. No forms or people server code changes.

**Rollback:** revert the pull request. Nothing is stored, so nothing needs cleaning up.

## Working rules for every task

- Test first, then the least code that passes. Every weakening listed for the task is applied once, its test is seen to fail, and the source is restored. A weakened tree is never committed.
- Every test claim names a tee'd log under `.superpowers/sdd/`. A claim without a log is not accepted.
- `pnpm gate` is green at every commit, apart from the known Windows-only failures (drizzle generate ENOENT, image-publish symlink EPERM).
- Rebuild a package before testing one that imports it. `apps/api` tests use the built modules.
- Every time-dependent function takes `now`. Tests use a fixed instant and never compare with the real clock.
- **Filter pins (1, 2, 7, 11, 14)** are written like pin 77 in `events.integration.test.ts` (`plantEvent`, `build(direct)`). Row level security hides a removed filter on the app connection, so a test that reads only through it pins nothing and is rejected. Seed one row for each of the four pairs of organisation and community, planting the two mixed pairs on the `direct` connection. Then read on `direct` with the mixed scopes `{orgId: A, communityId: B}` and `{orgId: B, communityId: A}` and assert exactly the planted row for each.
- Fixtures are synthetic. Every integration test of a new read has two organisations, and two communities inside one organisation, each with rows that would change the answer if they leaked in.
- No title, name, amount or id goes to a log, an address or a page title.
- Only one run at a time uses the Docker test database.
- The commit holds only the files the task names. No report and nothing under `.superpowers/` is staged. Never push.

## Task 1: events recent read and route

Commit: `feat(engagement): recent events and active count for the dashboard`

Files:

- `modules/features/engagement/infrastructure/events.ts`, `events.integration.test.ts`, and the module's `public/index.ts`
- `packages/contracts/src/events.ts` and `events.test.ts`
- `apps/api/src/event-routes.ts` (add `recent` to the `EventPorts` pick) and its tests
- The route lists below

**Route lists.** A new route breaks the gate until every one of these names it:

- `apps/api/src/__snapshots__/production-routes.txt`: reviewed, one added line per route
- `apps/api/src/route-seams.test.ts`: the event list and its count, 13 to 14
- `apps/api/src/index.test.ts`: the total, 268 to 269, and one `read` line in the marking map
- `apps/api/src/second-factor-gate.integration.test.ts`: one `SESSION_ROUTES` entry
- `apps/api/src/support-session-routes.integration.test.ts`: one `bodies` entry
- `apps/api/src/support-actor.ts` (`SUPPORT_SESSION_ROUTES`) and `apps/admin/src/support-session.ts` (`SUPPORT_API_PATHS`)

Steps:

- Repository: `recent(scope)` returns `{ activeCount, startingThisMonth, events }`. It takes no time zone and uses the file's own `DEFAULT_TIME_ZONE` with `todayInZone`.
- Active set: `EVENT_STATUS_CASE_SQL` gives `published` and `end_date >= today`. `startingThisMonth` is the active set with `start_date` from the first of this month to before the first of the next.
- Rows: three from the active set ordered by `start_date`, `start_time` nulls last, `created_at`, `id`. If the active set is empty, three published events with `end_date < today`, ordered by `start_date desc, start_time desc nulls first, created_at desc, id desc`.
- Contract: `eventsRecentBody` is the community slug only, strict. `eventsRecentResponse` is strict. A row has `id`, `title`, `lifecycle`, `startDate`, `startTime`, `locationType`, `address`, `city`, `capacity`, `organiser`, and nothing else. No meeting link, RSVP count or description.
- Route: `POST /v1/engagement/events/recent`, tenant, read, through the existing `handle` with `rsvpAccess` false. The organiser comes from `authorNames`.

## Task 2: bulletins and notices recent reads and routes

Commit: `feat(engagement): recent bulletins and notices for the dashboard`

Files: `modules/features/engagement/infrastructure/bulletins.ts` and `notices.ts` with their integration tests, the module's `public/index.ts`, `packages/contracts/src/bulletins.ts` and `notices.ts` with tests, `apps/api/src/bulletin-routes.ts` and `notice-routes.ts` with tests, and the Task 1 route lists for two routes: the notice list in `route-seams.test.ts` goes from 12 to 13, and the total from 269 to 271.

- Bulletins `recent(scope)`: stored `status = 'published'`, ordered by `created_at desc, id desc`, limit four. The route does not call `housekeeping`. A row has `id`, `title`, `publishDate`, `views`, `author`.
- Notices `recent(scope)`: `NOTICE_STATUS_CASE_SQL` gives `live` with today in Australia/Sydney, ordered by `created_at desc, id desc`, limit three, pinned or not. A row has `id`, `title`, `excerpt` (from `noticeExcerpt`), `createdAt`.
- Routes: `POST /v1/engagement/bulletins/recent` needs `bulletins.manage`. `POST /v1/engagement/notices/recent` needs `notices.manage` or `notices.approve`, with the same check as the notices list.

## Task 3: giving week totals and route

Commit: `feat(giving): this week's and last week's net gifts`

Files: `modules/features/giving/infrastructure/finance.ts`, new `finance.integration.test.ts` beside it (set up as `campaigns.integration.test.ts` does), `packages/contracts/src/giving.ts` and its test, `apps/api/src/giving-donation-routes.ts` (add `week` to the `FinanceRepository` pick) and its tests. Route lists: the snapshot, the total in `index.test.ts` from 271 to 272, and the `SESSION_ROUTES` entry. **Not** the three admin-session lists.

- `week(scope, now)` returns `{ thisWeekCents, lastWeekCents }` from one statement. The sums come back as text, so cast them with `::text` and convert with `Number()`, as `read` does.
- The statement, whose bounds were run on PostgreSQL 17 while planning:

```sql
with b as (
  select
    date_trunc('week', now_at at time zone zone) at time zone zone as this_start,
    (date_trunc('week', now_at at time zone zone) - interval '7 days') at time zone zone as last_start,
    ((now_at at time zone zone) - interval '7 days') at time zone zone as last_end,
    now_at
  from (select ${now}::timestamptz as now_at, ${GIVING_TIME_ZONE}::text as zone) n
)
select
  coalesce(sum(p.amount_cents - p.refunded_cents)
    filter (where p.created_at >= b.this_start and p.created_at < b.now_at), 0)::text as this_week,
  coalesce(sum(p.amount_cents - p.refunded_cents)
    filter (where p.created_at >= b.last_start and p.created_at < b.last_end), 0)::text as last_week
from b
cross join app.donations d
join app.payments p
  on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
  and d.deleted_at is null and p.status = 'paid'
  and p.created_at >= b.last_start and p.created_at < b.now_at
```

- Route: `POST /v1/giving/finance/week`, tenant, read, `giving.view`, through the giving kit. `now` comes from the route dependencies. The response is strict and holds the two integers only.

## Task 4: open from the Dashboard: events, notices, bulletins

Commit: `feat(admin): open an event, notice or bulletin from navigation state`

Files: new `apps/admin/src/open-request.ts` and its test, `events.tsx`, `notices.tsx`, `bulletins.tsx`, their tests, and `test-support/{events,notices,bulletins}-harness.tsx`. Each harness gains `initialState` (the navigation state of the first entry) and `loaded` (passed to `PeopleAccessContext`). The bulletins one also gains `strict`, as the events one has.

- `parseOpenRequest(state)` returns `{ kind: "open", id }` for an object whose `open` is a UUID, `{ kind: "create" }` for an object whose `create` is `true`, and null for anything else, including an object with both.
- `useOpenRequest({ ready, communityKey, act })`:
  - Remembers the `communityKey` from the render that first saw the request. If it has changed by the time `ready` is true, the request is cleared without calling `act`. An empty key (no community chosen yet) does not count as a change.
  - Calls `act` at most once for one `location.key`, held in a ref. Refs survive the second StrictMode run, so a view is never counted twice.
  - Reads `act` through a ref that is updated each render, so `act` is not an effect dependency.
  - Then navigates to the same `pathname`, `search` and `hash` with `{ replace: true, state: null }`, also when the request was refused.
- `ready`: a community is chosen and `usePeopleAccess().loaded` is not false.
- The hook is called before the screen's early returns and after its reset effects. The first line of `act` returns unless the screen's entitlement and permission hold.
- Events and Bulletins: open and create need the screen's one permission. Notices: open needs `notices.manage` or `notices.approve`; create needs `notices.manage`.
- `openView` changes from taking a row to taking an id, and each caller passes `row.id`. Failures keep today's message and the list, with a test for a record that has gone on each screen. Create sets the existing form mode.
- **Bulletins reset.** Its effect sets the list mode on every run, which would undo a create in StrictMode. Hold the last `slug|version|entitled|permitted` in a ref and set the list mode only when that changes. `reload()` still runs each time. Existing bulletins tests stay unchanged and green.

## Task 5: open from the Dashboard: enquiries and contacts

Commit: `feat(admin): open an enquiry or the add contact form from navigation state`

Files: `apps/admin/src/enquiries.tsx`, `all-contacts.tsx`, their tests, and `test-support/enquiries-harness.tsx` (the same two options).

- Enquiries accepts open only and clears its messages and sets `{ kind: "detail", id, print: false }`. Create is ignored and cleared.
- All Contacts accepts create only and calls the function its Add contact button calls, when the person has `people.directory`, `people.view` and `people.manage` and writes are not hidden. It waits until billing has answered, because `hideWrites` is true while billing loads. Open is ignored and cleared. The existing `?person=` link is unchanged.

## Task 6: Dashboard page: frame, stat cards and Quick Actions

Commit: `feat(admin): dashboard stat cards and quick actions`

Files: new `apps/admin/src/dashboard.tsx`, `dashboard-api.ts`, `dashboard-actions.ts` and tests, `shell.tsx`, `shell.test.tsx`, `apps/admin/package.json`, `pnpm-lock.yaml`.

- `DashboardPage` moves out of `shell.tsx`. The title, the one `h1` and the page title stay as they are today. Under the title, in every state, is the line "Welcome back. Here's what's happening at Community Hub." Refresh fetches the visible cards again and does not reload the document.
- Nothing is requested until a community is chosen and its permissions have loaded. A hidden card is never requested.
- Each read has its own state (loading, error, ready) and its own generation counter. An answer for an older community or an older Refresh is dropped whole.
- Responses are checked against their shape before use. A wrong shape is an error card, never a crash.
- Active events uses `StatCard` with the hint "N start this month". Donations this week shows `Math.round(cents / 100)` as `$1,234` in `en-AU`. The hint is left out when last week is zero or less. Otherwise the percentage is `Math.round(Math.abs(this - last) / last * 100)`: "12% more than this time last week", "12% less than this time last week", or "Same as this time last week" when it rounds to 0.
- `quickActions(access, billing)` is a pure function returning the six actions in canvas order, under the spec's conditions. Each shows an icon from `lucide-react`, a label and a description:
  1. View all enquiries. "Manage all enquiries". `MessageSquare`. To `/enquiries`.
  2. Create event. "Schedule new event". `Calendar`. To `/engagement/events`, create.
  3. Post notice. "Update notice board". `Bell`. To `/engagement/notices`, create.
  4. Add bulletin. "Create new bulletin". `FileText`. To `/engagement/bulletins`, create.
  5. Add contact. "Register new contact". `UserPlus`. To `/contacts`, create.
  6. `Update ${terminology("engagement.service_times").plural}`. "Set service times". `Clock`. To `/engagement/service-times`.
- Icon tiles use the existing `TONE_CLASSES` tones, one per action, and are hidden from screen readers. No raw colour.
- The Dashboard now asks for data on load, so other tests change. Replace the Refresh test in `shell.test.tsx` and repair what breaks in `support-session.test.tsx` and `community.test.tsx`. Run the admin and `tooling/proof` suites. Name each changed test in the report. None may be weakened.
- The four create actions are hidden when billing is loading, `none` or `read_only`, or the community is suspended. When billing is unavailable they show.
- With no card and no action the page says: "There is nothing to show here yet. Ask your administrator if you need access to more."

## Task 7: Dashboard page: the four panels

Commit: `feat(admin): dashboard panels for events, enquiries, bulletins and notices`

Files: `apps/admin/src/dashboard.tsx`, `dashboard-api.ts`, new `dashboard-panels.tsx`, and tests.

- Each panel uses `Panel` with a heading, a "View all" link, rows that navigate with `{ open: id }`, an empty sentence, and an error with Try again. Recent Events shares the Active events read, so one Try again serves both.
- Links are real links, so the keyboard works. Opening one in a new tab shows the plain list, because navigation state does not travel to a new tab. "View all" links have distinct accessible names, for example "View all events".
- Formats: event dates and times use `formatEventDate` and `formatEventTime`, and bulletin dates use `formatNoticeDate`. Enquiry times and notice ages use a new `ageLabel(iso, now)`: "Just now" under a minute, then "N minutes ago", "N hours ago", "N days ago" up to 7 days, then `formatNoticeInstant`. One of each reads "1 minute ago". `now` is a prop in tests.
- Lifecycle badges read "Upcoming", "On now" and "Completed", with the tones `eventBadge` uses.
- A child's enquiry row shows "Child's submission" and the time only, whatever the response holds. It still opens its detail.
- Place: the address if there is one, else "Online" for an online or mixed event, else "To be confirmed". A zero view count and an empty capacity are left out.
- Long titles and excerpts wrap or clip inside the card at 375 pixels.
- axe runs on the full page, the empty page and the error state.

## Task 8: browser check (orchestrator)

Run on the local stack in Brave through Playwriter with synthetic data: 1280 and 375 pixels, light and dark, keyboard only once. Walk every card, every action, Back and reload after opening a record, a community switch, a person with one permission only, an admin session, a suspended community, and one failing route. A fix is its own commit with a test.

The browser check found finding B1: the Dashboard's links showed no focus ring, and it was fixed in its own commit, `905fbb55`, which adds pin 36.

| Pin | Setting                                           | Test                         | Change that must make it fail                        |
| --- | ------------------------------------------------- | ---------------------------- | ---------------------------------------------------- |
| 36  | Every Dashboard link carries the app's focus ring | T8 fix, `dashboard.test.tsx` | Remove the ring from quick actions, View all or rows |

## Task 9: documents

Commit: `docs(roadmap): mark the dashboard done`

Files: `docs/roadmap.md`, `docs/work-split.md`, `architecture.md`, `AGENTS.md` (the list of done chunks).

- Roadmap: the Dashboard row is done and rewritten to what was built, with the volunteer, message, article, gallery and team parts left to their own rows. Snapshot updated. Day-one list updated.
- Work split: B9b done and sensitive. B1 and B2 marked done as well, since both have merged.
- `architecture.md`: the §12.2.1 sentence on reporting rollups allows an indexed read of at most two weeks for the Dashboard, and the line that maps Dashboard to `reporting` names the modules that serve it.

## Security settings, their tests and the change that must break them

| Pin | Setting                                                  | Test                                                                                                                                                                                                                                                                                                                                                       | Change that must make it fail                         |
| --- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 1   | Events read stays in its organisation                    | T1 repository, mixed-pair rows on `direct`, as events pin 77                                                                                                                                                                                                                                                                                               | Remove the `org_id` filter                            |
| 2   | Events read stays in its community                       | T1 repository, mixed-pair rows on `direct`, as events pin 77                                                                                                                                                                                                                                                                                               | Remove the `community_id` filter                      |
| 3   | Events route needs `events.manage`                       | T1 route, a person holding every other engagement permission                                                                                                                                                                                                                                                                                               | Check `bulletins.manage` instead                      |
| 4   | Events route needs the entitlement first                 | T1 route, unentitled and unpermitted: refused as unentitled, no denial row                                                                                                                                                                                                                                                                                 | Skip the entitlement guard                            |
| 5   | Only published, due events count                         | T1 repository, draft and scheduled rows                                                                                                                                                                                                                                                                                                                    | Drop the status condition                             |
| 6   | Count, month and order are Sydney's                      | T1 repository, `now` = 2026-12-31T13:30Z (00:30 on 1 January in Sydney). An event ending 31 December is not active; one starting 2 January counts as this month                                                                                                                                                                                            | Use UTC for today                                     |
| 7   | Bulletins read stays in its organisation and community   | T2 repository, mixed-pair rows on `direct`, as events pin 77                                                                                                                                                                                                                                                                                               | Remove each filter in turn                            |
| 8   | Bulletins route needs `bulletins.manage`                 | T2 route                                                                                                                                                                                                                                                                                                                                                   | Check `notices.manage` instead                        |
| 9   | Only stored published bulletins show                     | T2 repository, a due scheduled row                                                                                                                                                                                                                                                                                                                         | Include `scheduled`                                   |
| 10  | The bulletins read writes nothing                        | T2 route, spies on promote, drain and sweep                                                                                                                                                                                                                                                                                                                | Call `housekeeping`                                   |
| 11  | Notices read stays in its organisation and community     | T2 repository, mixed-pair rows on `direct`, as events pin 77                                                                                                                                                                                                                                                                                               | Remove each filter in turn                            |
| 12  | Notices route accepts either permission and nothing else | T2 route, three people                                                                                                                                                                                                                                                                                                                                     | Require both; then accept `bulletins.manage`          |
| 13  | Only live notices show                                   | T2 repository, pending, rejected, expired, inactive and future rows                                                                                                                                                                                                                                                                                        | Drop the status condition                             |
| 14  | Giving read stays in its organisation and community      | T3 repository, mixed-pair rows on `direct`, as events pin 77, with the payment and its donation under the same pair                                                                                                                                                                                                                                        | Remove each filter in turn                            |
| 15  | Giving route needs `giving.view`                         | T3 route, a holder of `giving.manage` only                                                                                                                                                                                                                                                                                                                 | Check `giving.manage` instead                         |
| 16  | Giving route refuses an admin session                    | T3 route: a support token is refused with 401; the two lists do not name the route                                                                                                                                                                                                                                                                         | Add the route to the admin-session list               |
| 17  | The giving answer holds two totals only                  | T3 contract and route, exact keys                                                                                                                                                                                                                                                                                                                          | Add a donor field to the response                     |
| 18  | Deleted, unpaid and refunded gifts                       | T3 repository, one row of each                                                                                                                                                                                                                                                                                                                             | Drop each condition in turn; sum `amount_cents` only  |
| 19  | Week bounds                                              | T3 repository, `now` = Wed 9 Dec 2026 10:00 Sydney. This week: Mon 7 Dec 00:00:00, Wed 9 Dec 09:59:59. Last week: Mon 30 Nov 00:00:00, Wed 2 Dec 09:59:59. Neither: Sun 6 Dec 23:59:59, Wed 2 Dec 10:00:00, Wed 9 Dec 10:00:00                                                                                                                             | Use `<=` for the end; use UTC for the week            |
| 20  | Daylight saving                                          | T3 repository. `now` 2026-04-08T00:00Z: a gift at 2026-03-31T23:30Z is in neither week. `now` 2026-10-06T23:00Z: a gift at 2026-09-29T23:30Z is last week. `now` 2026-10-10T15:30Z (Sunday 02:30): a gift at 2026-10-03T16:00Z is last week. `now` 2026-04-11T16:30Z (Sunday 02:30): last week ends at 2026-04-04T16:30Z. The first three catch the change | Subtract 168 hours from `now` instead of 7 local days |
| 21  | Organiser and author follow the list's name rule         | T1 and T2 route, a user linked to a minor shows "Unknown"                                                                                                                                                                                                                                                                                                  | Return the linked name for a minor                    |
| 22  | Navigation state is checked                              | T4, a non-UUID id, both keys, a string                                                                                                                                                                                                                                                                                                                     | Accept any string as an id                            |
| 23  | State acts once                                          | T4 and T5: after acting, the state is null and the last action is REPLACE; one view request under StrictMode; a community switched before permissions load gives no request and null state                                                                                                                                                                 | Do not clear the state; then ignore the community key |
| 24  | State obeys the screen's own access                      | T4 and T5, a person without the permission: no request                                                                                                                                                                                                                                                                                                     | Skip the check in `act`                               |
| 25  | Add contact obeys the hide rule                          | T5, read-only billing                                                                                                                                                                                                                                                                                                                                      | Ignore `hideWrites`                                   |
| 26  | A hidden card sends no request                           | T6 and T7, one test per card                                                                                                                                                                                                                                                                                                                               | Request before checking access                        |
| 27  | Nothing is requested before permissions load             | T6, switch community with an old answer in hand                                                                                                                                                                                                                                                                                                            | Ignore `loaded`                                       |
| 28  | Late answers are dropped                                 | T6, community switched while a request is open                                                                                                                                                                                                                                                                                                             | Remove the generation check                           |
| 29  | An admin session never asks for enquiries or donations   | T6 and T7 with `beginSupportSession` and every permission and entitlement true in the answer: no New Enquiries or Donations heading, no "Could not load" text, no Add contact, and no call to either path. The page check matters because `api.ts` refuses the call before `fetch`                                                                         | Show the card in an admin session                     |
| 30  | Create actions hide when writes are refused              | T6, loading, `none`, `read_only`, suspended, unavailable                                                                                                                                                                                                                                                                                                   | Drop each condition in turn                           |
| 31  | A child's row shows words and time only                  | T7, a minor row whose form title, reference and preview hold sentinels: none is in `container.innerHTML`                                                                                                                                                                                                                                                   | Render the form title                                 |
| 32  | No personal data in the address, title, state or console | T7, sentinel sweep of address, title, console and navigation state, with a stub target route that does not clear the state                                                                                                                                                                                                                                 | Put the title in the navigation state                 |

## Spec clarifications

- `lucide-react` is already in the repository, so listing it for `apps/admin` adds no new dependency in the sense of the spec's Out-of-band section.
- Enquiries and donations are also hidden in an admin session by the page itself, not only by the missing permission.
- On the Sunday after clocks go forward, 02:30 one week earlier was skipped and reads as 03:30. After clocks go back, it reads as the second 02:30.
- Task 9 also marks B1 and B2 done in the work split and updates the done list in `AGENTS.md`, because both are out of date and each chunk keeps them current.

- A card never opens a contact; All Contacts takes the create request only.
- A mixed event with no address shows "Online".
- The second review and the task reviews apply every weakening in the table for themselves, rather than trusting the implementer's report.

## Amendment A1 (2026-12-17): the community's time zone

Main gained A10 Community Info while this chunk was open, and with it a per-community saved time zone. After Task 7 the branch merges `origin/main` (a merge commit), then one commit, `feat(admin): dashboard dates follow the community's time zone`, makes events and notices `recent(scope, timeZone)` and giving `week(scope, now, timeZone)` take the zone as a required argument. The routes pass the community's saved zone, or Australia/Sydney (Giving's zone for the week) when none is saved. An unknown zone name is refused. Contracts and the Donations page do not change.

| #   | Setting                                      | Test                                                                                                                                  | Change that must break it                   |
| --- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 33  | Recent events use the community's zone       | Perth community vs one with no saved zone: an event over in Sydney is still on in Perth, and the month turns by the community's clock | Pass Sydney; pass the zone unguarded        |
| 34  | Recent notices use the community's zone      | A notice that has begun in Sydney but not yet in Perth is live only where no zone is saved                                            | Pass Sydney; pass the zone unguarded        |
| 35  | The donations week uses the community's zone | A gift between Monday 00:00 Sydney and Monday 00:00 Perth is this week only where no zone is saved                                    | Pass Giving's zone; pass the zone unguarded |

Models: Haiku implements, Opus reviews each task, Sonnet runs the independent checks and the second review.

## Second review (2026-12-17)

| Pin | Setting                                                                                    | Test                                                      | Change that must break it                                                                          |
| --- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 37  | Each Quick Action needs its own permission, and each key of Add contact is needed          | `dashboard-actions.test.ts`                               | Swap the events and notices keys; check `bulletins.manage` for service times; drop `people.manage` |
| 38  | The admin-session lists hold the three dashboard reads and nothing for enquiries or giving | `support-session.test.tsx`, `support-actor.test.ts`       | Add giving week to the admin list; add enquiries recent to the API list                            |
| 39  | Recent events and notices refuse an unknown zone                                           | events and notices integration tests                      | Delete the zone check in either repository                                                         |
| 40  | An event starting on the first of next month does not start this month                     | events integration test, on the 11 June 2026 Sydney clock | Use `<=` for the month's end                                                                       |

Finding 6 stays as the Spec clarifications above already decide: a mixed event with no address shows "Online".
