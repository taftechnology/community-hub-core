# Plan: Ops console restyle

Spec: docs/specs/2026-12-13-ops-console-restyle.md
Status: approved (2026-12-13, Abdus Salam)

Migration wave: none. No migration, no API change, no infra.

Rollback: revert the merge commit. No data, contract or stored value changes, so a revert is complete.

**Every task:**

- Test first (RED), the minimum code (GREEN), then `pnpm gate` before reporting.
- Each restyled screen keeps or gains an axe test, with color-contrast off as in today's tests.
- **Rewritten tests:** a task that rewrites a test lists, in its report, every `expect(` it removed or changed and the new `expect(` that covers the same behaviour. The counts are large (for example `plans-and-prices` has about 150), so the listing will be long.
- **Wording:** existing wording comes from `apps/ops/src/messages.ts` and does not change. New strings are added there.
- **Design:** the reference is the canvas "Community Hub Admin Screens", Ops console page. Implementers take the layout from it. Where the canvas and the console's wording or behaviour differ, the console wins.
- **Styling:** use React `style` props or Tailwind classes only. Never a `<style>` element or `setAttribute("style")`.

## Task 1: `AppSidebar` options for ops

- Files: `packages/ui/src/app-sidebar.tsx`, `packages/ui/src/app-sidebar.test.tsx`.
- Change:
  - Widen `SidebarItem.heading` to `"People" | "Outreach" | "Money" | "Communities" | "Support" | "Access"`.
  - Add `label?: string`, used as the nav's `aria-label` (default "Admin").
  - Add `showGroupHeadings?: boolean` (default `false`). When true, headings show whatever the row count. When false, today's `middleRowCount >= 8` rule applies.
- Tests:
  - A 6-row fixture with `showGroupHeadings` shows the three headings in order.
  - The same fixture without it shows none. This is today's rule, and the existing 7-row test stays.
  - A heading with no row under it is not rendered.
  - `label` sets the accessible name.
  - Axe passes.
- Rule: additive only. Every admin sidebar test passes unchanged.

## Task 2: `Tabs` in `packages/ui`

- Files: new `packages/ui/src/tabs.tsx` and `tabs.test.tsx`, plus `packages/ui/src/index.ts`.
- Change: a `Tabs` component on `@base-ui/react/tabs`, already a dependency, styled with the tokens. Props: `items` (`{ value, label }[]`), `value`, `onValueChange` and `label` (accessible name).
- Tests:
  - It renders a `tablist` with the given name.
  - Arrow keys move between tabs.
  - Choosing a tab calls `onValueChange`.
  - Axe passes.
- Rule: no new dependency. If `@base-ui/react/tabs` turns out to be missing from the installed version, stop and report.

## Task 3: One `shortId()` with 12 characters

- Files: new `apps/ops/src/short-id.ts` and `short-id.test.ts`, plus `audit.tsx` and `operators.tsx`. Search all of `apps/ops/src` for `.slice(0, 8)` on an ID and replace each one.
- Tests:
  - `shortId` returns the first 12 characters, and a shorter value whole.
  - Audit and operators tests show 12-character IDs.
  - The full ID stays in the `title` (Audit) and in the copy button's value (Operators).
- Rule: no full ID is lost from a title or a copy action.

## Task 4: The shell: sidebar, header, drawer

- Files: `apps/ops/src/shell.tsx`, `shell.test.tsx`, `no-injected-style.test.tsx`, `messages.ts`.
- Change:
  - Keep the `roles` list from `GET /v1/ops/me` alongside today's booleans.
  - Signed in:
    - `AppSidebar` with `label` "Operations", `showGroupHeadings`, site title "Operations" beside the logo (the full name is cut off at the sidebar width; the signed-out header keeps "Community Hub operations"), the items and headings from the spec, and links through react-router.
    - A header bar with the roles text (names from `OPERATORS_ROLE_NAMES`, joined) and **Sign out**.
    - Each screen keeps its own single `h1`.
  - Below 1024px: a **Menu** button opens a `Drawer` holding the same sidebar, and choosing an item closes it.
  - Signed out, loading and error states keep today's layout with no sidebar.
- Tests. Role tests query within one navigation, because the desktop sidebar and the drawer both exist in jsdom.
  - For each role set (`platform_admin`; `platform_support`; `platform_security`; all three), the exact link names shown and not shown.
  - Support requests is shown only when `supportRequests` is true and the grant holds `ops.support.view`.
  - `aria-current="page"` on the active item.
  - One `h1` per route, and focus moves to it after navigation.
  - The roles text.
  - The drawer opens from **Menu** and closes on choosing an item.
  - Axe on the drawer-open state.
  - `no-injected-style.test.tsx` renders the signed-in shell with the drawer open and finds no injected style.
- Must-fail runs (run each once, see the test fail, restore, never commit):
  - Drop the `platform_security` check on Second-factor reset. The role test fails.
  - Add `el.setAttribute("style", "")` in the drawer. The injected-style test fails.

## Task 5: Directory and Organisation

- Files: `directory.tsx`, `directory.test.tsx`, `organisation.tsx`, `organisation.test.tsx`, `organisation-billing.tsx`, `organisation-billing.test.tsx`, `messages.ts`.
- Change:
  - **Directory:**
    - `StatCard`s for organisations, communities and suspended communities, counted from the loaded list. When `truncated`, each card adds "of the first 500".
    - A **Search** field (name or slug, case ignored), placed with the existing type and status filters in the card header.
    - The table keeps its rows (one per community, grouped under the organisation), its columns, links and suspended marker, restyled inside the card.
    - The empty states keep today's wording.
  - **Organisation:**
    - The details move into a `Panel` with a `DescriptionList`, adding the organisation ID with a copy button.
    - Communities keep suspend and resume as today, in a card.
    - Billing is its own `Panel`. Every billing action, dialog and message is unchanged.
- Tests:
  - The three counts, including the truncated wording.
  - Search by name and by slug, combined with the type and the status filter.
  - The organisation ID and its copy value.
  - Every existing directory, suspend, resume and billing test passes, with any rewritten `expect(` listed.

## Task 6: Community types, Plans and prices, GST

- Files: `community-types.tsx`, `plans-and-prices.tsx`, `gst-settings.tsx`, `billing-write.tsx` (layout only), and their tests.
- Change:
  - **Community types:** the list as a `DataTable`, with **Add a type** in a `Panel` beside it on wide screens.
  - **Plans and prices:**
    - The prices `DataTable` in a card whose header holds **Tag current Prices** and **Sync from Stripe**, for admins only, as today.
    - Sync results as a card per plan.
    - GST settings as a `Panel` with a `DescriptionList` and **Change GST settings** in the panel header.
    - The dialogs keep their steps and wording.
- Tests:
  - The admin-only actions are still absent for `platform_support`.
  - The review step still shows the amount and the amount in words.
  - Existing tests pass, with any rewritten `expect(` listed.
- Must-fail run: drop the admin-only check on the **Actions** column. The support-role test fails.

## Task 7: Support requests and Support request

- Files: `support-inbox.tsx`, `support-inbox.test.tsx`, `support-request.tsx`, `support-request.test.tsx`.
- **Test first, before any layout change:** add to the inbox metadata test that the fixture's subject and message text are absent (`queryByText(...)` is null), and see it pass on today's code.
- Change:
  - **Support requests:** `Tabs` (Waiting on support, Answered, Closed, All) replace the status `Select`, with the same values and the same API call. **Find by reference** sits in the card header.
  - **Support request:** a two-column layout. The left column holds the reminder, **Show request**, subject, thread, answer and close. The existing Details go in a side `Panel`, stacked below the thread on narrow screens.
- Tests:
  - Choosing a tab calls the list with that status.
  - The subject and body are absent from the inbox.
  - The text appears only after the passkey step.
  - The side panel holds the seven fields.
  - Axe on both screens.
- Must-fail run: render `subject` in an inbox row. The new absence assertion fails.

## Task 8: Operators and Audit

- Files: `operators.tsx`, `operators.test.tsx`, `audit.tsx`, `audit.test.tsx`.
- Change:
  - **Operators:** the roster `DataTable` in a card. **Find by email** and **Grant operator** become `Panel`s side by side on wide screens. Revoke and recovery keep their inline forms and wording.
  - **Audit:** the filters (ID, routine sign-ins) sit in the card header above the `DataTable`, and **Load more** sits below it. The When cell keeps the time on one line.
- Tests: existing tests pass, with the changes listed. Axe on both screens.

## Task 9: Second-factor reset and Issue set-up code

- Files: `second-factor-reset.tsx`, `setup-code.tsx`, their tests, and `messages.ts`.
- Change: each form goes in a `Panel`, with a **Before you start** `Panel` beside it on wide screens. The steps repeat "Check who is asking" in `docs/runbooks/ops-second-factor-reset.md`:
  1. "Call back on the number on record. Never use a number from the request or the ticket."
  2. "Where there is another staff member, ask them to confirm, on a different channel."
  3. "If you cannot verify the request, stop."
  4. "Use the ticket system's id as the ticket reference."
- **Reset** adds: "Ask the parish to revoke any pending Community Admin invitation to the person first. See the runbook."
- **Set-up code** adds: "Read the code out on that call. Never email or message it."
- The set-up code panel stays above the form, takes focus, and has "Done, hide the code".
- Tests:
  - The panels and steps render.
  - The code is shown once, takes focus, and is removed by "Done, hide the code" and by leaving the page. These are existing tests, unchanged.
  - Only `platform_security` reaches either screen. This is the existing redirect test.
  - Axe on both screens.
- Rule: the checklist text matches the runbook. The reviewer compares the two.

## Task 10: Catalogue

- Files: `docs/roadmap.md`, `docs/work-split.md`.
- Change:
  - Roadmap: a row for this chunk marked **done**, and the snapshot updated.
  - Work split: lane A gets row A17 for this chunk, marked done. Lane A also gets row A18, "Ops console data gaps": directory billing columns and filter, organisation created date and period, recent operator actions by organisation, support tab counts, request activity, operator Revoked status, Change roles, a new enrolment link, and the audit action filter.
- Check, recorded in the PR and not committed: `pnpm dev:local`, every screen at 1280px and 375px, with screenshots in the PR.

## Design-fidelity tasks (added 2026-12-14, after the chunk owner's check)

The reference is the canvas. Screenshots of every board are in the reviewer's scratch at `canvas-refs/`, and the `.dc.html` source is in `canvas-ops/project/`. Wording, behaviour and data stay as the console has them. New strings go in `messages.ts`.

### Task 11: Shell to the canvas

- Files: `packages/ui/src/app-sidebar.tsx` and its test; `apps/ops/src/shell.tsx`, `shell.test.tsx`, `messages.ts`, `index.css`, `build.test.ts`, and a small page-title module.
- **Sidebar** (`packages/ui`, additive):
  - Add an optional `icon` on `SidebarItem`, rendered before the label.
  - Add opt-in props for sentence-case headings and a site title that wraps to two lines.
  - The admin app is unchanged.
  - Ops passes the canvas icons from `lucide-react`: folder, columns-3, tag, circle-help, key-round, lock, shield, clipboard-list. The title is "Community Hub operations".
- **Top bar:**
  - The screen title is the only `h1`, on the left. Screens set it through a small page-title context and no longer render their own `h1`. Focus still moves to the `h1` after navigation.
  - The roles show as a `StatusBadge` (info tone, shield icon) in the canvas's short form: "Platform admin, support, security".
  - Sign out has the log-out icon.
  - Below 1024px, Menu is an icon button with the menu icon.
- **Content:** full width, with padding 20px 24px 32px and gaps of 16px. No centred `max-w` box.
- **Font:** import `@community-hub/ui/fonts.css` in `index.css`. Update `build.test.ts` to allow hashed `assets/*.woff2` files. CSS `url(` may point only to those same-origin font files. `data:` and `://` stay forbidden.
- **Must-fail runs:**
  - Add `url(https://example.com/x.woff2)` to `index.css`; the build test must fail.
  - Add a `data:` URL; the build test must fail.

### Task 12: Directory, Organisation, Community types, Plans and prices

- **Directory:**
  - An intro line.
  - Stat cards with icon and tone: organisations (folder, teal), communities (users-round, blue), suspended (circle-alert, rose).
  - A list card titled "Organisations (n)" with **New community** (plus icon) in its header.
  - `FilterBar` search with an icon and placeholder, and the type and status selects inline with `aria-label`s.
  - Table headers styled as the canvas. Org name bold, slug in mono.
- **Organisation:**
  - The title "Organisation", then **Back to the directory**.
  - A name row with the status badge, the slug in mono and **Copy slug** (copy icon), keeping the organisation ID copy in Details.
  - Details and Billing panels side by side on wide screens, with billing actions in the Billing panel header.
  - A Communities card "Communities (n)": Suspend in the destructive style, Resume in outline.
- **Community types:** the "Types (n)" card, and **Add a type** as a narrow right-hand panel described "Platform admin only." with a plus icon on its button.
- **Plans and prices:**
  - Icon buttons in the header (tag, refresh-cw).
  - The GST panel with its description line.
- **Status badges:** use the canvas icons (circle-check for active, circle-alert for suspended, clock for waiting).

### Task 13: Support, Operators, Audit, Reset, Set-up code

- **Support requests:**
  - An info `Alert`: "The inbox never shows a subject or a message. Open a request and show it with your passkey to read it."
  - A card titled with the current tab and its rows, for example "Waiting on support (n)", with the tabs in the card header on the right.
  - **Find by reference** with a search icon.
  - Reference links in mono.
- **Support request:**
  - **Back to Support requests**.
  - The subject, message and answer panels on the left.
  - The right panel titled "Request".
- **Operators:**
  - A card titled "Operators (n)".
  - **Find by email** and **Grant operator** panels with their description lines.
  - **Find** with a search icon.
  - **Copy ID** with a copy icon.
- **Audit:**
  - A card titled "Events (n)", with the ID filter (search icon) and the routine sign-ins checkbox on one row.
  - **Load more** centred, with a chevron-down icon.
- **Second-factor reset:** **Reset two-factor** in the destructive style with the key-round icon.
- **Issue set-up code:**
  - The code panel with a primary-colour border.
  - **Done, hide the code** with the eye-off icon.
  - **Issue set-up code** with the lock icon.
- The checklists keep the runbook wording.

### Task 14: Side-by-side check

On the local stack, take a screenshot of every screen at 1440px and 375px and compare each with its canvas board. Any remaining layout difference is fixed, or listed in the PR with its reason (data gap in A18, or console wording).

## Security settings the spec names, and the test that pins each

| Setting                         | Test                                             | Must-fail change                                          |
| ------------------------------- | ------------------------------------------------ | --------------------------------------------------------- |
| Sidebar role rules              | `shell.test.tsx` role-set tests                  | drop the `platform_security` check on Second-factor reset |
| No injected style (CSP)         | `no-injected-style.test.tsx`, drawer open        | `setAttribute("style", "")` in the drawer                 |
| Build has no `url(` in CSS      | `build.test.ts` (unchanged)                      | add `background: url(x.png)` to `index.css`               |
| Prices actions admin-only       | `plans-and-prices.test.tsx`                      | drop the admin check on **Actions**                       |
| Support text never in the inbox | `support-inbox.test.tsx` (new absence assertion) | render `subject` in a row                                 |
| Set-up code shown once          | `setup-code.test.tsx`                            | keep the code after "Done, hide the code"                 |
| 12-character short IDs          | `short-id.test.ts`                               | slice to 8                                                |
