# Spec: Ops console date format

Slug: ops-date-format
Status: approved (2026-12-13, Abdus Salam)
Architecture refs: §8.5 (Surfaces, ops console); D16; AGENTS.md §3 (short form); `docs/ops-console.md`
Form: short. The plan file is a pointer, and the tasks are below.
Branch: `fix/2026-12-13-ops-date-format`

## Problem

The ops console shows dates in two different ways. The Support screens show "14 Dec 2026" and "14 Dec 2026, 5:39 am" in Sydney time. The Audit and Operators screens use the browser's own format and time zone, so on a browser set to US English they show "12/13/2026, 11:41:01 AM", and two operators in different places see different times for the same event. The organisation page shows "Suspended since" as "2026-12-13", the UTC date. Organisation billing (the date the set-up fee was paid), Plans and prices (when a price was created) and GST settings ("Since", when the settings were created) show event dates through a UTC helper, `formatDay` in `amount-words.ts`, so near midnight they show a different day from the rest of the console. Found in the local walk of A16 on 2026-12-13.

## Why the short form

The chunk changes how three ops screens print dates, nothing else. It touches no payments or money, children's data, authentication, encryption, residency, tenancy, new personal-data column, migration, public website collection, outbound provider call, or billed resource (AGENTS.md §3).

## Scope

In:

- One date module for the ops console, `apps/ops/src/dates.ts`, in `en-AU` and the `Australia/Sydney` time zone, with three formats:
  - date: "13 Dec 2026";
  - date and time: "13 Dec 2026, 11:41 am";
  - date and time with seconds: "13 Dec 2026, 11:41:01 am".
- **Audit**: the When column uses date and time with seconds. The exact UTC time stays in the hover title, as today.
- **Operators**: "Last signed in" (`messages.ts`) and the enrolment expiry use date and time; "Granted" uses the date.
- **Organisation**: "Suspended since" uses the date.
- **Organisation billing, Plans and prices, GST settings**: the set-up fee's paid date (`organisation-billing.tsx`), the price "Since" column and price history (`plans-and-prices.tsx`), and the GST settings' "Since" date (`gst-settings.tsx`) use the date from the new module. `formatDay` is removed from `amount-words.ts`. None of these is a billing period: each is the day something happened.
- The Support screens' `formatDate` and `formatDateTime` move from `support-api.ts` to the new module, with the same output.

Out:

- The 8-character short IDs on Audit and Operators (a separate roadmap item, recorded on 2026-12-09).
- The community admin. It already formats its own dates.

## Behaviour

- Every date the three screens show reads the same in every browser, whatever its language or time zone.
- An unreadable timestamp shows as it is today on each screen: Audit and Operators print the raw value; Support prints nothing. The new module keeps each screen's existing fallback.
- Times use lower-case "am" and "pm" with a normal space. Some browsers put a narrow no-break space (U+202F) before "am"; the module replaces every whitespace character with a plain space, as `support-api.ts` does today.

## Data

None.

## Rules touched

None. No personal data is added to any screen; the same timestamps are printed in a different format.

## Contracts

None. No API, event or manifest change.

## Risks

- A test elsewhere pins the old browser format. Mitigation: the ops test suite runs in full in each task.
- A time near midnight UTC now shows the Sydney date, which can differ by a day from the old UTC "Suspended since" date, set-up fee paid date and the two "Since" dates. This is intended: operators work in Australian time, and every ops screen now shows the same day for the same instant.

## Laravel parity

None. The ops console has no Laravel counterpart.

## Out-of-band

None.

## Tasks

### Task 1: the date module, and Support moved onto it

- Files: `apps/ops/src/dates.ts` (new), `apps/ops/src/dates.test.ts` (new), `apps/ops/src/support-api.ts`, `apps/ops/src/support-inbox.tsx` (imports `formatDate`) and `apps/ops/src/support-request.tsx` (imports `formatDate` and `formatDateTime`).
- Test first: `dates.test.ts` pins all three formats for a fixed instant (`2026-12-13T00:41:01Z` → "13 Dec 2026", "13 Dec 2026, 11:41 am", "13 Dec 2026, 11:41:01 am"), a near-midnight instant that is a different day in UTC and in Sydney (`2026-12-13T14:30:00Z` → "14 Dec 2026"), a check that the output holds no whitespace other than plain spaces, and the invalid-input fallback. The test runs with `TZ` set to another zone (for example `America/New_York`) and a non-Australian default locale, so it fails if the module ever uses the browser's own zone or language.
- Must not break: the Support screens' existing tests, unchanged.

### Task 2: the other screens use the module

- Files: `apps/ops/src/audit.tsx`, `operators.tsx`, `organisation.tsx`, `organisation-billing.tsx`, `plans-and-prices.tsx`, `gst-settings.tsx`, `amount-words.ts` (remove `formatDay`), and their tests.
- Test first: each screen's test asserts the new text for a fixed timestamp: Audit with seconds, and its `title` still the UTC time; Operators "Last signed in" and the enrolment expiry as date and time, "Granted" as a date; Organisation "Suspended since" as a date (this replaces the `/2026-12-01/` match at `organisation.test.tsx:205` with "1 Dec 2026"); the set-up fee paid date, the price "Since" column and the GST "Since" date with an instant that is a different day in UTC and in Sydney, so the test fails on the old UTC helper.
- Must not break: the screens' other tests, axe checks and the ops suite.

### Task 3: catalogue

- Files: `docs/roadmap.md`: a new **done** row "Ops console date format" in the ops-console table, after the "Support requests in the ops console" row, with the spec and plan paths; the snapshot's "Last shipped" becomes `ops-date-format`; and a sentence after the 2026-12-09 local-walk note saying the local walk of 2026-12-13 found the mixed date formats and this chunk fixed them.
- Test: `pnpm gate`.

Rollback: revert the merge commit. Nothing else depends on it.
