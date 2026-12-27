# Plan: Family and forms on a contact's page

Spec: docs/specs/2026-12-27-contact-family-and-forms.md
Status: approved (2026-12-27, Abdus Salam)
Slug: contact-family-and-forms

Each task is one commit, test first. Existing code to follow: `event_rsvp` for the activity kind (migration 0048, `modules/core/people/infrastructure/activity.ts`, `readEventTitlesIn`), and `POST /v1/people/life-events/photos` for the new route.

## Tasks

### 1. The activity kinds

- `modules/core/people`: `form_submission` and `newsletter_signed_up` in `PERSON_ACTIVITY_KINDS`, `PersonActivityDetail` (`{ submissionId }`, `{ signUpId }`) and `detailFor`, which refuses any other key.
- `modules/core/people/db/schema.ts`: the kind in the check, so drizzle generates migration 0070 with its snapshot and journal entry. The check is added `NOT VALID` and then validated, by hand edit as in 0064. If another branch takes 0070 first, generate it again after merging main.
- Tests: the migration test accepts the new kinds and still refuses an unknown one; the writer refuses a title, a missing id and an extra key; a minor gets no row; the schema test's list of kinds.
- Must not break: rule 5, ids only.

### 2. Write the lines

- `apps/api/src/forms-contact-port.ts`: only when `linkContactIn` answers true (its answer is ignored today), `recordPersonActivity` in the same transaction, `actorUserId` null. Its time is read after the contact is made, so "Contact created" comes first.
- Tests: a new contact and a matched one each get exactly one line; no line for a deleted match or two matches; at the port, a submission that is already linked gets no second line; through the public submit route, a child's submission makes no contact, no link and no line; an RSVP still writes one `event_rsvp` line and no `form_submission` line; a failed line rolls the link back.
- `apps/api/src/newsletter-routes.ts`: in `confirm`, when `confirmSignUp` answers `confirmed`, a `newsletter_signed_up` line for the linked person in the same transaction.
- Tests: a confirmed sign-up writes one line, for a new and for a matched contact; opening the link, confirming twice, an unlinked and an expired sign-up write none.

### 3. Read the title for those who may

- `modules/features/forms`: `readSubmissionFormTitlesIn(tx, scope, submissionIds)`, exported from `public/index.ts`, joined through `app.form_submissions` to `app.forms`, adults' submissions only, organisation and community in its own `where`.
- `packages/contracts`: the kinds, `signUpId`, `submissionId` and the response-only `formTitle`.
- `apps/api/src/people-routes.ts`: the activity route reads titles only when the caller holds `enquiries.view` and the community has `module.forms`. The entitlement is read before the transaction, as the groups route does. Otherwise there is no query and no `formTitle`.
- Tests: with and without the permission; without the entitlement; after the submission is deleted; a submission of another community, and a child's submission with a line put in by hand, both on a connection that bypasses RLS.

### 4. The family route

- `modules/core/people`: `readPersonFamily(tx, kms, keyArn, { personId, actorUserId })`, exported from `public/index.ts`: an adult, visible, in this community; opens the label with `openHouseholdLabel`; writes the audit row when a family was opened; answers null for a contact that is missing or a child, and `{ family: null }` for no family or a deleted one.
- `packages/contracts`: body and answer, both strict. `apps/api/src/people-routes.ts`: `POST /v1/people/family`, with `guardEntitlement` for `people.households` before the transaction, as the minors list does.
- Lists that name every route: `__snapshots__/production-routes.txt`, the billing table in `index.test.ts` (`read`), `SESSION_ROUTES` in `second-factor-gate.integration.test.ts`, and the sweep map in `minor-sweep.integration.test.ts` (child, missing and adult calls).
- Tests: each case in the spec's table; each missing permission; a child; another community; a deleted family; the audit row's ids; a support session is refused; `no-store`.

### 5. The contact page

- `apps/admin/src/all-contacts.tsx`: the family line, and the activity label "Form Submission", "Submitted", "Submitted form: <title>" or "Submitted a form", and the newsletter line. The family line goes in its own file, because the page is already long.
- Tests: every row of the spec's table; no request without the permission or the entitlement; an answer for the contact that was open before is ignored; Retry; axe.
- Then the browser check at 1440 and 390 pixels, light and dark, on the local stack with made-up data.

### 6. Documents

- `architecture.md`: the route in the permissions table, the new kinds, and what a line keeps.
- `docs/roadmap.md`: both rows done, and the snapshot. `docs/work-split.md`: a lane B line.

## Settings and the tests that pin them

The implementer makes each change once, sees the test fail, and restores the source.

| Setting                                   | Change that must make a test fail                   |
| ----------------------------------------- | --------------------------------------------------- |
| The family needs `people.restricted.read` | Drop the permission check in the route              |
| The family needs `people.households`      | Drop the entitlement check                          |
| A child's id answers 404                  | Drop the adult condition in `readPersonFamily`      |
| The family read is audited                | Drop the audit row                                  |
| A support session can't call the route    | Add it to `SUPPORT_SESSION_ROUTES`                  |
| The title needs `enquiries.view`          | Read titles for everyone                            |
| Titles come from this community only      | Drop the community from the query's `where`         |
| The title needs `module.forms`            | Drop the entitlement check                          |
| Titles come from adults' submissions only | Drop `is_minor = false` from the query              |
| A child's submission reaches no contact   | Drop `!checked.isChild` in `forms-public-routes.ts` |
| The detail holds an id only               | Accept a `formTitle` key in `detailFor`             |
| One line, only when the link was made     | Write the line without looking at the link's answer |

## Migration wave

Expand only. The deployed service never writes the new kinds, and reads a row of one as a line without detail.

## Rollback

Deploy the version before. Lines already written stay and are not shown by the old admin. The check needs no change back.

## Checks

`pnpm gate`, the people, forms, access, db and API suites, the browser check in task 5, one independent check and a separate second review. No Terraform and no staging apply.
