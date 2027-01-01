# ADR 0056: Deleted items stay for 30 days, and the database hides them

- Status: proposed
- Date: 2027-01-01
- Spec: docs/specs/2027-01-01-deleted-lists.md
- Plan: docs/plans/2027-01-01-deleted-lists.md
- Amends: [ADR 0054](0054-automatic-deletion.md) (six more kinds on the timer) and [ADR 0043](0043-form-attachments-restricted-purpose.md) point 8 (an adult's attachment stays while its form can be restored)

## Context

Notices, bulletins, events, records, volunteers and forms were deleted at once. About a hundred queries read these tables, in the admin, the website, the app, exports and timers, and none of them knows a deleted row. Contacts, families and life events have a deleted state, and there each query has to leave hidden rows out by itself.

## Decision

1. **Deleting sets `deleted_at` and `deleted_by`.** The item and everything that belongs to it stay as they are for 720 hours. The hourly timer then deletes them for good.
2. **A restrictive row rule hides them.** On each of the six tables, `app` sees a row only when `deleted_at` is null, or when the transaction has set `app.show_deleted` to `on`. Tables that belong to one of the six follow their parent. Only the Deleted lists, Restore, Delete now and the timer set it, through one helper in `packages/db`, for one transaction. A test keeps the list of its callers.
3. **Unique rules count only rows that aren't deleted.** A restore that meets a newer item is refused. Nothing is renamed.
4. **Things come back switched off,** and public copies are made again only when staff publish.
5. **A child's attachment is still deleted at once.** An adult's stays until the form is deleted for good.
6. **Staff can delete a hidden item for good at any time.**

## Consequences

- A new query on these tables is safe without knowing about deletion.
- A function that runs as `migrator` isn't under the rule and needs the condition itself. There are two today, for due reminders.
- A check on a child table costs a look at its parent.
- "Delete" no longer means at once for a volunteer's papers and a form's enquiries. The question says so, and Delete now does.

## Alternatives considered

- **A condition in every query,** as for contacts. Rejected: one missed query shows a deleted event on a parish's website.
- **Moving deleted rows to tables of their own.** Rejected: six more sets of tables with the same encryption, keys and links.
- **Restoring from a backup.** Rejected by the project owner for now: it is slower, riskier, and needs us each time.
