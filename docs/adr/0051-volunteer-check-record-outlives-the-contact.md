# ADR 0051: A volunteer's check record outlives the contact

- Status: accepted (2026-12-27, Abdus Salam)
- Date: 2026-12-27
- Spec: docs/specs/2026-12-27-volunteers.md
- Plan: docs/plans/2026-12-27-volunteers.md
- Amends: [ADR 0020](0020-contact-deletion-definer-purge.md) (what a purge removes) and [ADR 0040](0040-member-self-deletion.md) (point 7, what is kept)
- Related: [ADR 0025](0025-published-files-on-the-cdn.md), architecture §12.3 point 7 and §12.4

## Context

States ask an organisation to keep a record of each person's Working With Children Check, volunteers included. [NSW](https://ocg.nsw.gov.au/working-children-check/organisation/role-employer) lists the full name, date of birth, number, verification date and result, expiry date, and whether the person is paid or a volunteer. [Queensland](https://www.qld.gov.au/jobs/blue-card/system/rights-and-obligations/organisations) asks for a register with the name, date of birth, card number and expiry. The pages we read don't say for how long.

In core, a contact that staff delete is erased after 720 hours, and a parishioner can close their account in the app at once. Both remove everything linked to the contact. A volunteer could then remove the parish's only proof of their check, or of a check that was not cleared.

## Decision

1. **Each check keeps the name and birth date it was made with,** encrypted under the community key.
2. **When the contact is erased, by either path, the checks stay,** with the role, ministry areas, status and its dates. The volunteer is no longer linked to a contact and becomes Archived. A volunteer with no check is erased with the contact.
3. **Everything else goes with the contact:** the volunteer's birth date, previous names, emergency contact, notes, and every document. That is at once when the account holder closes their account, and after the 720 hours of ADR 0020 when staff delete the contact.
4. **Who reads it:** staff who hold `volunteers.manage` in that community, as before. No operator, and no support session.
5. **The parishioner is told.** The account-closed email gains: "If you volunteered, your parish may keep the record of your volunteer checks." Everyone gets it, so the deletion doesn't have to report who was a volunteer.
6. **Staff can delete the record.** No retention period runs until a lawyer has said how long. Architecture §12.4 asks for one for each data type, so this stays open, by the project owner's decision.

## Consequences

- A person's name, birth date and check number stay after they ask to be deleted. The states' rules are the reason, and only staff who manage volunteers can read them.
- The two deletion functions change in a migration of their own.
- **Verified on the staging hostname on 2027-01-01,** in the milestone proof `parish-office-proof`: a volunteer with a check and a document, the approval that needs them, and the reminder email, which names nobody.

## Alternatives considered

- **Delete it all with the contact.** Simplest, and the old site's habit for other data. Rejected: the person the record is about could erase it.
- **Refuse to delete a contact who is a volunteer.** Rejected: the app stores require that an account can be deleted in the app.
- **Keep the documents too.** Rejected: the pages ask for details, not copies.
