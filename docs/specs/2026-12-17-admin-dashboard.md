# Spec: Admin Dashboard

Slug: admin-dashboard
Status: approved (2026-12-17, Adnan Bin Hossen)
Architecture refs: §7.3, §11.4, §12.1, §12.2.1, §12.3, §19.3; D16, D17; ADR 0017, ADR 0034, ADR 0035
Design: Admin screens canvas, Dashboard board; Admin UI handoff; Design system
Laravel inventory: `DashboardController` and `Dashboard.jsx` at `d4ddcf41`

Row: Dashboard (lane B, B9b)
Sensitive: yes (donation totals; children's form submissions). Full spec and full plan; second review when the PR opens.

## Decisions

**Decided by Abdus (project owner), 2026-12-17:**

- **Q1. Stat figures.** Active events counts only events that are upcoming or on now, with the caption "N start this month". Donations are compared with the same point last week. Laravel's own calculations, which it never showed, are not copied: they count past events when none is upcoming, and compare a part week with a whole one.
- **Q2. Reading donations.** The Dashboard may add up `payments` directly, joined to `donations` to leave out deleted gifts, limited to this week and last week and using the existing `payments_list_idx`. The sentence in architecture §12.2.1 that says dashboards never scan `donations` is amended in this PR. Rollups are built when volume needs them.
- **Time zone.** "This week", "this month", "upcoming" and "live" use the community's saved time zone (A10, merged during this chunk). A community that has not saved one uses Australia/Sydney.

**Decided by Adnan (chunk owner), 2026-12-17:**

- **Q3.** There is no single dashboard route. Each module has its own small read and keeps its own permission check, so one failure cannot blank the page.
- **Q4.** A card opens its record through router navigation state, so no new page addresses are added.
- **Q5.** Every date rule on the Dashboard uses the community's saved time zone, or Australia/Sydney when none is saved, including "upcoming" and "live". The Donations page still filters by Australia/Sydney, so for a community saved in another zone its week can differ from the card's by a few hours; that is listed as a follow-up.
- **Q6.** A child's row in New Enquiries shows only the words "Child's submission" and when it arrived. It shows no form title, reference or answer. This is the stricter reading of ADR 0035 point 4 and matches the approved Forms spec.

## Problem

Staff sign in to an empty page with a Refresh button. They cannot see what is coming up, what has just arrived, or get quickly to a common task.

## Scope

In:

- Two stat cards: Active events, and Donations this week.
- Quick Actions for the screens that exist today.
- Four panels: Recent Events, New Enquiries, Recent Bulletins, Recent Notices.
- Opening a record, or a create form, straight from the Dashboard.

Out:

- Volunteer and message stat cards. They arrive with B10 and A3.
- Quick actions for article, message, gallery and team. They arrive with C3 and A3.
- The canvas header's search box, charts, live polling, and any stored rollup.
- Community time zone (A10).
- Any change to forms code on the server.

## Behaviour

**Page top.** Laravel's line is kept: "Welcome back. Here's what's happening at Community Hub." Refresh fetches the cards again and no longer reloads the page.

**Who sees what.** The page waits until the permissions for the community in view have loaded, and shows a loading state until then. A card shows only when the community has the module and the person holds the permission. Nothing is requested for a hidden card.

- Active events and Recent Events: `module.engagement` and `events.manage`
- Recent Bulletins: `module.engagement` and `bulletins.manage`
- Recent Notices: `module.engagement`, and `notices.manage` or `notices.approve`
- New Enquiries: `module.forms` and `enquiries.view`
- Donations this week: `module.giving` and `giving.view`
- If no card and no quick action is available, the page says so in one sentence and shows no empty boxes.

**Active events**

- Counts events that are published, whose publish time has been reached, and whose end date is today or later. "On now" goes by date, not time of day.
- Caption: "N start this month" ("1 starts this month" for one), counting only events already in that total whose start date falls in the current month. It can never be larger than the total.

**Donations this week**

- Adds up paid gifts less refunds, leaving out deleted gifts. Gifts to a deleted campaign still count, as on Finance.
- A gift belongs to the week of `payments.created_at`, the date the Donations list already filters by. That is when checkout started, so a gift started on Sunday night and paid on Monday counts in the earlier week.
- A refund reduces the week of the gift, not the week of the refund, because only a running refunded total is stored.
- The week starts on Monday at 00:00 in Sydney and runs to now. The comparison runs from the previous Monday 00:00 to the same weekday and clock time one week earlier, in Sydney time, also across a daylight-saving change. When that clock time was skipped or happened twice, the database's own time-zone conversion decides, and a test records the result for the Sunday at 02:30 one week after each change.
- Shown to the nearest dollar. The percentage is rounded to a whole number: "12% more than this time last week", "12% less than this time last week", or "Same as this time last week". It is left out when last week's figure is zero or less.

**Quick Actions, in canvas order, each with the canvas's one-line description**

- View all enquiries: `module.forms` and `enquiries.view`
- Create event: `module.engagement` and `events.manage`
- Post notice: `module.engagement` and `notices.manage`
- Add bulletin: `module.engagement` and `bulletins.manage`
- Add contact (Laravel: "Add Member"; core's own button says "Add contact"): `people.directory`, `people.view` and `people.manage`
- Update Mass Timings: `module.engagement` and `service_times.manage`, using the faith pack's label
- The four create actions (event, notice, bulletin, contact) are hidden while billing status is loading, while it is `none` or `read_only`, and while the community is suspended. The other two stay.
- In an admin session billing status is not available, so the event, notice and bulletin actions show unless the community is suspended. A save refused for billing is refused as it is today.

**Panels.** Each has a "View all" link, and each row opens its record.

- Recent Events: the next three events from the Active events set, soonest first by start date, start time, creation time, then id. If there are none, the three latest published past events, in the reverse of that order, as in Laravel. Shows date, title, "Upcoming", "On now" or "Completed", time, place, capacity and organiser. Place is the address, or "Online" for an online event, or "To be confirmed".
- New Enquiries: the three newest, with form title, time, and the first two non-restricted answers. A child's row follows Q6 and opens the existing detail page with its existing rules.
- Recent Bulletins: the four newest published, by `created_at` as in Laravel, with title, author, publish date and views. The view count is left out when it is zero, as in Laravel. Only bulletins stored as published count. A scheduled one whose time has come appears once the Bulletins screen or the public read has published it, because until then it is not public. The Dashboard read never publishes anything.
- Recent Notices: the three newest by `created_at` whose status is `live` in core's own rule. Pinned notices get no priority here. Shows title, age from `created_at`, and the existing `noticeExcerpt` text.

**Opening from a card or action**

- The Dashboard navigates with `{ open: "<uuid>" }` or `{ create: true }` as navigation state. Anything else, including an id that is not a UUID, is ignored.
- The target screen reads it once, after a community is chosen, its permissions have loaded, and the screen's own mount and community-change resets have run, so those cannot overwrite it. It acts only if its own conditions hold. Either way it clears the state with a replace navigation, so reload, Back and Forward never reopen it.
- A community switch drops it.
- The screen fetches the record through its normal open route, so access checks, audit rows and view counts are unchanged. Opening counts a view where it does today.
- A record that has gone shows the screen's existing message and its list.

**States**

- Each route's cards load, fail and retry on their own. Active events and Recent Events share one route, so those two do so together.
- A failed card says "Could not load" with a Try again button.
- Empty panels use plain wording, for example "No upcoming events".
- Switching community drops the old community's answers, including late ones, before anything new is shown.
- An admin session sees the events, bulletins and notices cards and the engagement quick actions. It never sees enquiries, donations or Add contact.
- Works at 1280 and 375 pixels wide, in light and dark, to WCAG 2.2 AA.

## Data

No new table, column, index or migration. No new personal data is stored. Recent Bulletins and Recent Notices have no index on `created_at`. That is accepted: a parish has hundreds of each at most.

## Contracts

Four new tenant read routes. All are `POST` with only the community slug in the body, with Zod schemas in `packages/contracts`:

- `/v1/engagement/events/recent`: active count, starting-this-month count, and up to three events
- `/v1/engagement/bulletins/recent`: up to four bulletins
- `/v1/engagement/notices/recent`: up to three notices
- `/v1/giving/finance/week`: this week's net cents, and last week's net cents to the same point

`/v1/enquiries/recent` already exists and is used unchanged. The existing list routes are not reused: events sort latest first, notices put pinned ones first, and bulletins return every row.

Organiser and author names come from the existing `authorNames` lookup in the API, with the same rule as the list routes. The route list snapshot, route seam tests and OpenAPI output (where generated) are updated with the routes.

## Rules touched

- Entitlement is checked before permission, as on the existing routes. No new permission or entitlement key.
- The three engagement routes join the admin-session list (ADR 0034) on both the API and admin sides, because the matching list routes are already on it and they return less. The giving route does not.
- The giving route returns two totals only, never a donor, gift or campaign. Its query joins `donations` to leave out deleted gifts, and reads at most two weeks.
- No personal data in addresses, logs or navigation state.
- All new reads are pure reads and write nothing, apart from the existing permission-denied audit row.

## Risks

- **Another organisation's data.** Each new read has a two-organisation test and a two-community test.
- **A child's details on the home page.** The existing read never opens a child's submission. A test with a minor fixture checks the rendered row shows only what Q6 allows. The unchanged route still sends that row's form title and reference to a person who holds `enquiries.view`, who can already see them in the inbox; the Dashboard does not show them.
- **Permission mix-ups.** Each route has a test that fails if its permission or entitlement check is swapped or removed.
- **Donation totals reaching an operator.** A test proves an admin session is refused.
- **More decryption.** Each load or Refresh by an enquiries holder opens up to three adult submissions under one key, with no audit row, as that route does today. Nothing is cached in the browser.
- **Wrong week or month.** Tests use a fixed clock and cover Monday midnight, the first of the month and both daylight-saving changes.

This chunk touches money and children's submissions, so the short form does not apply. It gets a full plan and a second review. Server changes are in two modules, engagement and giving.

## Laravel parity

- Welcome line: **kept**.
- Quick Actions with descriptions: **kept** for the six screens that exist; the other four arrive with their modules.
- Recent Events, Bulletins, Notices and New Enquires: **kept**, with the same counts, row links, empty states and "View All" links. Events on now are included as well. The larger first event card becomes an equal row, as the canvas shows.
- Enquiry previews: **changed**. Restricted answers and children's answers never show (already decided, ADR 0035).
- Stat figures: calculated in Laravel but never shown; **changed**, project owner decision Q1.
- Volunteer and message figures: **deferred** to B10 and A3.
- Permissions: **changed** from one Engagement permission to core's separate ones.

## Out-of-band

- No new AWS resource, vendor, dependency or cost. No legal sign-off.
- Staging check: the next milestone proof, named in the PR body.
- `architecture.md` §12.2.1: one sentence amended, as decided in Q2. The line that maps the Dashboard to a `reporting` module, which does not exist, is corrected in the same commit.
- `docs/work-split.md` row B9b says "not sensitive"; this PR corrects it and marks the row. The roadmap row is rewritten to match what was built.

## Likely tasks (the plan decides)

1. Events recent read and route, with its admin-session entry.
2. Bulletins and notices recent reads and routes, with their admin-session entries.
3. Giving week totals and route.
4. Opening from navigation state: events, notices and bulletins.
5. Opening from navigation state: enquiries and contacts.
6. Dashboard page: loading, stat cards and Quick Actions.
7. Dashboard page: the four panels, retry and community switch.
8. Roadmap, work split and architecture updates.

The browser check runs after task 7, before the PR opens.

Models: Haiku implements, Opus reviews each task, Sonnet runs the independent checks and the second review.
