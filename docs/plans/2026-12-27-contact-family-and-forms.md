# Plan: Family and forms on a contact's page

Spec: docs/specs/2026-12-27-contact-family-and-forms.md
Status: draft
Slug: contact-family-and-forms

Each task is one commit, test first. Existing code to follow: `event_rsvp` for the activity kind (migration 0048, `modules/core/people/infrastructure/activity.ts`, `readEventTitlesIn`), and `POST /v1/people/life-events/photos` for the new route.

## Tasks

### 1. The activity kind

- `modules/core/people`: `form_submission` in `PERSON_ACTIVITY_KINDS`, the schema's check, `PersonActivityDetail` (`{ submissionId }`) and `detailFor`, which refuses any other key.
- `packages/db`: generated migration 0070. The check is added `NOT VALID` and then validated, by hand edit as in 0064. If another branch takes 0070 first, generate it again after merging main.
- Tests: the migration test accepts the new kind and still refuses an unknown one; the writer refuses a title, a missing id and an extra key; a minor gets no row; the schema test's list of kinds.
- Must not break: rule 5, ids only.

### 2. Write the line when a submission is linked

- `apps/api/src/forms-contact-port.ts`: after `linkContactIn` answers true, `recordPersonActivity` in the same transaction, `actorUserId` null.
- Tests: a new contact and a matched one each get exactly one line; no line for a child's submission, a deleted match, two matches, or a link that answered false; an RSVP still writes one `event_rsvp` line and no `form_submission` line; a failed line rolls the link back.

### 3. Read the title for those who may

- `modules/features/forms`: `readSubmissionFormTitlesIn(tx, scope, submissionIds)`, joined through `app.form_submissions` to `app.forms`, adults' submissions only, organisation and community in its own `where`.
- `packages/contracts`: the kind, `submissionId` and the response-only `formTitle`.
- `apps/api/src/people-routes.ts`: the activity route reads titles only when the caller holds `enquiries.view` and the community has `module.forms`. The entitlement is read before the transaction, as the groups route does. Otherwise there is no query and no `formTitle`.
- Tests: with and without the permission; without the entitlement; after the submission is deleted; a submission of another community, on a connection that bypasses RLS.

### 4. The family route

- `modules/core/people`: `readPersonFamily(tx, kms, keyArn, { personId, actorUserId })`: an adult, visible, in this community; opens the label with `openHouseholdLabel`; writes the audit row when a family was opened; answers null for a contact that is missing or a child, and `{ family: null }` for no family or a deleted one.
- `packages/contracts`: body and answer, both strict. `apps/api`: `POST /v1/people/family`, plus the route list snapshot and the second-factor and support-session lists that name every route.
- Tests: each case in the spec's table; each missing permission; a child; another community; a deleted family; the audit row's ids; a support session is refused; `no-store`.

### 5. The contact page

- `apps/admin/src/all-contacts.tsx`: the family line, and the activity label "Form Submission", "Submitted", "Submitted form: <title>" or "Submitted a form". The family line goes in its own file, because the page is already long.
- Tests: every row of the spec's table; no request without the permission or the entitlement; an answer for the contact that was open before is ignored; Retry; axe.
- Then the browser check at 1440 and 390 pixels, light and dark, on the local stack with made-up data.

### 6. Documents

- `architecture.md`: the route in the permissions table, the new kind, and what the line keeps.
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
| The detail holds an id only               | Accept a `formTitle` key in `detailFor`             |
| One line, only when the link was made     | Write the line without looking at the link's answer |

## Migration wave

Expand only. The deployed service never writes the new kind, and reads a row of it as a line without detail.

## Rollback

Deploy the version before. Lines already written stay and are not shown by the old admin. The check needs no change back.

## Checks

`pnpm gate`, the people, forms, access, db and API suites, the browser check in task 5, one independent check and a separate second review. No Terraform and no staging apply.
