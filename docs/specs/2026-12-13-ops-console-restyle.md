# Spec: Ops console restyle

Slug: ops-console-restyle
Status: approved (2026-12-13, Abdus Salam)
Architecture refs: §1 rules 4, 5 and 8, D16, ADR 0032 (support requests), ADR 0030 (plan prices). Changes only the layout set by `docs/specs/2026-10-26-ops-console-ui.md`. It does not supersede that spec, because no behaviour it set changes.

## Problem

The ops console works but looks like a set of bare forms. Its header holds a single row of nine links that wraps on a laptop screen. Tables are hand-written and do not switch to a list on a phone. The project owner approved designs for all ten ops screens on the design canvas ("Community Hub Admin Screens", Ops console page, 2026-12-13). Operators cannot get the same layout as the community admin: a sidebar, panels and cards.

## Scope

In:

- The shell: the sidebar from `packages/ui` (`AppSidebar`), labelled "Operations", with three groups: Communities (Directory, Community types, Plans and prices), Support (Support requests, Second-factor reset, Issue set-up code) and Access (Operators, Audit). It keeps today's role rules for each item. A header bar shows the operator's roles, taken from `GET /v1/ops/me` and named as in `OPERATORS_ROLE_NAMES`, and **Sign out**. Below 1024px a menu button opens the sidebar in a `Drawer`.
- All ten screens, rebuilt on `packages/ui` parts (`Panel`, `DescriptionList`, `DataTable`, `StatCard`, `EmptyState`, `Alert`, `Dialog`, `ConfirmDialog`, and the new `Tabs`). Each keeps the same behaviour, the same routes, the same API calls and the same wording:
  - Directory, Organisation (with its billing section), Community types, Plans and prices (with GST settings), Support requests, Support request, Second-factor reset, Issue set-up code, Operators and Audit.
- Short IDs: one `shortId()` helper shows **12** characters instead of 8 everywhere an ID is cut. This lowers the chance that two records show the same short ID (roadmap note from the A16 local walk). The full ID stays in the `title`, and in the copy button where the screen has one (Operators).
- **Before you start** panels on Second-factor reset and Issue set-up code. They repeat the steps in "Check who is asking" in `docs/runbooks/ops-second-factor-reset.md`, in short form, and add no new rule.
- The organisation's ID shown, with a copy button, on the Organisation screen. The API already returns it.
- Directory: three stat cards counted from the list the screen already loads (organisations, communities, suspended communities), and search by organisation name or slug, kept in the browser. Today's table keeps its content: one row per community grouped under its organisation, the same columns, and the type and status filters. It moves into a card with the filters in the card header.
- Support requests: status **Tabs** instead of the status `Select`, with the same four values. There are no counts on the tabs. `packages/ui` has no tabs component, so this chunk adds `Tabs`, built on `@base-ui/react/tabs`, which is already installed.
- Support request: two columns, with the thread on the left and the existing details in a side panel titled **Request**, as on the canvas.

- Design fidelity, added after the chunk owner compared the build with the canvas (2026-12-13). The console matches the canvas layout, not only its structure:
  - **Sidebar:** an icon on every item, sentence-case group headings, and a site title that wraps to two lines.
  - **Top bar:** the screen title as the `h1` on the left, the roles as an info badge with a shield icon, and Sign out with its icon.
  - **Content:** full width with the canvas spacing.
  - **Font:** Source Sans 3, served from the console's own origin (CSP `font-src 'self'` already allows it).
  - **Cards and controls:** counts and actions in the card headers, search fields with an icon, and the canvas icons on buttons and status badges.
  - Wording, behaviour and data stay as the console has them. Where the canvas shows data the console does not load, that item stays in row A18.

Out (each needs data the API does not return; each becomes its own row in `docs/work-split.md`):

- Directory billing status, plan, created date, the read-only count and a billing filter.
- The organisation's created date and current billing period.
- **Recent operator actions** on the Organisation screen. Audit cannot filter by organisation.
- Counts on the support status tabs.
- The **Activity** list on a support request.
- Operator role status **Revoked**, **Change roles** and **Send a new enrolment link**.
- The audit **Action** filter.
- Directory pages and one row per organisation, as drawn on the canvas. Today's directory shows every loaded organisation with its communities, and that stays.
- Any change to `apps/api`, `packages/contracts`, the database, infra or the CSP.

## Behaviour

- Every route, permission check, API call, dialog, passkey step, error message and success message stays as it is today. The wording quoted in `messages.ts` does not change.
- **Headings and focus:** each screen keeps exactly one `h1`, its page title, at the top of the main area, so `focus.ts` still moves focus to it after navigation. The sidebar and header have no `h1`. `TopBar` is not used, because it renders its own `h1`.
- **Sidebar items:**
  - Shown by the same role rules as today's nav.
  - Directory and Community types are shown to every signed-in operator.
  - Support requests is shown when `GET /v1/ops/me` says `supportRequests: true` and the operator holds `ops.support.view` through `platform_admin` or `platform_support`. This is today's check in `shell.tsx`, unchanged.
  - Operators is shown to `platform_admin` and `platform_security`.
  - Plans and prices is shown to `platform_admin` and `platform_support`.
  - Audit is shown to all three roles.
  - Second-factor reset and Issue set-up code are shown to `platform_security` only.
  - The group headings always show in the ops sidebar, through a new opt-in `AppSidebar` prop. The admin sidebar keeps its rule of showing headings only from 8 items. A heading shows only when at least one item under it shows.
  - The active item has `aria-current="page"`.
- **Shell states:** signed out, loading ("Checking your session…") and error ("Something went wrong. Try again.") render with no sidebar, as today. The sidebar appears only once the session is loaded, as the nav does today.
- **Narrow screens:**
  - Below 1024px the sidebar is hidden and a **Menu** button opens it in a `Drawer`.
  - Choosing an item closes the drawer.
  - Below 640px `DataTable` switches to its labelled list, as it does today in the admin app.
- **Directory:**
  - The stat cards count organisations, communities and suspended communities in the loaded list. When the server says the list was cut at 500 (`truncated`), each card adds "of the first 500" and the existing truncation notice stays.
  - Search matches the organisation name or slug, ignoring case, in the browser. It works together with the type and status filters.
  - The empty states keep today's wording.
- **Support request:** the side panel shows the same seven fields as today's Details. No activity list.
- **Issue set-up code:** the code panel sits above the form and takes focus, as today. "Done, hide the code" still removes it, and leaving the page still removes it.
- **Operators:** revoke and recovery keep their inline forms and wording.
- **New wording:** every new user-visible string ("of the first 500", "Menu", "Before you start", the checklist steps, "Search") goes in `messages.ts`.
- **Accessibility:** WCAG 2.2 AA, as for the admin (D16). Axe runs on each restyled screen, on the shell with the drawer open, and on `Tabs`.
- **Dark mode:** the console keeps the token colours, so light and dark both work. The console has no theme switch today and gets none.

## Data

None. No new table, column, API field or stored value.

## Rules touched

- **Roles:** the sidebar applies the existing role rules for each item. Server-side checks are unchanged, and a hidden item is still refused by the API.
- **CSP:** `style-src 'self'` stays. Nothing may create a `<style>` element, call `insertRule`, write `adoptedStyleSheets` or call `setAttribute("style", …)`. `no-injected-style.test.tsx` already pins this, and it must cover the new shell states (drawer open).
- **Build:** still exactly three files, under 1 MB, with no `url(` or `data:` in the CSS (`build.test.ts`).
- **Children's data:** support text still appears only after the passkey step on one request, and never in the inbox (ADR 0032).
- **No personal data in URLs:** unchanged. The search and filters stay in component state, not in the URL.

## Contracts

- `packages/ui`, all additive, with the admin app unchanged:
  - `SidebarItem.heading` widens from `"People" | "Outreach" | "Money"` to also allow `"Communities" | "Support" | "Access"`.
  - `AppSidebar` gains `label` (the navigation's accessible name, default "Admin") and `showGroupHeadings` (default off, keeping the 8-item rule).
  - A new `Tabs` component, exported from the package index, with an axe test.
- No API route, event, manifest key or website collection changes.

## Risks

- **A role-gated item shows to the wrong role.** Mitigation: a shell test for each of the three roles names the exact items shown and hidden. The plan's must-fail run removes one role check.
- **Focus or the single `h1` breaks**, so screen-reader users lose their place after navigation. Mitigation: a shell test asserts that each route has one `h1` and that focus moves to it.
- **An injected style breaks the CSP in production only.** Mitigation: the existing test, extended to the drawer, and the build test.
- **Tests pinned to today's markup** (`closest("section")`, row indexes, heading levels) are rewritten. Each task lists every `expect(` it removes or changes, so the reviewer can see that no behaviour check was dropped.
- **The set-up code or support text leaks into a new place** such as a drawer or a side panel. Mitigation: the existing tests for "shown once" and "never in the inbox" stay and are re-run unchanged.

## Laravel parity

None. The ops console replaces no Laravel screen; Laravel had no operator console. This chunk changes no behaviour.

## Out-of-band

- No legal sign-off, no new subprocessor and no architecture change.
- **Sensitive:** the chunk rebuilds the screens for second-factor reset, set-up codes, operator grants, prices and support text (authentication, billing, children's data). So it gets the full spec and plan and a second fresh-context review (AGENTS.md §2).
- **Staging:** stays parked. The behaviour is checked locally with `pnpm dev:local` at 1280px and 375px, with screenshots in the PR. The next milestone proof covers it on the staging hostname.
